import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
    adaptersManifestName, buildAdaptersBundle, openAdaptersManifest, readAdaptersObjects, readEntry, readSources,
} from '../lib/adapters-bundle.mjs';
import { promoteAdapters } from '../lib/adapters-publish.mjs';
import { replayEntry, validateCourses } from '../lib/adapters-replay.mjs';
import { gridKind, validateAdapter, validateCaptureKind, validateDirectory, validateSource } from '../lib/adapters-schema.mjs';
import { jsonBytes, sealEnvelope, sha256 } from '../lib/protocol.mjs';

const now = 1_800_000_000;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
const template = fileURLToPath(new URL('../templates/school-parser/', import.meta.url));
const entry = await readEntry(template, { demo: true });

function bundle(revision, entries = [entry], issuedAt = now, lifetimeSeconds = 120) {
    const candidate = buildAdaptersBundle({ settings: { revision, lifetimeSeconds }, entries }, issuedAt);
    return { ...candidate, envelope: sealEnvelope(candidate.payload, privateKey) };
}

function directoryOf(candidate) {
    return JSON.parse(candidate.objects.get(candidate.payload.resources.directory.path));
}

test('脚本清单用原字节标准信封签发，目录和对象绑定采集形态以及学校', async () => {
    const sample = bundle(2);
    const wrapper = JSON.parse(sample.envelope);
    assert.deepEqual(Object.keys(wrapper).sort(), ['payload', 'signature']);
    assert(Buffer.from(wrapper.payload, 'base64').equals(jsonBytes(sample.payload)));
    assert.equal(Buffer.from(wrapper.signature, 'base64').toString('base64'), wrapper.signature);
    assert.deepEqual(openAdaptersManifest(sample.envelope, publicKey, now), sample.payload);
    assert.deepEqual(await readAdaptersObjects(sample.payload, (path) => sample.objects.get(path)), sample.objects);
    const [binding] = directoryOf(sample).parserObjects;
    assert.equal(binding.captureKind, gridKind);
    assert.equal(binding.sha256, sha256(sample.objects.get(binding.path)));
    assert.equal(binding.size, sample.objects.get(binding.path).length);
    await assert.rejects(readAdaptersObjects(sample.payload, (path) =>
        path === binding.path ? Buffer.from('替换正文') : sample.objects.get(path)), /大小、摘要不匹配/u);

    const parser = JSON.parse(sample.objects.get(binding.path));
    const changed = jsonBytes({ ...parser, schoolId: 'another-school' });
    const changedBinding = { ...binding, path: 'objects/' + sha256(changed) + '.json', sha256: sha256(changed), size: changed.length };
    const changedDirectory = jsonBytes({ ...directoryOf(sample), parserObjects: [changedBinding] });
    const dirHash = sha256(changedDirectory);
    const invalid = {
        ...sample.payload, resources: { directory: { path: 'objects/' + dirHash + '.json', sha256: dirHash, size: changedDirectory.length } },
    };
    await assert.rejects(readAdaptersObjects(invalid, (path) =>
        path === changedBinding.path ? changed : changedDirectory), /作用域不匹配/u);
});

test('拒绝过期、超前签发、非标准 Base64 和有额外字段的脚本清单', () => {
    const sample = bundle(7);
    assert.throws(() => openAdaptersManifest(sample.envelope, publicKey, now + 120), /已过期/u);
    assert.equal(openAdaptersManifest(sample.envelope, publicKey, null).revision, 7);
    assert.throws(() => openAdaptersManifest(bundle(8, [], now + 301).envelope, publicKey, now), /尚未生效/u);
    assert.throws(() => bundle(8, [], now, 30 * 86_400 + 1), /有效期/u);
    const wrapper = JSON.parse(sample.envelope);
    assert.throws(() => openAdaptersManifest(jsonBytes({ ...wrapper, signature: wrapper.signature.replace(/=+$/u, '') }),
        publicKey, now), /Base64/u);
    assert.throws(() => openAdaptersManifest(sealEnvelope({ ...sample.payload, apkFloor: {} }, privateKey), publicKey, now),
        /字段/u);
});

test('全量映射可为空，每个活跃适配器须有且只有一个匹配脚本', () => {
    const directory = directoryOf(bundle(3));
    assert.equal(validateDirectory(directoryOf(bundle(4, [])), 4).size, 0);
    assert.throws(() => validateDirectory({ ...directory, parserObjects: [] }, 3), /缺少脚本映射/u);
    assert.throws(() => validateDirectory({ ...directory, parserObjects: directory.parserObjects.concat(directory.parserObjects) }, 3),
        /一一对应/u);
    assert.throws(() => validateDirectory(directory, 4), /修订号/u);
    assert.throws(() => validateDirectory({ ...directory, adapters: [{ ...entry.adapter, scriptPin: {} }] }, 3), /字段/u);
    assert.throws(() => validateDirectory({ ...directory, adapters: [{ ...entry.adapter, captureRecipe: {} }] }, 3), /字段/u);
});

test('新校只接受同源强智网格，正方保留泰山的既有来源与路径', () => {
    assert.throws(() => validateAdapter({ ...entry.adapter, captureOrigins: ['https://different.invalid'] }), /同源/u);
    assert.throws(() => validateAdapter({ ...entry.adapter, capturePathPrefixes: ['/'] }), /根路径/u);
    for (const suffix of ['', '/', '?view=login', '/?view=login']) {
        assert.throws(() => validateAdapter({ ...entry.adapter, loginUrl: 'https://school.invalid' + suffix }), /登录入口须使用非根路径/u);
    }
    assert.throws(() => validateAdapter({ ...entry.adapter, capturePathPrefixes: ['/schedule/%252F'] }), /路径边界/u);
    assert.throws(() => validateAdapter({ ...entry.adapter, loginUrl: 'https://school.invalid/x/../login' }), /路径边界/u);
    assert.throws(() => validateAdapter({ ...entry.adapter, entryCheckedOn: '2025-02-29' }), /核实日期/u);
    assert.throws(() => validateCaptureKind(entry.adapter, 'zhengfang_v9'), /内置泰山/u);
    const origin = 'https://jw.tskjxy.edu.cn';
    const taishan = {
        ...entry.adapter, id: 'tskjxy-web', schoolId: 'taishan-university-of-science-and-technology',
        provider: 'ZF', loginUrl: origin + '/', loginOrigins: [origin], captureOrigins: [origin],
        capturePathPrefixes: ['/kbcx/', '/jwglxt/kbcx/'],
    };
    validateAdapter(taishan);
    validateCaptureKind(taishan, 'zhengfang_v9');
    assert.throws(() => validateCaptureKind({ ...taishan, loginUrl: 'https://other.invalid/' }, 'zhengfang_v9'), /入口不可替换/u);
    assert.throws(() => validateCaptureKind({ ...taishan, capturePathPrefixes: ['/other'] }, 'zhengfang_v9'), /路径不可替换/u);
    assert.throws(() => validateCaptureKind(taishan, gridKind), /QIANGZHI/u);
});

test('脚本目录适配器禁止旧目录的来源展示字段', () => {
    validateAdapter({
        ...entry.adapter, campus: '示例校区', supportNote: '合成示例', parserScope: '本科生',
        parserCheckedOn: entry.adapter.entryCheckedOn, supports: ['网格课表'],
    });
    for (const key of ['sourceRepository', 'sourceRevision', 'sourceMaintainer', 'sourceRepositories']) {
        assert.throws(() => validateAdapter({ ...entry.adapter, [key]: null }), /字段/u);
    }
});

test('学校入口校验拒绝 JVM URI 不接受的原始路径和查询字符', () => {
    const origin = 'https://school.invalid';
    for (const path of ['/login/{scope}', '/login/[scope]', '/login?scope={school}', '/login?scope=one|two']) {
        assert.throws(() => validateAdapter({ ...entry.adapter, loginUrl: origin + path }), /未转义/u);
    }
    assert.throws(() => validateAdapter({ ...entry.adapter, evidenceUrl: origin + '/guide/{page}' }), /未转义/u);

    const loginUrl = origin + "/login/%7Bscope%7D?slot[0]=%7Bx%7D&label=one'two";
    const evidenceUrl = origin + '/guide?topic=course%20import';
    const [adapter] = directoryOf(bundle(1, [{ ...entry, adapter: { ...entry.adapter, loginUrl, evidenceUrl } }])).adapters;
    assert.equal(adapter.loginUrl, loginUrl);
    assert.equal(adapter.evidenceUrl, evidenceUrl);
});

test('合成强智投影回放得到精确课程结果，拒绝错误输出和非 parser 入口', async () => {
    assert.equal(await replayEntry(entry), 1);
    await assert.rejects(replayEntry({ ...entry, source: 'function scheduleHtmlParser(input) { return []; }' }), /结果不能为空/u);
    assert.throws(() => validateSource('\uFEFF' + entry.source), /UTF-8/u);
    assert.throws(() => validateSource(' \n'), /UTF-8/u);
    await assert.rejects(replayEntry({ ...entry, source: 'function scheduleHtmlParser(input) { return fetch(input); }' }), /fetch is not defined/u);
    await assert.rejects(replayEntry({ ...entry, source: 'function scheduleHtmlParser(input) { return parseWeeks(input); }' }),
        /parseWeeks is not defined/u);
    await assert.rejects(readEntry(template), /仅供演示/u);
    const production = await readSources(fileURLToPath(new URL('../adapters/', import.meta.url)));
    assert(production.entries.every((row) => row.school.id !== entry.school.id));
});

test('宿主入口守卫拒绝全局备用入口，保留局部辅助逻辑', async () => {
    for (const name of ['scheduleHtmlProvider', 'scheduleTimer', 'parse', 'run', 'extractTermOptions', 'navigateToSchedule', 'detectPageState']) {
        const source = entry.source + '\nconst ' + name + ' = false;';
        await assert.rejects(replayEntry({ ...entry, source }), /不支持的宿主入口/u);
    }
    await assert.rejects(replayEntry({ ...entry, source: 'const scheduleHtmlParser = () => []; ' }), /不支持的宿主入口/u);
    const source = entry.source
        .replace('function scheduleHtmlParser(input) {', 'globalThis.scheduleHtmlParser = async function parser(input) {')
        .replace('const { data } = JSON.parse(input);', 'const parse = JSON.parse;\nconst { data } = parse(input);')
        .replace('return JSON.stringify(courses);', 'return courses;');
    assert.equal(await replayEntry({ ...entry, source }), 1);
    const broken = entry.source.replace('return JSON.stringify(courses);',
        'return JSON.stringify(courses).replace("[53]", "[53.0]");');
    await assert.rejects(replayEntry({ ...entry, source: broken }), /JSON 格式无效/u);
});

test('回放拒绝顶层 data 与有效 courses 并存的包装对象', async () => {
    const mixed = '{data: [{name: "占位"}], result: {courses}}';
    for (const result of [mixed, 'JSON.stringify(' + mixed + ')', '{toJSON() { return courses; }}']) {
        const source = entry.source.replace('return JSON.stringify(courses);', 'return ' + result + ';');
        await assert.rejects(replayEntry({ ...entry, source }), /结果须为课程数组/u);
    }
});

test('课表验证对齐字段、周节次、条数及离散课程展开上限', () => {
    const xiaoai = {
        name: '课'.repeat(512), teacher: '', position: '演示教室', dayOfWeek: 7,
        weeks: [53], sections: [{ section: 64 }],
    };
    const native = {
        name: '示例课程', dayOfWeek: 7, startSection: 64, duration: 1, startWeek: 53, endWeek: 53, weekType: 2,
    };
    validateCourses([xiaoai, native]);
    for (const override of [
        { name: '课'.repeat(513) }, { teacher: '教师\u0085示例' }, { position: '点'.repeat(513) },
        { weeks: [54] }, { weeks: Array(54).fill(1) }, { sections: [65] }, { sections: Array(65).fill(1) },
    ]) {
        assert.throws(() => validateCourses([{ ...xiaoai, ...override }]));
    }
    assert.throws(() => validateCourses([{ ...native, duration: 2 }]), /整数越界/u);
    assert.throws(() => validateCourses([{ ...native, startWeek: 2, endWeek: 1 }]), /整数越界/u);
    assert.throws(() => validateCourses([]), /不能为空/u);
    validateCourses(Array(2_000).fill(native));
    assert.throws(() => validateCourses(Array(2_001).fill(native)), /数组大小越界/u);

    const split = {
        ...xiaoai,
        weeks: Array.from({ length: 18 }, (_, index) => index * 3 + 1),
        sections: Array.from({ length: 32 }, (_, index) => index * 2 + 1),
    };
    validateCourses(Array(3).fill(split));
    assert.throws(() => validateCourses(Array(4).fill(split)), /课程拆分后超过 2000 条/u);
});

test('签发链只校验 parser 文本并原样签入对象', async () => {
    const source = 'throw new Error("签发作业不得运行 parser");\n' + entry.source;
    const signed = bundle(1, [{ ...entry, source }]);
    const payload = openAdaptersManifest(signed.envelope, publicKey, now);
    const objects = await readAdaptersObjects(payload, (path) => signed.objects.get(path));
    const [binding] = directoryOf(signed).parserObjects;
    assert.equal(JSON.parse(objects.get(binding.path)).source, source);
    await assert.rejects(replayEntry({ ...entry, source }), /签发作业不得运行 parser/u);
});

function fakeMirrors(initial = [null, null], { corrupt = '' } = {}) {
    const events = [];
    const mirrors = ['github', 'cnb'].map((id, index) => {
        const publicRoot = 'https://' + id + '.invalid/';
        const files = new Map([['static-origin.txt', Buffer.from('dawn-course-static ' + id + '\n')]]);
        if (initial[index]) {
            files.set(adaptersManifestName, initial[index].envelope);
            for (const [path, bytes] of initial[index].objects) files.set(path, bytes);
        }
        return {
            config: { id, publicRoot }, files,
            async read(path) { return files.get(path) ?? null; },
            async requireStableHead() {},
            async write(changes) {
                for (const [path, bytes] of changes) {
                    events.push(['write', id, path]);
                    files.set(path, bytes);
                }
            },
        };
    });
    async function fetcher(url, options) {
        assert.equal(options.credentials, 'omit');
        const mirror = mirrors.find((site) => site.config.publicRoot === url.origin + '/');
        const path = url.pathname.slice(1);
        events.push(['anonymous', mirror.config.id, path]);
        const bytes = mirror.files.get(path);
        if (bytes && path === corrupt && mirror.config.id === 'cnb') return new Response(Buffer.alloc(bytes.length));
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    }
    const apply = (candidate) => promoteAdapters(candidate, mirrors, publicKey, { fetcher, retryDelay: 0, clock: () => now });
    return { mirrors, events, apply };
}

test('所有对象先匿名核验，之后才推广清单；同一签名产物重复运行没有写入', async () => {
    const sample = bundle(2);
    assert(bundle(2).envelope.equals(sample.envelope));
    const { mirrors, events, apply } = fakeMirrors();
    await apply(sample);
    const firstWrite = events.findIndex(([action, , path]) => action === 'write' && path === adaptersManifestName);
    for (const mirror of mirrors) {
        for (const path of sample.objects.keys()) {
            assert(events.slice(0, firstWrite).some(([action, id, observed]) =>
                action === 'anonymous' && id === mirror.config.id && observed === path));
        }
        assert(mirror.files.get(adaptersManifestName).equals(sample.envelope));
    }
    const count = events.filter(([action]) => action === 'write').length;
    await apply(sample);
    assert.equal(events.filter(([action]) => action === 'write').length, count);
});

test('已过期历史阻挡回退和同修订冲突，撤回保留不可变旧对象', async () => {
    const previous = bundle(9, [entry], now - 200);
    const { mirrors, events, apply } = fakeMirrors([previous, previous]);
    await assert.rejects(apply(bundle(8)), /修订回退/u);
    await assert.rejects(apply(bundle(9)), /同修订内容冲突/u);
    assert(!events.some(([action]) => action === 'write'));
    const withdrawal = bundle(10, []);
    await apply(withdrawal);
    for (const mirror of mirrors) {
        assert(mirror.files.get(adaptersManifestName).equals(withdrawal.envelope));
        for (const [path, bytes] of previous.objects) assert(mirror.files.get(path).equals(bytes));
    }
});

test('任一站点的对象未通过匿名验活时，各站均不推广签名清单', async () => {
    const sample = bundle(2);
    const { mirrors, apply } = fakeMirrors(undefined, { corrupt: sample.payload.resources.directory.path });
    await assert.rejects(apply(sample), /匿名字节核验失败/u);
    assert(mirrors.every((mirror) => !mirror.files.has(adaptersManifestName)));
});
