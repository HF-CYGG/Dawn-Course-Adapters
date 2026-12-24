import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitcodeRawFetcher, verifyPublicApks, verifyPublicBytes } from './lib/anonymous-http.mjs';
import { readBundle, readRelease, writeBundle } from './lib/bundle.mjs';
import { mirrorAuth, mirrorConfig, openGitMirror } from './lib/git-mirror.mjs';
import { manifestLimit, manifestName, readFileBounded, readJson, readPublicKey } from './lib/protocol.mjs';
import { promote } from './lib/publish.mjs';

const fixture = fileURLToPath(new URL('./fixtures/candidate/', import.meta.url));
const pinnedKey = () => readPublicKey(process.env.DAWN_STATIC_VERIFY_PUBLIC_KEY);

async function optionalRelease(path) {
    try {
        await access(path);
    } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    await readRelease(path);
}

async function configuredMirrors() {
    const value = process.env.DAWN_STATIC_MIRRORS;
    assert(value, '缺少静态镜像配置');
    return mirrorConfig(readJson(Buffer.from(value)));
}

async function main([command, ...args]) {
    switch (command) {
        case 'check': {
            assert(args.length === 1, '用法：node static.mjs check <输入目录>');
            const candidate = await readRelease(args[0]);
            console.log('候选输入通过，revision=' + candidate.payload.revision);
            return;
        }
        case 'check-reviewed': {
            assert(args.length === 0, '用法：node static.mjs check-reviewed');
            await readRelease(fixture);
            await optionalRelease(fileURLToPath(new URL('./release/', import.meta.url)));
            console.log('夹具与现有待发布数据检查通过');
            return;
        }
        case 'demo': {
            assert(args.length === 1, '用法：node static.mjs demo <新目录>');
            const candidate = await readRelease(fixture);
            const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
            await mkdir(args[0]);
            await writeBundle(join(args[0], 'bundle'), candidate, privateKey, publicKey);
            // 测试私钥从不序列化。APK 联调用公钥单独放在可发布目录之外。
            const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
            await writeFile(join(args[0], 'public-key.spki.b64'), spki + '\n', { flag: 'wx' });
            console.log('虚构候选生成，revision=' + candidate.payload.revision);
            return;
        }
        case 'sign': {
            assert(args.length === 3, '用法：node static.mjs sign <输入目录> <新产物目录> <预期 revision>');
            const candidate = await readRelease(args[0]);
            assert(String(candidate.payload.revision) === args[2], '审批修订号与已审核输入不一致');
            const publicKey = pinnedKey();
            assert(process.env.DAWN_STATIC_SIGNING_KEY, '缺少发布签名密钥');
            const privateKey = createPrivateKey(process.env.DAWN_STATIC_SIGNING_KEY);
            await writeBundle(args[1], candidate, privateKey, publicKey);
            console.log('候选已签发，revision=' + candidate.payload.revision);
            return;
        }
        case 'verify': {
            assert(args.length === 2, '用法：node static.mjs verify <产物目录> <SPKI 公钥文件>');
            const publicKey = readPublicKey((await readFileBounded(args[1], manifestLimit)).toString('utf8').trim());
            const bundle = await readBundle(args[0], publicKey);
            console.log('签名与全部资源核验通过，revision=' + bundle.payload.revision);
            return;
        }
        case 'probe': {
            assert(args.length === 1, '用法：node static.mjs probe <产物目录>');
            const bundle = await readBundle(args[0], pinnedKey());
            const config = await configuredMirrors();
            for (const { id, publicRoot } of config.mirrors) {
                const fetcher = gitcodeRawFetcher(publicRoot, 'candidate-static');
                for (const [path, bytes] of bundle.objects) await verifyPublicBytes(publicRoot, path, bytes, { fetcher });
                await verifyPublicBytes(publicRoot, manifestName, bundle.envelope, { fetcher });
                console.log(id + ' 匿名静态产物核验通过');
            }
            await verifyPublicApks(bundle.payload.update, config);
            return;
        }
        case 'publish': {
            assert(args.length === 3 && args[2] === '--apply', '用法：node static.mjs publish <产物目录> <新工作目录> --apply');
            const publicKey = pinnedKey();
            const bundle = await readBundle(args[0], publicKey);
            const config = await configuredMirrors();
            assert(process.env.DAWN_STATIC_MIRROR_AUTH, '缺少受保护的镜像凭据');
            const auth = mirrorAuth(readJson(Buffer.from(process.env.DAWN_STATIC_MIRROR_AUTH)), config.mirrors);
            await mkdir(args[1]);
            const mirrors = [];
            for (const mirror of config.mirrors) {
                mirrors.push(await openGitMirror(mirror, auth[mirror.id], join(args[1], mirror.id)));
            }
            await promote(bundle, mirrors, publicKey, {
                redirectOrigins: config.redirectOrigins, log: (id, status) => console.log(id + ' ' + status),
            });
            return;
        }
        default:
            throw new Error('可用命令：check、check-reviewed、demo、sign、verify、probe、publish');
    }
}

try {
    await main(process.argv.slice(2));
} catch (error) {
    console.error('静态分发失败：' + error.message);
    process.exitCode = 1;
}
