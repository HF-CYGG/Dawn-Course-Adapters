import assert from 'node:assert/strict';
import { anonymousGet, verifyPublicApks, verifyPublicBytes } from './anonymous-http.mjs';
import { staticProbeFetcher } from './git-mirror.mjs';
import {
    effectiveApkFloor, integer, manifestLimit, manifestName, nowSeconds, openManifest, readJson,
    resourceNames, sameApkIdentity, verifyResourceBytes,
} from './protocol.mjs';

const markerPath = 'static-origin.txt';

function resourceRevision(name, bytes) {
    const resource = readJson(bytes);
    if (name === 'directory') {
        assert(resource?.version === 2 && !Object.hasOwn(resource, 'baseRevision'), '目录历史对象须为 v2 全量文档');
        integer(resource.revision, 1);
    } else {
        assert(resource?.kind === 'dawn-edu-fingerprints' && resource.schemaVersion === 1, '指纹历史对象须为 v1 文档');
        integer(resource.revision, 1, 2_147_483_647);
    }
    return resource.revision;
}

/** 历史对象先按签名描述核验，数据修订号相同则保留原字节。 */
async function requireForwardResources(mirror, previous, bundle, revisions) {
    for (const name of resourceNames) {
        const entry = previous.resources[name];
        const bytes = await mirror.read(entry.path, entry.size);
        verifyResourceBytes(entry, bytes);
        if (!revisions.has(name)) continue;
        const oldRevision = resourceRevision(name, bytes);
        const newRevision = revisions.get(name);
        assert(newRevision > oldRevision || (newRevision === oldRevision &&
            bytes.equals(bundle.objects.get(bundle.payload.resources[name].path))), name + ' 修订回退或同修订内容冲突');
    }
}

/**
 * 跨平台无法作一次原子提交。推广前核验全部对象，部分推广失败后只重试同一产物。
 * Git 提供修订历史与并发检查，匿名端点单独证明分发路径。
 */
export async function promote(bundle, mirrors, publicKey, {
    fetcher, retryDelay, redirectOrigins, clock = nowSeconds, log = () => {},
} = {}) {
    const states = [];
    const revisions = new Map(['directory', 'fingerprints'].map((name) => [
        name, resourceRevision(name, bundle.objects.get(bundle.payload.resources[name].path)),
    ]));
    const { update } = bundle.payload;
    const nextFloor = effectiveApkFloor(bundle.payload);
    let observedFloor = false;
    for (const mirror of mirrors) {
        const { id, publicRoot } = mirror.config;
        const mirrorFetcher = staticProbeFetcher(publicRoot, fetcher);
        log(id, '预检静态分支');
        const marker = Buffer.from('dawn-course-static ' + id + '\n');
        assert(marker.equals(await mirror.read(markerPath, marker.length) ?? Buffer.alloc(0)), '镜像缺少对应分支标记');
        await verifyPublicBytes(publicRoot, markerPath, marker, { fetcher: mirrorFetcher, retryDelay });
        const before = await mirror.read(manifestName, manifestLimit);
        const visibleBefore = await anonymousGet(new URL(manifestName, publicRoot).href, {
            limit: manifestLimit, allowMissing: true, fetcher: mirrorFetcher, retryDelay,
        });
        assert((before === null && visibleBefore === null) ||
            (before !== null && visibleBefore !== null && before.equals(visibleBefore)), '匿名清单与 Git 分支不一致');
        if (before) {
            const previous = openManifest(before, publicKey, null);
            assert(previous.revision < bundle.payload.revision ||
                (previous.revision === bundle.payload.revision && before.equals(bundle.envelope)), '清单修订回退或同修订内容冲突');
            await requireForwardResources(mirror, previous, bundle, revisions);
            const oldFloor = effectiveApkFloor(previous);
            if (oldFloor) {
                observedFloor = true;
                assert(nextFloor, 'APK 版本下限不能丢失');
                const same = sameApkIdentity(nextFloor, oldFloor);
                assert(update ? same || nextFloor.versionCode > oldFloor.versionCode : same,
                    'APK 版本回退、同版本摘要冲突或无安装授权时改变版本下限');
            }
        }
        const missing = new Map();
        for (const [path, expected] of bundle.objects) {
            const existing = await mirror.read(path, expected.length);
            if (existing === null) missing.set(path, expected);
            else assert(existing.equals(expected), '已有内容寻址对象字节不一致');
        }
        states.push({ mirror, before, missing });
    }

    // 新镜像可能没有历史，由已有镜像证明撤下 APK 时保留的是已发布身份。
    assert(update || !nextFloor || observedFloor, '无 APK 安装授权时不能凭空设置版本下限');
    for (const { mirror } of states) await mirror.requireStableHead();
    for (const { mirror, missing } of states) {
        log(mirror.config.id, '同步不可变对象');
        await mirror.write(missing, '同步 Android 候选静态对象');
    }
    for (const { mirror } of states) {
        const { id, publicRoot } = mirror.config;
        const mirrorFetcher = staticProbeFetcher(publicRoot, fetcher);
        log(id, '匿名核验静态对象');
        for (const [path, expected] of bundle.objects) {
            await verifyPublicBytes(publicRoot, path, expected, { fetcher: mirrorFetcher, retryDelay });
        }
    }
    await verifyPublicApks(update, { fetcher, redirectOrigins, retryDelay });
    for (const { mirror } of states) await mirror.requireStableHead();
    for (const { mirror, before } of states) {
        const { id, publicRoot } = mirror.config;
        const mirrorFetcher = staticProbeFetcher(publicRoot, fetcher);
        assert(bundle.payload.expiresAt > clock(), '停止推广已经过期的清单');
        log(id, '推广签名清单');
        const files = before?.equals(bundle.envelope) ? new Map() : new Map([[manifestName, bundle.envelope]]);
        await mirror.write(files, '推广 Android 候选签名清单');
        await verifyPublicBytes(publicRoot, manifestName, bundle.envelope, { fetcher: mirrorFetcher, retryDelay });
        log(id, '匿名清单核验通过');
    }
}
