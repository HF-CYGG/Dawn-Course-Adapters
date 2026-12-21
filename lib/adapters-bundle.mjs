import assert from 'node:assert/strict';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    fields, integer, jsonBytes, manifestLimit, nowSeconds, openEnvelope, readFileBounded,
    readJson, resourceLimit, resourcePath, sealEnvelope, sha256, verifyResourceBytes,
} from './protocol.mjs';
import {
    requireReleaseHosts, sourceLimit, stableId, validateAdapter, validateCaptureKind, validateDescriptor,
    validateDirectory, validateParserObject, validateSchool, validateSource, wireIntegers,
} from './adapters-schema.mjs';

export const adaptersManifestName = 'scripts-v1.json';
const maxLifetime = 30 * 86_400;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function plainFile(path, limit) {
    assert((await lstat(path)).isFile(), '输入必须是普通文件');
    return readFileBounded(path, limit);
}

export async function readReleaseSettings(root) {
    const settings = readJson(await plainFile(join(root, 'release.json'), manifestLimit), wireIntegers);
    fields(settings, ['revision', 'lifetimeSeconds']);
    integer(settings.revision, 1);
    integer(settings.lifetimeSeconds, 1, maxLifetime);
    return settings;
}

export async function readEntry(path, { demo = false } = {}) {
    assert((await lstat(path)).isDirectory(), '适配器目录须为普通目录');
    const metadata = readJson(await plainFile(join(path, 'adapter.json'), resourceLimit));
    fields(metadata, ['school', 'adapter', 'captureKind']);
    const { school, adapter, captureKind } = metadata;
    validateSchool(school);
    validateAdapter(adapter);
    assert(school.id === adapter.schoolId, '学校资料与适配器作用域不匹配');
    validateCaptureKind(adapter, captureKind);
    if (!demo) requireReleaseHosts(adapter);
    const source = decoder.decode(await plainFile(join(path, 'parser.js'), sourceLimit));
    validateSource(source);
    return { school, adapter, captureKind, source, path };
}

export async function readSources(root) {
    assert((await lstat(root)).isDirectory(), '适配器源目录须为普通目录');
    const settings = await readReleaseSettings(root);
    const entries = [];
    const names = async (path) => {
        const children = await readdir(path, { withFileTypes: true });
        const byName = new Map(children.map((entry) => [entry.name, entry]));
        return [...byName.keys()].sort().map((name) => byName.get(name));
    };
    for (const school of await names(root)) {
        if (school.name === 'release.json') continue;
        assert(school.isDirectory(), '适配器根目录仅包含学校子目录和 release.json');
        stableId(school.name);
        const schoolPath = join(root, school.name);
        const adapters = await names(schoolPath);
        assert(adapters.length > 0, '空学校目录应随最后一个适配器撤回');
        for (const adapter of adapters) {
            assert(adapter.isDirectory(), '学校目录仅包含适配器子目录');
            stableId(adapter.name);
            const entry = await readEntry(join(schoolPath, adapter.name));
            assert(entry.school.id === school.name && entry.adapter.id === adapter.name, '文件夹名称须等于元数据 ID');
            entries.push(entry);
        }
    }
    return { settings, entries };
}

function addObject(objects, value) {
    const bytes = jsonBytes(value);
    integer(bytes.length, 1, resourceLimit);
    const hash = sha256(bytes);
    const path = resourcePath(hash);
    objects.set(path, bytes);
    return { path, size: bytes.length, sha256: hash };
}

/** 仅把已校验的源码当文本打包，签发时不编译或执行 parser。 */
export function buildAdaptersBundle({ settings, entries }, issuedAt) {
    const { revision, lifetimeSeconds } = settings;
    const schools = new Map();
    const adapters = [];
    const parserObjects = [];
    const objects = new Map();
    for (const { school, adapter, captureKind, source } of entries) {
        if (schools.has(school.id)) assert.deepEqual(school, schools.get(school.id), '同一学校的元数据须一致');
        else schools.set(school.id, school);
        adapters.push(adapter);
        const parser = {
            schemaVersion: 1, adapterId: adapter.id, schoolId: school.id, provider: adapter.provider,
            captureKind, parserApiVersion: 1, runnerContractVersion: 1, source,
        };
        parserObjects.push({ adapterId: adapter.id, captureKind, ...addObject(objects, parser) });
    }
    const directory = { version: 2, revision, schools: [...schools.values()], adapters, parserObjects };
    validateDirectory(directory, revision);
    const payload = {
        schemaVersion: 1, channel: 'school-adapters', revision, issuedAt, expiresAt: issuedAt + lifetimeSeconds,
        resources: { directory: addObject(objects, directory) },
    };
    validatePayload(payload, null);
    return { payload, objects };
}

function validatePayload(payload, now) {
    fields(payload, ['schemaVersion', 'channel', 'revision', 'issuedAt', 'expiresAt', 'resources']);
    assert(payload.schemaVersion === 1 && payload.channel === 'school-adapters', '脚本清单版本或频道无效');
    integer(payload.revision, 1);
    integer(payload.issuedAt, 1);
    integer(payload.expiresAt, payload.issuedAt + 1);
    assert(payload.expiresAt - payload.issuedAt <= maxLifetime, '脚本清单有效期超过 30 天');
    if (now !== null) {
        assert(payload.issuedAt <= now + 300 && payload.expiresAt > now, '脚本清单已过期或尚未生效');
    }
    fields(payload.resources, ['directory']);
    fields(payload.resources.directory, ['path', 'size', 'sha256']);
    validateDescriptor(payload.resources.directory);
}

export function openAdaptersManifest(envelope, publicKey, now = nowSeconds()) {
    const payload = openEnvelope(envelope, publicKey, wireIntegers);
    validatePayload(payload, now);
    return payload;
}

/** 从可信清单沿摘要链读取全量目录和逐适配器的脚本，历史和当前对象走同一核对路径。 */
export async function readAdaptersObjects(payload, read) {
    const objects = new Map();
    async function checked(entry) {
        const bytes = await read(entry.path, entry.size);
        verifyResourceBytes(entry, bytes);
        objects.set(entry.path, bytes);
        return readJson(bytes, wireIntegers);
    }
    const directory = await checked(payload.resources.directory);
    const adapters = validateDirectory(directory, payload.revision);
    for (const entry of directory.parserObjects) {
        validateParserObject(await checked(entry), entry, adapters.get(entry.adapterId));
    }
    return objects;
}

export async function writeAdaptersBundle(output, candidate, privateKey, publicKey, now = nowSeconds()) {
    const envelope = sealEnvelope(candidate.payload, privateKey);
    const payload = openAdaptersManifest(envelope, publicKey, now);
    await readAdaptersObjects(payload, (path) => candidate.objects.get(path));
    await mkdir(output);
    await mkdir(join(output, 'objects'));
    for (const [path, bytes] of candidate.objects) {
        await writeFile(join(output, path), bytes, { flag: 'wx' });
    }
    await writeFile(join(output, adaptersManifestName), envelope, { flag: 'wx' });
}

export async function readAdaptersBundle(root, publicKey, now = nowSeconds()) {
    assert((await lstat(root)).isDirectory() && (await lstat(join(root, 'objects'))).isDirectory(), '产物目录无效');
    const envelope = await plainFile(join(root, adaptersManifestName), manifestLimit);
    const payload = openAdaptersManifest(envelope, publicKey, now);
    const objects = await readAdaptersObjects(payload, (path, size) => plainFile(join(root, path), size));
    return { envelope, payload, objects };
}
