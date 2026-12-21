import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    buildAdaptersBundle, plainFile, readAdaptersBundle, readEntry, readReleaseSettings, readSources, writeAdaptersBundle,
} from './lib/adapters-bundle.mjs';
import { promoteAdapters } from './lib/adapters-publish.mjs';
import { replayEntry } from './lib/adapters-replay.mjs';
import { mirrorAuth, mirrorConfig, openGitMirror } from './lib/git-mirror.mjs';
import { integer, nowSeconds, readJson, readPublicKey } from './lib/protocol.mjs';

const root = (path) => fileURLToPath(new URL(path, import.meta.url));
const production = root('./adapters/');
const template = root('./templates/school-parser/');
const demoSettings = root('./fixtures/demo/');
const publicKey = () => readPublicKey(process.env.DAWN_ADAPTERS_VERIFY_PUBLIC_KEY);

function positiveArgument(value) {
    assert(/^[1-9][0-9]*$/u.test(value), '命令参数必须为正整数');
    const number = Number(value);
    integer(number, 1);
    return number;
}

function requiredJson(name) {
    const value = process.env[name];
    assert(value, '缺少受保护配置 ' + name);
    return readJson(Buffer.from(value, 'utf8'));
}

async function main([command, ...args]) {
    switch (command) {
        case 'check': {
            assert(args.length === 0, '用法：node scripts.mjs check');
            const sources = await readSources(production);
            buildAdaptersBundle(sources, nowSeconds());
            const entries = [await readEntry(template, { demo: true }), ...sources.entries];
            for (const entry of entries) {
                const count = await replayEntry(entry);
                console.log(entry.adapter.id + ' 回放通过，夹具 ' + count);
            }
            console.log('待发布全量目录检查通过，适配器 ' + sources.entries.length);
            return;
        }
        case 'demo': {
            assert(args.length === 1, '用法：node scripts.mjs demo <新输出目录>');
            const settings = await readReleaseSettings(demoSettings);
            const entry = await readEntry(template, { demo: true });
            const candidate = buildAdaptersBundle({ settings, entries: [entry] }, nowSeconds());
            const keys = generateKeyPairSync('rsa', { modulusLength: 2_048 });
            await mkdir(args[0]);
            await writeAdaptersBundle(join(args[0], 'bundle'), candidate, keys.privateKey, keys.publicKey);
            const spki = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
            await writeFile(join(args[0], 'public-key.spki.b64'), spki + '\n', { flag: 'wx' });
            console.log('已生成合成脚本验签样例');
            return;
        }
        case 'sign': {
            assert(args.length === 3, '用法：node scripts.mjs sign <新产物目录> <revision> <源提交 Unix 秒>');
            const revision = positiveArgument(args[1]);
            const issuedAt = positiveArgument(args[2]);
            const sources = await readSources(production);
            assert(sources.settings.revision === revision, '预期修订号与源码修订号不一致');
            assert(process.env.DAWN_ADAPTERS_SIGNING_KEY, '缺少受保护的脚本签发密钥');
            const candidate = buildAdaptersBundle(sources, issuedAt);
            await writeAdaptersBundle(args[0], candidate, createPrivateKey(process.env.DAWN_ADAPTERS_SIGNING_KEY), publicKey());
            console.log('已签发脚本清单，revision=' + revision);
            return;
        }
        case 'verify': {
            assert(args.length === 2, '用法：node scripts.mjs verify <产物目录> <SPKI Base64 公钥文件>');
            const key = readPublicKey((await plainFile(args[1], 8_192)).toString('utf8').trim());
            const bundle = await readAdaptersBundle(args[0], key);
            console.log('脚本清单验签通过，revision=' + bundle.payload.revision + '，对象 ' + bundle.objects.size);
            return;
        }
        case 'publish': {
            assert(args.length === 3 && args[2] === '--apply', '用法：node scripts.mjs publish <产物目录> <新工作目录> --apply');
            const key = publicKey();
            const bundle = await readAdaptersBundle(args[0], key);
            const config = mirrorConfig(requiredJson('DAWN_STATIC_MIRRORS'));
            const auth = mirrorAuth(requiredJson('DAWN_STATIC_MIRROR_AUTH'), config.mirrors);
            await mkdir(args[1]);
            const mirrors = [];
            for (const mirror of config.mirrors) {
                mirrors.push(await openGitMirror(mirror, auth[mirror.id], join(args[1], mirror.id)));
            }
            await promoteAdapters(bundle, mirrors, key, { log: (id, status) => console.log(id + ' ' + status) });
            return;
        }
        default:
            throw new Error('可用命令：check、demo、sign、verify、publish');
    }
}

const args = process.argv.slice(2);
try {
    await main(args);
} catch (error) {
    if (args[0] === 'sign' || args[0] === 'publish') {
        // 含生产配置的进程只输出固定诊断，避免依赖异常文本公开配置或凭据。
        console.error('脚本发布步骤失败，请核对修订、签名、产物和镜像状态。');
    } else {
        console.error('脚本分发失败：' + error.message);
    }
    process.exitCode = 1;
}
