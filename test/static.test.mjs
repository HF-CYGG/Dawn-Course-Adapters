import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, sign, verify } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { anonymousGet, verifyPublicApks, verifyPublicBytes } from '../lib/anonymous-http.mjs';
import { readRelease } from '../lib/bundle.mjs';
import { mirrorAuth, mirrorConfig, staticProbeFetcher } from '../lib/git-mirror.mjs';
import {
    effectiveApkFloor, jsonBytes, manifestName, openManifest, readJson, readPublicKey, resourcePath, seal, sha256,
} from '../lib/protocol.mjs';
import { promote } from '../lib/publish.mjs';
import { validateResource } from '../lib/resource-data.mjs';

const now = 1_798_000_000;
const fixture = fileURLToPath(new URL('../fixtures/candidate/', import.meta.url));
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
const { payload, objects } = await readRelease(fixture, now);

function candidate(overrides = {}, signingTime = now, resourceBytes = objects) {
    const next = { ...payload, ...overrides };
    return { payload: next, envelope: seal(next, privateKey, publicKey, signingTime), objects: resourceBytes };
}

function nextWithResource(name, bytes) {
    const digest = sha256(bytes);
    const path = resourcePath(digest);
    const descriptor = { path, size: bytes.length, sha256: digest };
    const resourceBytes = new Map(objects);
    resourceBytes.delete(payload.resources[name].path);
    resourceBytes.set(path, bytes);
    return candidate({ revision: payload.revision + 1, resources: { ...payload.resources, [name]: descriptor } }, now, resourceBytes);
}

test('使用标准 Base64、SPKI 和原始 UTF-8 字节验签', () => {
    const envelope = readJson(candidate().envelope);
    assert.deepEqual(Object.keys(envelope), ['payload', 'signature']);
    const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const payloadBytes = Buffer.from(envelope.payload, 'base64');
    const signature = Buffer.from(envelope.signature, 'base64');
    const key = readPublicKey(spki);
    assert(verify('sha256', payloadBytes, { key, padding: constants.RSA_PKCS1_PADDING }, signature));
    assert.deepEqual(openManifest(jsonBytes(envelope), key, now), payload);
    assert.throws(() => openManifest(jsonBytes({ ...envelope, alg: 'rsa-sha256' }), key, now), /字段/u);
    assert.throws(() => openManifest(jsonBytes({ ...envelope, signature: envelope.signature.replace(/=+$/u, '') }), key, now), /Base64/u);
    const recoded = Buffer.from(JSON.stringify(payload, null, 2), 'utf8').toString('base64');
    assert.throws(() => openManifest(jsonBytes({ payload: recoded, signature: envelope.signature }), key, now), /签名/u);
});

test('拒绝签名内容中的重复字段、路径偏移、过期及超前签发', () => {
    const bytesWithDuplicate = Buffer.from(jsonBytes(payload).toString().replace('"schemaVersion":1', '"schemaVersion":1,"schema\\u0056ersion":1'));
    const signature = sign('sha256', bytesWithDuplicate, { key: privateKey, padding: constants.RSA_PKCS1_PADDING });
    const envelope = jsonBytes({ payload: bytesWithDuplicate.toString('base64'), signature: signature.toString('base64') });
    assert.throws(() => openManifest(envelope, publicKey, now), /重复/u);
    const resources = structuredClone(payload.resources);
    resources.rules.path = '../rules.json';
    assert.throws(() => candidate({ resources }), /资源路径/u);
    assert.throws(() => candidate({ revision: Number.MAX_SAFE_INTEGER + 1 }), /整数/u);
    assert.throws(() => candidate({ issuedAt: now + 301 }), /尚未/u);
    assert.throws(() => candidate({ expiresAt: now + 31 * 86_400 }), /有效期/u);
    assert.throws(() => openManifest(candidate().envelope, publicKey, payload.expiresAt), /过期/u);
});

test('目录、指纹与规则校验拒绝登录地址、个人资料及未批准能力', () => {
    const documents = {};
    for (const name of ['directory', 'fingerprints', 'rules']) {
        documents[name] = readJson(objects.get(payload.resources[name].path));
        validateResource[name](documents[name]);
    }
    const { directory, fingerprints, rules } = documents;
    directory.adapters[0].loginUrl = 'https://school.invalid/';
    assert.throws(() => validateResource.directory(directory), /字段/u);
    delete directory.adapters[0].loginUrl;
    directory.schools[0].aliases.push('student@example.invalid');
    assert.throws(() => validateResource.directory(directory), /链接/u);
    fingerprints.schools.push({ studentId: 'personal data' });
    assert.throws(() => validateResource.fingerprints(fingerprints), /大小/u);
    fingerprints.schools = [];
    fingerprints.systems[0].variants[0].signals[0].value = 'unsupported';
    assert.throws(() => validateResource.fingerprints(fingerprints), /APK/u);
    rules.rules[0].adapterId = 'unapproved-adapter';
    assert.throws(() => validateResource.rules(rules), /未获批准/u);
    rules.rules[0] = { adapterId: 'synthetic-demo', kind: 'swap-teacher-location', url: 'https://school.invalid/' };
    assert.throws(() => validateResource.rules(rules), /字段/u);
});

const apk = Buffer.from('synthetic apk bytes');
const update = {
    versionCode: 142, versionName: '1.0.0-candidate', forceUpdate: false, fileSize: apk.length, sha256: sha256(apk),
    downloadUrl: 'https://download.example.invalid/release.apk',
    mirrors: [{ url: 'https://other.example.invalid/release.apk' }],
};
const apkFloor = { versionCode: update.versionCode, sha256: update.sha256 };

test('可选 APK 元数据保留通用包验证信息并禁止强更和非 HTTPS', () => {
    assert.equal(openManifest(candidate({ update }).envelope, publicKey, now).update.sha256, sha256(apk));
    assert.throws(() => candidate({ update: { ...update, forceUpdate: true } }), /强更/u);
    assert.throws(() => candidate({ update: { ...update, minSupportedVersionCode: 1 } }), /强更/u);
    assert.throws(() => candidate({ update: { ...update, downloadUrl: 'http://download.example.invalid/' } }), /HTTPS/u);
    assert.throws(() => candidate({ update: { ...update, fileSize: 0 } }), /整数/u);
});

test('APK 版本下限线格式严格且必须匹配已签下载身份', () => {
    assert.equal(effectiveApkFloor(openManifest(candidate().envelope, publicKey, now)), undefined);
    assert.deepEqual(effectiveApkFloor(openManifest(candidate({ update }).envelope, publicKey, now)), apkFloor);
    assert.deepEqual(openManifest(candidate({ update, apkFloor }).envelope, publicKey, now).apkFloor, apkFloor);
    const ruleOnly = openManifest(candidate({ apkFloor }).envelope, publicKey, now);
    assert.deepEqual(effectiveApkFloor(ruleOnly), apkFloor);
    assert.equal(ruleOnly.update, undefined);
    assert.throws(() => candidate({ update, apkFloor: { ...apkFloor, versionCode: 143 } }), /身份不一致/u);
    assert.throws(() => candidate({ apkFloor: { ...apkFloor, sha256: apkFloor.sha256.toUpperCase() } }), /SHA-256/u);
    assert.throws(() => candidate({ apkFloor: { ...apkFloor, extra: true } }), /字段/u);
    assert.throws(() => candidate({ apkFloor: null }), /JSON 对象/u);
    for (const versionCode of [0, -1, 1.5, '142', 2_147_483_648]) {
        assert.throws(() => candidate({ apkFloor: { ...apkFloor, versionCode } }), /整数/u);
    }
    const bytes = Buffer.from(JSON.stringify({ ...payload, apkFloor }).replace('"versionCode":142', '"versionCode":142.0'));
    const signature = sign('sha256', bytes, { key: privateKey, padding: constants.RSA_PKCS1_PADDING });
    const envelope = jsonBytes({ payload: bytes.toString('base64'), signature: signature.toString('base64') });
    assert.throws(() => openManifest(envelope, publicKey, now), /JSON 格式/u);
});

test('匿名验活只允许精确批准的 APK 重定向并核对流式摘要', async () => {
    const calls = [];
    const fetcher = async (url, options) => {
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'manual');
        assert(!Object.hasOwn(options.headers, 'Authorization') && !Object.hasOwn(options.headers, 'Cookie'));
        calls.push(url.origin);
        if (url.hostname === 'download.example.invalid') {
            return Response.redirect('https://cdn.example.invalid/a.apk?ticket=example', 302);
        }
        return new Response(apk);
    };
    await assert.rejects(verifyPublicApks(update, { fetcher }), /重定向/u);
    await assert.rejects(verifyPublicApks(update, { fetcher, redirectOrigins: new Set(['https://elsewhere.invalid']) }), /未获/u);
    calls.length = 0;
    await verifyPublicApks(update, { fetcher, redirectOrigins: new Set(['https://cdn.example.invalid']) });
    assert.deepEqual(calls, ['https://download.example.invalid', 'https://cdn.example.invalid', 'https://other.example.invalid']);
    await assert.rejects(verifyPublicApks({ ...update, sha256: '0'.repeat(64) }, {
        fetcher: async () => new Response(apk),
    }), /摘要/u);
    await assert.rejects(anonymousGet('https://mirror.example.invalid/', {
        limit: 4, fetcher: async () => new Response(Buffer.alloc(5)),
    }), /读取失败/u);
});

function network() {
    const events = [];
    const sites = new Map();
    const setup = (id, settings = {}) => {
        const host = id + '.example.invalid';
        const files = new Map([['static-origin.txt', Buffer.from('dawn-course-static ' + id + '\n')]]);
        sites.set(host, { files, settings });
        return {
            files,
            config: { id, publicRoot: 'https://' + host + '/candidate/' },
            async read(path) { return files.get(path) ?? null; },
            async requireStableHead() {
                if (settings.race) throw new Error('模拟分支并发写入');
            },
            async write(next) {
                events.push(['write', id]);
                for (const [path, bytes] of next) {
                    events.push(['push', id, path]);
                    if (settings.failAt === path) throw new Error('模拟推送失败');
                    files.set(path, bytes);
                }
            },
        };
    };
    const fetcher = async (url) => {
        if (url.pathname === '/release.apk' &&
            (url.hostname === 'download.example.invalid' || url.hostname === 'other.example.invalid')) {
            events.push(['apk', url.hostname, url.pathname]);
            return new Response(apk);
        }
        const { files, settings } = sites.get(url.host);
        const path = url.pathname.slice('/candidate/'.length);
        events.push(['get', url.host.split('.')[0], path]);
        if (settings.corrupt === path) return new Response('<html>login</html>');
        const bytes = files.get(path);
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    };
    const publish = (bundle, mirrors) => promote(bundle, mirrors, publicKey, { fetcher, retryDelay: 0, clock: () => now });
    return { setup, publish, events };
}

function install(mirror, bundle) {
    mirror.files.set(manifestName, bundle.envelope);
    for (const [path, bytes] of bundle.objects) mirror.files.set(path, bytes);
}

test('对象先同步并逐站核验，所有镜像最终收到同一清单', async () => {
    const { setup, publish, events } = network();
    const mirrors = ['github', 'cnb', 'gitcode'].map((id) => setup(id));
    await publish(candidate(), mirrors);
    const firstPromotion = events.findIndex(([kind, , path]) => kind === 'push' && path === manifestName);
    const verifiedObjects = events.slice(0, firstPromotion).filter(([kind, , path]) => kind === 'get' && path.startsWith('objects/'));
    assert.equal(verifiedObjects.length, objects.size * mirrors.length);
    for (const mirror of mirrors) assert(candidate().envelope.equals(mirror.files.get(manifestName)));
});

test('任一匿名线路损坏则阻止所有镜像推广清单', async () => {
    const { setup, publish, events } = network();
    const mirrors = [setup('github'), setup('gitcode', { corrupt: payload.resources.rules.path })];
    await assert.rejects(publish(candidate(), mirrors), /匿名字节/u);
    assert(!events.some(([kind, , path]) => kind === 'push' && path === manifestName));
});

test('过期历史仍防回退，且同修订的不同载荷在同步前失败', async () => {
    const { setup, publish, events } = network();
    const mirror = setup('cnb');
    const expired = candidate({ revision: payload.revision + 1, issuedAt: now - 120, expiresAt: now - 60 }, now - 100);
    mirror.files.set(manifestName, expired.envelope);
    await assert.rejects(publish(candidate(), [mirror]), /修订回退/u);
    mirror.files.set(manifestName, candidate({ expiresAt: now + 1_000 }).envelope);
    await assert.rejects(publish(candidate(), [mirror]), /修订回退/u);
    assert(!events.some(([kind]) => kind === 'push'));
});

test('镜像首次写入前拒绝过期历史的对象回退和同修订字节冲突', async () => {
    for (const name of ['directory', 'fingerprints']) {
        const { setup, publish, events } = network();
        const empty = setup('github');
        const existing = setup('cnb');
        const expired = candidate({ issuedAt: now - 120, expiresAt: now - 60 }, now - 100);
        install(existing, expired);
        const old = readJson(objects.get(payload.resources[name].path));
        const reversed = nextWithResource(name, jsonBytes({ ...old, revision: old.revision - 1 }));
        const reformatted = nextWithResource(name, Buffer.from(JSON.stringify(old, null, 2)));
        const message = new RegExp(name + ' 修订回退', 'u');
        await assert.rejects(publish(reversed, [empty, existing]), message);
        await assert.rejects(publish(reformatted, [empty, existing]), message);
        assert(!events.some(([kind]) => kind === 'write'));

        const advanced = nextWithResource(name, jsonBytes({ ...old, revision: old.revision + 1 }));
        await publish(advanced, [empty, existing]);
        assert(advanced.envelope.equals(existing.files.get(manifestName)));
    }
});

test('历史清单签名正确时仍须核验每个旧对象的存在、大小和摘要', async () => {
    const { setup, publish, events } = network();
    const empty = setup('github');
    const existing = setup('gitcode');
    const previous = candidate();
    const next = candidate({ revision: payload.revision + 1 });
    const fault = /签名对象缺失或大小、摘要不匹配/u;
    install(existing, previous);
    const rulePath = payload.resources.rules.path;
    existing.files.delete(rulePath);
    await assert.rejects(publish(next, [empty, existing]), fault);

    const ruleBytes = previous.objects.get(rulePath);
    existing.files.set(rulePath, Buffer.from('shorter'));
    await assert.rejects(publish(next, [empty, existing]), fault);
    const changed = Buffer.from(ruleBytes);
    changed[0] = 0x5b;
    existing.files.set(rulePath, changed);
    await assert.rejects(publish(next, [empty, existing]), fault);
    assert(!events.some(([kind]) => kind === 'write'));
});

test('清单修订增加时也拒绝 APK 版本回退或同版本替换包体', async () => {
    const { setup, publish, events } = network();
    const mirror = setup('github');
    install(mirror, candidate({ update }));
    const revision = payload.revision + 1;
    await assert.rejects(publish(candidate({ revision, update: { ...update, versionCode: 141 } }), [mirror]), /APK 版本/u);
    await assert.rejects(publish(candidate({ revision, update: { ...update, sha256: '0'.repeat(64) } }), [mirror]), /APK 版本/u);
    assert(!events.some(([kind]) => kind === 'push'));
});

test('APK 撤授权继承过期历史下限，新镜像可同步且后续更新无法回退', async () => {
    const { setup, publish, events } = network();
    const existing = setup('github');
    const empty = setup('cnb');
    const expired = candidate({ update, issuedAt: now - 120, expiresAt: now - 60 }, now - 100);
    install(existing, expired);
    const withdrawn = candidate({ revision: payload.revision + 1, apkFloor });
    await publish(withdrawn, [empty, existing]);
    assert(!events.some(([kind]) => kind === 'apk'));
    for (const mirror of [empty, existing]) {
        assert(withdrawn.envelope.equals(mirror.files.get(manifestName)));
    }

    events.length = 0;
    const revision = payload.revision + 2;
    await assert.rejects(publish(candidate({ revision }), [existing]), /下限不能丢失/u);
    await assert.rejects(publish(candidate({ revision, apkFloor: { ...apkFloor, versionCode: 143 } }), [existing]), /改变版本下限/u);
    await assert.rejects(publish(candidate({ revision, apkFloor: { ...apkFloor, sha256: '0'.repeat(64) } }), [existing]), /改变版本下限/u);
    await assert.rejects(publish(candidate({ revision, update: { ...update, versionCode: 141 } }), [existing]), /版本回退/u);
    await assert.rejects(publish(candidate({ revision, update: { ...update, sha256: '0'.repeat(64) } }), [existing]), /同版本摘要冲突/u);
    assert(!events.some(([kind]) => kind === 'write'));

    const newer = candidate({ revision, update: { ...update, versionCode: 143 } });
    await publish(newer, [empty, existing]);
    assert(events.some(([kind]) => kind === 'apk'));
    assert(newer.envelope.equals(existing.files.get(manifestName)));
});

test('规则版本无 APK 历史时不可凭空建立版本下限', async () => {
    const { setup, publish, events } = network();
    const mirror = setup('gitcode');
    const next = candidate({ revision: payload.revision + 1, apkFloor });
    await assert.rejects(publish(next, [mirror]), /凭空设置/u);
    install(mirror, candidate());
    await assert.rejects(publish(next, [mirror]), /凭空设置/u);
    assert(!events.some(([kind]) => kind === 'write'));
});

test('部分发布失败后重试原产物，已发布镜像不重复覆写', async () => {
    const { setup, publish, events } = network();
    const failure = { failAt: manifestName };
    const first = setup('github');
    const second = setup('gitcode', failure);
    const bundle = candidate();
    await assert.rejects(publish(bundle, [first, second]), /推送失败/u);
    assert(bundle.envelope.equals(first.files.get(manifestName)));
    assert(!second.files.has(manifestName));
    delete failure.failAt;
    events.length = 0;
    await publish(bundle, [first, second]);
    assert.deepEqual(events.filter(([kind]) => kind === 'push'), [['push', 'gitcode', manifestName]]);
    assert(bundle.envelope.equals(second.files.get(manifestName)));
});

test('分支在推广前发生变化时停止，且不会覆盖异常对象', async () => {
    const { setup, publish, events } = network();
    const mirror = setup('cnb', { race: true });
    await assert.rejects(publish(candidate(), [mirror]), /并发/u);
    assert(!events.some(([kind, , path]) => kind === 'push' && path === manifestName));
    events.length = 0;
    mirror.files.set(payload.resources.directory.path, Buffer.from('unexpected'));
    await assert.rejects(publish(candidate(), [mirror]), /内容寻址/u);
    assert(!events.some(([kind]) => kind === 'push'));
});

test('发布配置只允许专用 Git 仓库与匿名 HTTPS 根，凭据与目标一一对应', () => {
    const github = {
        id: 'github', gitUrl: 'https://github.com/HF-CYGG/Dawn-Course-Adapters.git',
        publicRoot: 'https://raw.githubusercontent.com/HF-CYGG/Dawn-Course-Adapters/refs/heads/candidate-static/',
        objectFormat: 'sha256',
    };
    const cnb = {
        id: 'cnb', gitUrl: 'https://cnb.cool/example/static/static-content',
        publicRoot: 'https://cnb.cool/example/static/static-content/-/git/raw/candidate-static/',
    };
    const gitcode = {
        id: 'gitcode', gitUrl: 'https://gitcode.com/example/static-content.git',
        publicRoot: 'https://raw.gitcode.com/example/static-content/raw/candidate-static/',
    };
    const atomgit = { ...gitcode, gitUrl: 'https://atomgit.com/example/static-content.git',
        publicRoot: 'https://raw.atomgit.com/example/static-content/raw/candidate-static/' };
    assert.deepEqual(mirrorConfig({ mirrors: [github, cnb, gitcode] }).mirrors.map((mirror) => mirror.objectFormat),
        ['sha256', 'sha1', 'sha1']);
    assert.equal(mirrorConfig({ mirrors: [atomgit] }).mirrors[0].publicRoot, atomgit.publicRoot);
    for (const [mirror, root] of [
        [github, github.publicRoot.replace('/HF-CYGG/', '/other-owner/')],
        [github, github.publicRoot.replace('Dawn-Course-Adapters', 'another-repo')],
        [github, github.publicRoot.replace('refs/heads/', '')],
        [github, github.publicRoot.replace('refs/heads/', 'refs/tags/')],
        [github, github.publicRoot.replace('candidate-static/', 'main/')],
        [github, github.publicRoot.replace('raw.githubusercontent.com/', 'raw.githubusercontent.com/ignored/../')],
        [cnb, cnb.publicRoot.replace('/static/static-content/', '/static-content/')],
        [gitcode, gitcode.publicRoot.replace('raw.gitcode.com', 'raw.atomgit.com')],
        [gitcode, gitcode.publicRoot.replace('raw.gitcode.com', 'unknown.example.invalid')],
        [gitcode, gitcode.publicRoot.replace('candidate-static/', 'candidate-static/objects/')],
    ]) {
        assert.throws(() => mirrorConfig({ mirrors: [{ ...mirror, publicRoot: root }] }), /精确对应/u);
    }
    for (const oldRepo of ['Dawn-Course', 'DawnCourse-server']) {
        assert.throws(() => mirrorConfig({ mirrors: [{
            ...github, gitUrl: github.gitUrl.replace('Dawn-Course-Adapters', oldRepo),
            publicRoot: github.publicRoot.replace('Dawn-Course-Adapters', oldRepo),
        }] }), /旧 Android 或服务器仓库/u);
    }
    assert.throws(() => mirrorConfig({ mirrors: [{ ...github, gitUrl: 'https://other.invalid/example/static-content' }] }), /Git 地址/u);
    assert.throws(() => mirrorConfig({ mirrors: [{ ...github, publicRoot: github.publicRoot + '?credential=example' }] }), /HTTPS/u);
    assert.throws(() => mirrorAuth({ cnb: { username: 'demo', token: 'placeholder' } }, [github]), /字段/u);
});

test('匿名端点遇 HTTP 429 限流时自动退避重试，耗尽后仅暴露脱敏状态码', async () => {
    const expected = Buffer.from('dawn-course-static gitcode\n');
    let attempts = 0;
    const recoveredFetcher = async () => {
        attempts += 1;
        if (attempts === 1) {
            return new Response('{"message":"rate limit"}', { status: 429, headers: { 'Retry-After': '1' } });
        }
        if (attempts === 2) {
            return new Response('{"message":"rate limit"}', { status: 429 });
        }
        return new Response(expected);
    };
    const bytes = await anonymousGet('https://gitcode.example.invalid/static-origin.txt', {
        limit: expected.length, expectedSize: expected.length, fetcher: recoveredFetcher, retryDelay: 0,
    });
    assert(expected.equals(bytes));
    assert.equal(attempts, 3);

    attempts = 0;
    await verifyPublicBytes('https://gitcode.example.invalid/', 'static-origin.txt', expected, {
        fetcher: recoveredFetcher, retryDelay: 0,
    });
    assert.equal(attempts, 3);

    let failedAttempts = 0;
    const secretBody = 'sensitive-gateway-error-body-placeholder';
    await assert.rejects(
        verifyPublicBytes('https://gitcode.example.invalid/', 'static-origin.txt', expected, {
            retryDelay: 0,
            fetcher: async () => {
                failedAttempts += 1;
                return new Response(secretBody, { status: 429 });
            },
        }),
        (error) => {
            assert.match(error.message, /匿名字节核验失败：static-origin\.txt（匿名端点返回 HTTP 429）/u);
            assert(!error.message.includes(secretBody));
            return true;
        },
    );
    assert.equal(failedAttempts, 6);
});

test('GitCode 静态候选探测改走官方 OpenAPI Raw 端点，其他镜像保持原样', async () => {
    const requested = [];
    const baseFetcher = async (url) => {
        requested.push(url.href);
        return new Response('ok');
    };
    const gitcodeRoot = 'https://raw.gitcode.com/yyh163/Dawn-Course-Adapters/raw/candidate-static/';
    const gitcodeFetcher = staticProbeFetcher(gitcodeRoot, baseFetcher);
    await gitcodeFetcher(new URL(gitcodeRoot + 'static-origin.txt'), {});
    await gitcodeFetcher(new URL(gitcodeRoot + 'objects/aa/bb.json'), {});
    assert.deepEqual(requested, [
        'https://api.gitcode.com/api/v5/repos/yyh163/Dawn-Course-Adapters/raw/static-origin.txt?ref=candidate-static',
        'https://api.gitcode.com/api/v5/repos/yyh163/Dawn-Course-Adapters/raw/objects/aa/bb.json?ref=candidate-static',
    ]);
    assert.throws(() => gitcodeFetcher(new URL('https://raw.gitcode.com/other/repo/raw/candidate-static/static-origin.txt'), {}), /超出固定仓库/u);
    assert.throws(() => gitcodeFetcher(new URL(gitcodeRoot + 'static-origin.txt?extra=1'), {}), /超出固定仓库/u);

    for (const root of [
        'https://cnb.cool/HF-CYGG/Dawn-Course-Adapters/-/git/raw/candidate-static/',
        'https://raw.githubusercontent.com/HF-CYGG/Dawn-Course-Adapters/refs/heads/candidate-static/',
        'https://raw.atomgit.com/yyh163/Dawn-Course-Adapters/raw/candidate-static/',
    ]) {
        assert.equal(staticProbeFetcher(root, baseFetcher), baseFetcher);
    }
});
