import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { decodeUtf8, diskFiles } from './adapters-files.mjs';
import {
    sourceLimit, validateDescriptor, validateDirectory, validateSource, wireIntegers,
} from './adapters-schema.mjs';
import {
    fields, integer, jsonBytes, manifestLimit, nowSeconds, openEnvelope,
    readJson, resourceLimit, sealEnvelope, sha256, verifyResourceBytes,
} from './protocol.mjs';

export { plainFile } from './adapters-files.mjs';
export const adaptersManifestName = 'index/school_index.sig.json';
export const adaptersDirectoryName = 'index/school_index.json';
const lifetime = 30 * 86_400;
// 迁移基线的旧 release.json 修订为 1，原发布分支无现存脚本索引。
const legacyRevision = 1;

export function nextRevision(previous, issuedAt) {
    const revision = Math.max(issuedAt, (previous?.payload.revision ?? legacyRevision) + 1);
    integer(revision, 1);
    return revision;
}

/** 从同一组原始 Blob 生成目录和描述。签发阶段只检查 UTF-8 和元数据。 */
export function buildAdaptersBundle(entries, revision, issuedAt) {
    const schools = new Map();
    const adapters = [];
    const parserObjects = [];
    const objects = new Map();
    const compatibilityCopies = new Map();
    for (const { school, adapter, captureKind, scriptPath, sourcePath = scriptPath, bytes } of entries) {
        if (schools.has(school.id)) assert.deepEqual(school, schools.get(school.id), '同一学校的元数据须一致');
        else schools.set(school.id, school);
        validateSource(decodeUtf8(bytes));
        adapters.push(adapter);
        parserObjects.push({ adapterId: adapter.id, captureKind, path: scriptPath, size: bytes.length, sha256: sha256(bytes) });
        objects.set(scriptPath, bytes);
        if (sourcePath !== scriptPath) compatibilityCopies.set(scriptPath, bytes);
    }
    const directory = { version: 2, revision, schools: [...schools.values()], adapters, parserObjects };
    validateDirectory(directory, revision);
    const directoryBytes = jsonBytes(directory);
    objects.set(adaptersDirectoryName, directoryBytes);
    const payload = {
        schemaVersion: 2, channel: 'school-adapters', revision, issuedAt, expiresAt: issuedAt + lifetime,
        resources: { directory: { path: adaptersDirectoryName, size: directoryBytes.length, sha256: sha256(directoryBytes) } },
    };
    validatePayload(payload, null);
    return { payload, directory, objects, compatibilityCopies };
}

function validatePayload(payload, now) {
    fields(payload, ['schemaVersion', 'channel', 'revision', 'issuedAt', 'expiresAt', 'resources']);
    assert(payload.schemaVersion === 2 && payload.channel === 'school-adapters', '脚本清单版本或频道无效');
    integer(payload.revision, 1);
    integer(payload.issuedAt, 1);
    integer(payload.expiresAt, payload.issuedAt + 1);
    assert(payload.expiresAt - payload.issuedAt <= lifetime, '脚本清单有效期超过 30 天');
    if (now !== null) validatePayloadTime(payload, now);
    fields(payload.resources, ['directory']);
    const directory = payload.resources.directory;
    fields(directory, ['path', 'size', 'sha256']);
    assert(directory.path === adaptersDirectoryName, '学校目录路径无效');
    validateDescriptor(directory, resourceLimit);
}

function validatePayloadTime(payload, now, inherited = false) {
    assert(payload.issuedAt <= now + 300 && (inherited || payload.expiresAt > now), '脚本清单已过期或尚未生效');
}

export function openAdaptersManifest(envelope, publicKey, now = nowSeconds()) {
    const payload = openEnvelope(envelope, publicKey, wireIntegers);
    validatePayload(payload, now);
    return payload;
}

/** 沿签名描述核对目录，再核对每个原始解析器文件。 */
export async function readAdaptersObjects(payload, read) {
    const objects = new Map();
    async function checked(entry) {
        const bytes = await read(entry.path, entry.size);
        verifyResourceBytes(entry, bytes);
        objects.set(entry.path, bytes);
        return bytes;
    }
    const directory = readJson(await checked(payload.resources.directory), wireIntegers);
    validateDirectory(directory, payload.revision);
    for (const entry of directory.parserObjects) {
        assert(entry.size <= sourceLimit, '脚本文件大小越界');
        validateSource(decodeUtf8(await checked(entry)));
    }
    return objects;
}

/** 部分存在的索引不能当作无历史基线。 */
export async function readSignedIndex(read, getPublicKey, now = nowSeconds()) {
    const envelope = await read(adaptersManifestName, manifestLimit, true);
    const bytes = await read(adaptersDirectoryName, resourceLimit, true);
    assert((envelope === null) === (bytes === null), '两份签名索引必须同时存在或同时缺席');
    if (envelope === null) return null;
    const payload = openAdaptersManifest(envelope, getPublicKey(), now);
    const objects = await readAdaptersObjects(payload, (path, size) =>
        path === adaptersDirectoryName ? bytes : read(path, size));
    return { envelope, payload, objects };
}

export function assertMatchesSources(entries, signed) {
    if (signed === null) {
        assert(entries.length === 0, '存在已核实适配器，须回填本次 PR 的签名索引');
        return;
    }
    const compiled = buildAdaptersBundle(entries, signed.payload.revision, signed.payload.issuedAt);
    const actual = readJson(signed.objects.get(adaptersDirectoryName), wireIntegers);
    assert.deepEqual(actual, compiled.directory, '签名目录与本次提交中的执行目录不一致');
}

/** 两份索引均原样继承且仍匹配执行源时，合并门禁才允许沿用过期索引。 */
export async function checkSignedTransition(entries, readBase, readCurrent, getPublicKey, now = nowSeconds()) {
    const previous = await readSignedIndex(readBase, getPublicKey, null);
    const current = await readSignedIndex(readCurrent, getPublicKey, null);
    // 已签描述从当前树校验客户端路径；重编目录从作者源独立计算同一路径的摘要。
    assertMatchesSources(entries, current);
    if (!previous && !current) return;
    assert(current, '不可删除生产签名索引，须签发撤回后的目录');
    const inherited = previous !== null && previous.envelope.equals(current.envelope) &&
        previous.objects.get(adaptersDirectoryName).equals(current.objects.get(adaptersDirectoryName));
    if (!inherited) {
        assert(current.payload.revision > (previous?.payload.revision ?? legacyRevision),
            '新签修订必须高于基线，且禁止同修订替换信封');
    }
    validatePayloadTime(current.payload, now, inherited);
}

/** 正式产物含两份索引及破晓脚本的客户端兼容副本。演示复制全部脚本，供 Android 从同一根读取。 */
export async function writeAdaptersBundle(output, candidate, privateKey, publicKey, { demo = false, now = nowSeconds() } = {}) {
    const envelope = sealEnvelope(candidate.payload, privateKey);
    const payload = openAdaptersManifest(envelope, publicKey, now);
    await readAdaptersObjects(payload, (path) => candidate.objects.get(path));
    await mkdir(output);
    const files = new Map([
        [adaptersDirectoryName, candidate.objects.get(adaptersDirectoryName)],
        [adaptersManifestName, envelope],
    ]);
    for (const [path, bytes] of demo ? candidate.objects : candidate.compatibilityCopies) files.set(path, bytes);
    for (const [path, bytes] of files) {
        const destination = join(output, path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes, { flag: 'wx' });
    }
}

export async function readAdaptersBundle(root, publicKey, now = nowSeconds()) {
    const bundle = await readSignedIndex(diskFiles(root), () => publicKey, now);
    assert(bundle, '产物缺少正式布局的签名索引');
    return bundle;
}
