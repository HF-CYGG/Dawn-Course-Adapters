import assert from 'node:assert/strict';
import { anonymousGet, verifyPublicBytes } from './anonymous-http.mjs';
import { adaptersManifestName, openAdaptersManifest, readAdaptersObjects } from './adapters-bundle.mjs';
import { manifestLimit, nowSeconds } from './protocol.mjs';

const markerPath = 'static-origin.txt';

/** 脚本修订单独前进。所有镜像的对象先匿名验活，才允许逐站推广相同信封。 */
export async function promoteAdapters(bundle, mirrors, publicKey, {
    fetcher, retryDelay, clock = nowSeconds, log = () => {},
} = {}) {
    const states = [];
    const verifyOptions = { fetcher, retryDelay };
    for (const mirror of mirrors) {
        const { id, publicRoot } = mirror.config;
        log(id, '预检脚本分发分支');
        const marker = Buffer.from('dawn-course-static ' + id + '\n');
        assert(marker.equals(await mirror.read(markerPath, marker.length) ?? Buffer.alloc(0)), '镜像缺少对应分支标记');
        await verifyPublicBytes(publicRoot, markerPath, marker, verifyOptions);
        const before = await mirror.read(adaptersManifestName, manifestLimit);
        const visible = await anonymousGet(new URL(adaptersManifestName, publicRoot).href, {
            limit: manifestLimit, allowMissing: true, fetcher,
        });
        assert(before === null ? visible === null : visible !== null && before.equals(visible),
            '脚本匿名清单与 Git 分支不一致');
        if (before) {
            // 已过期的已签清单仍记录该站见过的最高修订。
            const previous = openAdaptersManifest(before, publicKey, null);
            assert(previous.revision < bundle.payload.revision ||
                (previous.revision === bundle.payload.revision && before.equals(bundle.envelope)),
                '脚本清单修订回退或同修订内容冲突');
            await readAdaptersObjects(previous, (path, size) => mirror.read(path, size));
        }
        const missing = new Map();
        for (const [path, expected] of bundle.objects) {
            const existing = await mirror.read(path, expected.length);
            if (existing === null) missing.set(path, expected);
            else assert(existing.equals(expected), '已有内容寻址对象字节不一致');
        }
        states.push({ mirror, before, missing });
    }
    const requireFresh = () => assert(bundle.payload.expiresAt > clock(), '停止推广已经过期的脚本清单');
    requireFresh();
    for (const { mirror } of states) await mirror.requireStableHead();
    for (const { mirror, missing } of states) {
        if (missing.size > 0) await mirror.write(missing, '同步不可变教务脚本对象');
    }
    for (const { mirror } of states) {
        log(mirror.config.id, '匿名核验脚本对象');
        for (const [path, expected] of bundle.objects) {
            await verifyPublicBytes(mirror.config.publicRoot, path, expected, verifyOptions);
        }
    }
    for (const { mirror } of states) await mirror.requireStableHead();
    for (const { mirror, before } of states) {
        requireFresh();
        if (!before?.equals(bundle.envelope)) {
            await mirror.write(new Map([[adaptersManifestName, bundle.envelope]]), '推广教务脚本签名清单');
        }
        await verifyPublicBytes(mirror.config.publicRoot, adaptersManifestName, bundle.envelope, verifyOptions);
        log(mirror.config.id, '匿名脚本清单核验通过');
    }
}
