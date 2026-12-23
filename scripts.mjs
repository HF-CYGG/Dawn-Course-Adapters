import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    assertMatchesSources, buildAdaptersBundle, checkSignedTransition, nextRevision,
    readAdaptersBundle, readSignedIndex, writeAdaptersBundle,
} from './lib/adapters-bundle.mjs';
import { diskFiles, gitFiles, plainFile } from './lib/adapters-files.mjs';
import { makeReplayPlan, replayEntry, replayPlanLimit } from './lib/adapters-replay.mjs';
import { readSources } from './lib/adapters-source.mjs';
import { jsonBytes, nowSeconds, readJson, readPublicKey } from './lib/protocol.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const template = diskFiles(join(root, 'upstream/assets/poxiao/examples'));
const publicKey = () => readPublicKey(process.env.DAWN_ADAPTERS_VERIFY_PUBLIC_KEY);
const commitFiles = (commit) => gitFiles(root, commit);

function runReplay(plan) {
    for (const entry of plan) {
        const count = replayEntry(entry);
        console.log(entry.id + ' 回放通过，夹具 ' + count);
    }
}

async function main([command, ...args]) {
    switch (command) {
        case 'check': {
            assert(args.length === 0, '用法：node scripts.mjs check');
            const read = diskFiles(root);
            const entries = await readSources(read);
            buildAdaptersBundle(entries, 1, nowSeconds());
            assertMatchesSources(entries, await readSignedIndex(read, publicKey));
            runReplay(await makeReplayPlan(await readSources(template, { demo: true }), template));
            runReplay(await makeReplayPlan(entries, read));
            console.log('本地执行目录检查通过，适配器 ' + entries.length);
            return;
        }
        case 'gate': {
            assert(args.length === 2, '用法：node scripts.mjs gate <基线提交> <合并树提交>');
            const base = commitFiles(args[0]);
            const read = commitFiles(args[1]);
            const entries = await readSources(read);
            await checkSignedTransition(entries, base, read, publicKey);
            console.log('PR 执行目录、签名和修订检查通过，适配器 ' + entries.length);
            return;
        }
        case 'replay-plan': {
            assert(args.length === 2, '用法：node scripts.mjs replay-plan <提交> <新回放输入文件>');
            const read = commitFiles(args[0]);
            const demo = await makeReplayPlan(await readSources(template, { demo: true }), template);
            const entries = await readSources(read);
            buildAdaptersBundle(entries, 1, nowSeconds());
            const bytes = jsonBytes([...demo, ...await makeReplayPlan(entries, read)]);
            assert(bytes.length <= replayPlanLimit, '编码后的回放数据超过 64 MiB');
            await writeFile(args[1], bytes, { flag: 'wx' });
            return;
        }
        case 'replay': {
            assert(args.length === 1, '用法：node scripts.mjs replay <回放输入文件>');
            runReplay(readJson(await plainFile(args[0], replayPlanLimit)));
            return;
        }
        case 'replay-school': {
            assert(args.length === 1, '用法：node scripts.mjs replay-school --template 或 replay-school <resource_folder>');
            const [resourceFolder] = args;
            const demo = resourceFolder === '--template';
            const read = demo ? template : diskFiles(root);
            const entries = await readSources(read, demo ? { demo } : { resourceFolder });
            assert(entries.length > 0, '学校缺少已登记且获得 Dawn 执行授权的解析器，请核对同校 adapters.yaml 与 dawn.json');
            runReplay(await makeReplayPlan(entries, read));
            return;
        }
        case 'demo': {
            assert(args.length === 1, '用法：node scripts.mjs demo <新输出目录>');
            const now = nowSeconds();
            const candidate = buildAdaptersBundle(await readSources(template, { demo: true }), nextRevision(null, now), now);
            const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
            await mkdir(args[0]);
            await writeAdaptersBundle(join(args[0], 'bundle'), candidate, keys.privateKey, keys.publicKey, { demo: true });
            const spki = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
            await writeFile(join(args[0], 'public-key.spki.b64'), spki + '\n', { flag: 'wx' });
            console.log('已生成与 main 布局一致的合成脚本验签样例');
            return;
        }
        case 'sign': {
            assert(args.length === 3, '用法：node scripts.mjs sign <新产物目录> <基线提交> <已审核合并树提交>');
            const key = publicKey();
            const previous = await readSignedIndex(commitFiles(args[1]), () => key, null);
            const entries = await readSources(commitFiles(args[2]));
            const now = nowSeconds();
            const candidate = buildAdaptersBundle(entries, nextRevision(previous, now), now);
            const pem = process.env.DAWN_ADAPTERS_SIGNING_KEY;
            assert(pem, '缺少受保护的脚本签发密钥');
            await writeAdaptersBundle(args[0], candidate, createPrivateKey(pem), key);
            console.log('已生成两份签名索引，脚本兼容副本 ' + candidate.compatibilityCopies.size +
                '，revision=' + candidate.payload.revision);
            return;
        }
        case 'verify': {
            assert(args.length === 2, '用法：node scripts.mjs verify <产物目录> <SPKI Base64 公钥文件>');
            const key = readPublicKey((await plainFile(args[1], 8192)).toString('utf8').trim());
            const bundle = await readAdaptersBundle(args[0], key);
            console.log('脚本清单验签通过，revision=' + bundle.payload.revision + '，对象 ' + bundle.objects.size);
            return;
        }
        default:
            throw new Error('可用命令：check、gate、replay-plan、replay、replay-school、demo、sign、verify');
    }
}

const args = process.argv.slice(2);
try {
    await main(args);
} catch (error) {
    // 含生产配置的进程只输出固定诊断，避免依赖异常文本公开配置或凭据。
    console.error(args[0] === 'sign'
        ? '签发失败，请核对审核坐标、输入目录、基线索引与受保护的签名配置。'
        : '脚本分发检查失败：' + error.message);
    process.exitCode = 1;
}
