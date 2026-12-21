import assert from 'node:assert/strict';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    fields, integer, jsonBytes, manifestLimit, manifestName, nowSeconds,
    openManifest, readFileBounded, readJson, resourceLimit, resourceNames, resourcePath, seal, sha256,
    validateApkMetadata, verifyResourceBytes,
} from './protocol.mjs';
import { validateResource } from './resource-data.mjs';

async function inputFile(directory, name, limit, optional = false) {
    const path = join(directory, name);
    let stat;
    try {
        stat = await lstat(path);
    } catch (error) {
        if (optional && error.code === 'ENOENT') return undefined;
        throw error;
    }
    assert(stat?.isFile(), '候选输入须为普通文件');
    return readJson(await readFileBounded(path, limit));
}

/** 源文件按白名单验证后重新编码，以免发布注入的额外字节和歧义数字。 */
export async function readRelease(directory, now = nowSeconds()) {
    assert((await lstat(directory)).isDirectory(), '候选输入目录须为普通目录');
    const release = await inputFile(directory, 'release.json', manifestLimit);
    fields(release, ['revision', 'lifetimeSeconds'], ['apkFloor']);
    integer(release.revision, 1);
    integer(release.lifetimeSeconds, 1, 30 * 86_400);
    const payload = {
        schemaVersion: 1,
        channel: 'candidate',
        revision: release.revision,
        issuedAt: now,
        expiresAt: now + release.lifetimeSeconds,
        resources: {},
    };
    const objects = new Map();
    for (const name of resourceNames) {
        const value = await inputFile(directory, name + '.json', resourceLimit);
        validateResource[name](value);
        if (name === 'fingerprints') {
            assert(Date.parse(value.expiresAt) >= payload.expiresAt * 1_000, '指纹先于清单过期');
        }
        const bytes = jsonBytes(value);
        integer(bytes.length, 1, resourceLimit);
        const sha = sha256(bytes);
        const path = resourcePath(sha);
        payload.resources[name] = { path, size: bytes.length, sha256: sha };
        objects.set(path, bytes);
    }
    const update = await inputFile(directory, 'update.json', manifestLimit, true);
    if (update !== undefined) payload.update = update;
    if (Object.hasOwn(release, 'apkFloor')) payload.apkFloor = release.apkFloor;
    validateApkMetadata(payload);
    return { payload, objects };
}

export async function writeBundle(output, candidate, privateKey, publicKey) {
    const envelope = seal(candidate.payload, privateKey, publicKey);
    await mkdir(output);
    await mkdir(join(output, 'objects'));
    for (const [path, bytes] of candidate.objects) {
        await writeFile(join(output, path), bytes, { flag: 'wx' });
    }
    await writeFile(join(output, manifestName), envelope, { flag: 'wx' });
}

/** 文件在上传前读入并验证，后续同步只复用这批内存缓冲区。 */
export async function readBundle(directory, publicKey, now = nowSeconds()) {
    const envelope = await readFileBounded(join(directory, manifestName), manifestLimit);
    const payload = openManifest(envelope, publicKey, now);
    const objects = new Map();
    for (const name of resourceNames) {
        const entry = payload.resources[name];
        const bytes = await readFileBounded(join(directory, entry.path), entry.size);
        verifyResourceBytes(entry, bytes);
        const value = readJson(bytes);
        validateResource[name](value);
        if (name === 'fingerprints') {
            assert(Date.parse(value.expiresAt) >= payload.expiresAt * 1_000, '指纹先于清单过期');
        }
        objects.set(entry.path, bytes);
    }
    return { envelope, payload, objects };
}
