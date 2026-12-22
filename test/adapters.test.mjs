import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    adaptersDirectoryName, adaptersManifestName, assertMatchesSources, buildAdaptersBundle, checkSignedTransition,
    nextRevision, openAdaptersManifest, readAdaptersObjects, readSignedIndex,
} from '../lib/adapters-bundle.mjs';
import { replayEntry, validateCourses } from '../lib/adapters-replay.mjs';
import {
    gridKind, validateAdapter, validateCaptureKind, validateDirectory, validateParserPath, validateSource,
} from '../lib/adapters-schema.mjs';
import { validateRegistration } from '../lib/adapters-source.mjs';
import { jsonBytes, sealEnvelope, sha256 } from '../lib/protocol.mjs';

const now = 1_800_000_000;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const asset = (path) => readFileSync(new URL(
    '../templates/school-parser/upstream/assets/poxiao/resources/DEMO-SCHOOL/' + path, import.meta.url));
const sourceBytes = asset('parser.js');
const origin = 'https://school.invalid';
const entry = {
    id: 'demo-web',
    school: { id: 'demo-school', name: '合成示例学校', aliases: ['样例校'] },
    adapter: {
        id: 'demo-web', schoolId: 'demo-school', name: '强智网格示例', studentType: '本科生',
        provider: 'QIANGZHI', mode: 'web', status: 'trial', loginUrl: origin + '/login',
        loginOrigins: [origin], captureOrigins: [origin], capturePathPrefixes: ['/timetable'],
        evidenceUrl: origin + '/guide', entryCheckedOn: '2026-12-21', parserCheckedOn: '2026-12-21',
    },
    captureKind: gridKind,
    scriptPath: 'resources/DEMO-SCHOOL/parser.js',
    bytes: sourceBytes,
    source: sourceBytes.toString('utf8'),
    fixtures: [{
        inputName: 'basic.input.json',
        input: asset('fixtures/DEMO-WEB/basic.input.json').toString('utf8'),
        expected: asset('fixtures/DEMO-WEB/basic.expected.json').toString('utf8'),
    }],
};

function bundle(revision, entries = [entry], issuedAt = now) {
    const candidate = buildAdaptersBundle(entries, revision, issuedAt);
    return { ...candidate, envelope: sealEnvelope(candidate.payload, privateKey) };
}

const directoryOf = (candidate) => candidate.directory;
const fileReader = (sample) => (path) =>
    path === adaptersManifestName ? sample.envelope : sample.objects.get(path) ?? null;

test('固定路径的 v2 信封绑定目录与脚本原始 UTF-8 字节', async () => {
    const bytes = Buffer.concat([entry.bytes, Buffer.from('\r\n// 保留原始换行\r\n')]);
    const sample = bundle(2, [{ ...entry, bytes }]);
    const wrapper = JSON.parse(sample.envelope);
    assert.deepEqual(Object.keys(wrapper).sort(), ['payload', 'signature']);
    assert(Buffer.from(wrapper.payload, 'base64').equals(jsonBytes(sample.payload)));
    assert.equal(Buffer.from(wrapper.signature, 'base64').toString('base64'), wrapper.signature);
    assert.equal(sample.payload.schemaVersion, 2);
    assert.equal(sample.payload.resources.directory.path, adaptersDirectoryName);
    assert.deepEqual(openAdaptersManifest(sample.envelope, publicKey, now), sample.payload);
    assert.deepEqual(await readAdaptersObjects(sample.payload, fileReader(sample)), sample.objects);
    const [binding] = sample.directory.parserObjects;
    assert.equal(binding.path, entry.scriptPath);
    assert.equal(binding.captureKind, gridKind);
    assert.equal(binding.size, bytes.length);
    assert.equal(binding.sha256, sha256(bytes));
    assert(sample.objects.get(binding.path).equals(bytes));
    await assert.rejects(readAdaptersObjects(sample.payload, (path) =>
        path === binding.path ? Buffer.from(bytes.toString().replaceAll('\r\n', '\n')) : sample.objects.get(path)),
    /大小、摘要不匹配/u);
    assert.throws(() => assertMatchesSources([entry], sample), /执行目录不一致/u);
});

test('破晓作者源按客户端路径发布原字节，门禁拒绝缺失或不一致的副本', async () => {
    const bytes = Buffer.concat([entry.bytes, Buffer.from('\r\n// 原始换行 A\r\n')]);
    const changed = Buffer.concat([entry.bytes, Buffer.from('\r\n// 原始换行 B\r\n')]);
    const author = { ...entry, sourcePath: 'upstream/assets/poxiao/' + entry.scriptPath, bytes };
    const sample = bundle(2, [author]);
    assert.deepEqual([...sample.compatibilityCopies], [[entry.scriptPath, bytes]]);
    assert.equal(bundle(2, [{ ...entry, sourcePath: entry.scriptPath }]).compatibilityCopies.size, 0);
    assert.deepEqual(sample.directory.parserObjects, [{
        adapterId: entry.adapter.id, captureKind: gridKind, path: entry.scriptPath,
        size: bytes.length, sha256: sha256(bytes),
    }]);

    const read = fileReader(sample);
    const check = (source, readCurrent) => checkSignedTransition([source], () => null, readCurrent, () => publicKey, now);
    await check(author, read);
    for (const replacement of [null, changed]) {
        await assert.rejects(check(author, (path) => path === entry.scriptPath ? replacement : read(path)),
            /签名对象缺失或大小、摘要不匹配/u);
    }
    await assert.rejects(check({ ...author, bytes: changed }, read), /执行目录不一致/u);
});

test('固定资源路径拒绝编码、翻越、额外层级、反斜线与非法标识', () => {
    validateParserPath('resources/Alnum_123/Parser-2.1.js');
    for (const path of [
        'resources/a/%2f.js', 'resources/../a.js', 'resources/a/sub/p.js', 'resources/a/../p.js',
        'resources/a\\p.js', 'resources/-a/p.js', 'resources/a/.p.js', 'resources/a/P.JS',
        'resources/a/p.js?x', 'resources/a/p.js\n', '/resources/a/p.js',
    ]) assert.throws(() => validateParserPath(path), /路径无效/u);
});

test('作息声明可引用校内 JSON 和 YAML 文件，拒绝跨目录或脚本路径', () => {
    const row = {
        adapter_id: 'DEMO-WEB', adapter_name: '示例教务', category: 'BACHELOR_AND_ASSOCIATE',
        asset_js_path: 'parser.js', import_url: origin + '/login', maintainer: 'Dawn Course', description: '合成示例',
    };
    for (const path of ['time_schemes.json', 'schedules/campus.json', 'campus.yaml', 'campus.yml']) {
        validateRegistration({ ...row, time_schemes_file: path });
    }
    for (const path of ['../campus.json', '/campus.json', 'schedules/%2e%2e/campus.json', 'schedules\\campus.json', 'parser.js']) {
        assert.throws(() => validateRegistration({ ...row, time_schemes_file: path }), /作息文件相对路径无效/u);
    }
});

test('拒绝过期、超前签发、非标准 Base64 和额外字段', () => {
    const sample = bundle(7);
    assert.throws(() => openAdaptersManifest(sample.envelope, publicKey, now + 30 * 86400), /已过期/u);
    assert.equal(openAdaptersManifest(sample.envelope, publicKey, null).revision, 7);
    assert.throws(() => openAdaptersManifest(bundle(8, [], now + 301).envelope, publicKey, now), /尚未生效/u);
    assert.throws(() => openAdaptersManifest(sealEnvelope({
        ...sample.payload, expiresAt: sample.payload.expiresAt + 1,
    }, privateKey), publicKey, now), /有效期/u);
    const wrapper = JSON.parse(sample.envelope);
    assert.throws(() => openAdaptersManifest(jsonBytes({ ...wrapper, signature: wrapper.signature.replace(/=+$/u, '') }),
        publicKey, now), /Base64/u);
    assert.throws(() => openAdaptersManifest(sealEnvelope({ ...sample.payload, apkFloor: {} }, privateKey), publicKey, now),
        /字段/u);
});

test('启用、更新及撤回使用新签修订，旧信封只在执行目录一致时复用', async () => {
    const previous = bundle(9);
    const readBase = fileReader(previous);
    const missing = () => null;
    const check = (entries, base, current) => checkSignedTransition(entries, base, current, () => publicKey, now);
    await check([], missing, missing);
    await assert.rejects(check([entry], missing, missing), /须回填/u);
    await check([entry], readBase, readBase);
    await assert.rejects(check([], readBase, readBase), /执行目录不一致/u);
    await assert.rejects(check([], readBase, missing), /不可删除/u);
    await assert.rejects(check([], readBase, fileReader(bundle(8, []))), /高于基线/u);
    await assert.rejects(check([], readBase, fileReader(bundle(9, []))), /高于基线/u);
    await check([], readBase, fileReader(bundle(10, [])));
    assert.equal(nextRevision(previous, 8), 10);
    assert.equal(nextRevision(previous, now), now);
    await assert.rejects(readSignedIndex((path) =>
        path === adaptersManifestName ? previous.envelope : null, () => publicKey, now), /同时存在/u);
});

test('门禁只允许原样继承已验签的过期基线索引，新签与验证入口仍检查期限', async () => {
    const previous = bundle(9);
    const readBase = fileReader(previous);
    const expiredAt = previous.payload.expiresAt;
    const check = (entries, read) => checkSignedTransition(entries, readBase, read, () => publicKey, expiredAt);
    await check([entry], readBase);
    await assert.rejects(readSignedIndex(readBase, () => publicKey, expiredAt), /已过期/u);
    await assert.rejects(check([entry], fileReader(bundle(10))), /已过期/u);
    await check([entry], fileReader(bundle(10, [entry], expiredAt)));
    await assert.rejects(check([], readBase), /执行目录不一致/u);
    // 等价 JSON 的信封改写也属于新产物，不能重用旧修订。
    await assert.rejects(check([entry], (path) => path === adaptersManifestName
        ? Buffer.concat([previous.envelope, Buffer.from('\n')]) : readBase(path)), /高于基线/u);
    for (const altered of [adaptersDirectoryName, entry.scriptPath]) {
        await assert.rejects(check([entry], (path) => path === altered
            ? Buffer.concat([readBase(path), Buffer.from('\n')]) : readBase(path)), /大小、摘要不匹配/u);
    }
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
        studentType: 'undergraduate', campus: '校本部',
        provider: 'ZF', loginUrl: origin + '/', loginOrigins: [origin], captureOrigins: [origin],
        capturePathPrefixes: ['/kbcx/', '/jwglxt/kbcx/'],
    };
    validateAdapter(taishan);
    validateCaptureKind(taishan, 'zhengfang_v9');
    for (const scope of [{ studentType: 'postgraduate' }, { campus: '其他校区' }, { campus: undefined }]) {
        assert.throws(() => validateCaptureKind({ ...taishan, ...scope }, 'zhengfang_v9'), /学生身份和校区不可替换/u);
    }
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

test('合成强智投影回放得到精确课程结果，拒绝错误输出和非 parser 入口', () => {
    assert.equal(replayEntry(entry), 1);
    assert.throws(() => replayEntry({ ...entry, source: 'function scheduleHtmlParser(input) { return []; }' }), /结果不能为空/u);
    assert.throws(() => validateSource('\uFEFF' + entry.source), /UTF-8/u);
    assert.throws(() => validateSource(' \n'), /UTF-8/u);
    assert.throws(() => replayEntry({ ...entry, source: 'function scheduleHtmlParser(input) { return fetch(input); }' }), /fetch is not defined/u);
    assert.throws(() => replayEntry({ ...entry, source: 'function scheduleHtmlParser(input) { return parseWeeks(input); }' }),
        /parseWeeks is not defined/u);
});

const contractCourses = (week) => '[{"name":"合成课程","day":1,"weeks":[' + week + '],"sections":[1]}]';
const contractReplay = {
    ...entry,
    fixtures: [{
        inputName: 'contract.input.json',
        input: '{"data":[{"row":1,"col":1,"text":"合成课程"}]}',
        expected: contractCourses('53'),
    }],
};

test('宿主入口守卫拒绝全局备用入口，保留局部辅助逻辑和异步数组返回', () => {
    const parser = 'function scheduleHtmlParser() { return ' + contractCourses('53') + '; }';
    for (const name of ['scheduleHtmlProvider', 'scheduleTimer', 'parse', 'run', 'extractTermOptions', 'navigateToSchedule', 'detectPageState']) {
        const source = parser + '\nconst ' + name + ' = false;';
        assert.throws(() => replayEntry({ ...contractReplay, source }), /不支持的宿主入口/u);
    }
    const lexical = 'const scheduleHtmlParser = () => ' + contractCourses('53') + ';';
    assert.throws(() => replayEntry({ ...contractReplay, source: lexical }), /不支持的宿主入口/u);
    const source = 'globalThis.scheduleHtmlParser = async function parser() { const parse = JSON.parse; return parse(' +
        JSON.stringify(contractCourses('53')) + '); };';
    assert.equal(replayEntry({ ...contractReplay, source }), 1);
});

test('回放拒绝课程 JSON 字符串中使用浮点词法的整数数组项', () => {
    const parser = (week) => 'function scheduleHtmlParser() { return ' + JSON.stringify(contractCourses(week)) + '; }';
    assert.equal(replayEntry({ ...contractReplay, source: parser('53') }), 1);
    assert.throws(() => replayEntry({ ...contractReplay, source: parser('53.0') }), /JSON 格式无效/u);
});

test('回放拒绝顶层 data 与有效 courses 并存的包装对象', () => {
    const mixed = '{data: [{name: "占位"}], result: {courses}}';
    for (const result of [mixed, 'JSON.stringify(' + mixed + ')', '{toJSON() { return courses; }}']) {
        const source = 'function scheduleHtmlParser() { const courses = ' + contractCourses('53') +
            '; return ' + result + '; }';
        assert.throws(() => replayEntry({ ...contractReplay, source }), /结果须为课程数组/u);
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


test('签发数据链可处理原始 JS，回放才执行解析入口', async () => {
    const source = 'throw new Error("签发作业不得运行 parser");\n' + entry.source;
    const signed = bundle(3, [{ ...entry, bytes: Buffer.from(source) }]);
    const payload = openAdaptersManifest(signed.envelope, publicKey, now);
    const objects = await readAdaptersObjects(payload, fileReader(signed));
    assert.equal(objects.get(entry.scriptPath).toString('utf8'), source);
    assert.throws(() => replayEntry({ ...entry, source }), /签发作业不得运行 parser/u);
});
