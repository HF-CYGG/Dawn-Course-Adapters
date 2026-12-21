import assert from 'node:assert/strict';
import { constants, createHash, createPublicKey, sign, verify } from 'node:crypto';
import { open } from 'node:fs/promises';

export const manifestName = 'static-android-v1.json';
export const manifestLimit = 64 * 1024;
export const resourceLimit = 512 * 1024;
const apkLimit = 200 * 1024 * 1024;
const maxApkVersionCode = 2_147_483_647;
const maxLifetime = 30 * 24 * 60 * 60;
export const resourceNames = ['directory', 'fingerprints', 'rules'];
const digestFormat = /^[0-9a-f]{64}$/u;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const staticIntegerFields = new Set(['revision', 'versionCode']);

export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const jsonBytes = (value) => Buffer.from(JSON.stringify(value) + '\n', 'utf8');
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** 同一份文档的重复字段在 JSON 实现间可能产生不同解释。 */
export function readJson(bytes, integerFields = staticIntegerFields) {
    const source = decoder.decode(bytes);
    let value;
    try {
        value = JSON.parse(source, (name, item, context) => {
            // Android 按原数字转换整型，不能让 JS 把小数或指数记法舍入成整型版本。
            if (typeof item === 'number' && integerFields.has(name)) {
                assert(/^-?(?:0|[1-9][0-9]*)$/u.test(context.source));
            }
            return item;
        });
    } catch {
        throw new Error('JSON 格式无效');
    }
    const stack = [];
    const tokens = /"(?:[^"\\]|\\.)*"([\t\n\r ]*:)?|[{}[\]]/gu;
    for (const [token, key] of source.matchAll(tokens)) {
        if (key) {
            const name = JSON.parse(token.slice(0, -key.length));
            const fields = stack.at(-1);
            assert(!fields.has(name), 'JSON 包含重复字段');
            fields.add(name);
        } else if (token === '{' || token === '[') {
            stack.push(token === '{' ? new Set() : null);
            assert(stack.length <= 16, 'JSON 嵌套过深');
        } else if (token === '}' || token === ']') {
            stack.pop();
        }
    }
    return value;
}

/** 读文件时最多取上限加一个字节，防止大小检查后文件增长。 */
export async function readFileBounded(path, limit) {
    const file = await open(path, constants.O_RDONLY);
    try {
        assert((await file.stat()).isFile(), '输入必须是普通文件');
        const bytes = Buffer.allocUnsafe(limit + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
        }
        assert(offset > 0 && offset <= limit, '文件大小越界');
        return bytes.subarray(0, offset);
    } finally {
        await file.close();
    }
}

export function fields(value, required, optional = []) {
    assert(value !== null && typeof value === 'object' && !Array.isArray(value), '需要 JSON 对象');
    assert(required.every((key) => Object.hasOwn(value, key)) &&
        Object.keys(value).every((key) => required.includes(key) || optional.includes(key)), 'JSON 字段不符合协议');
}

export function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
    assert(Number.isSafeInteger(value) && value >= min && value <= max, '整数越界');
}

export function list(value, max) {
    assert(Array.isArray(value) && value.length <= max, '数组大小越界');
    return value;
}

export function publicText(value, max) {
    assert(typeof value === 'string' && value.trim().length > 0 && value.length <= max &&
        !/[\p{Cc}\p{Cs}]/u.test(value), '公开文本无效');
}

/** 初始请求只接收不带用户名、查询和锚点的直接 HTTPS URL。 */
export function httpsUrl(value, { query = false } = {}) {
    publicText(value, 2_048);
    assert(/^https:\/\/[a-z0-9]/iu.test(value) && !/[\s\\#]/u.test(value), '需要 HTTPS 直链');
    const url = URL.parse(value);
    assert(url?.hostname && !url.username && !url.password && (query || !value.includes('?')), 'HTTPS URL 无效');
    return url;
}

export function resourcePath(digest) {
    assert(typeof digest === 'string' && digestFormat.test(digest), 'SHA-256 格式无效');
    return 'objects/' + digest + '.json';
}

/** 从签名描述读取的对象须完整匹配，包含仍用于判断下限的历史对象。 */
export function verifyResourceBytes(entry, bytes) {
    assert(Buffer.isBuffer(bytes) && bytes.length === entry.size && sha256(bytes) === entry.sha256,
        '签名对象缺失或大小、摘要不匹配');
}

function validateApkIdentity(identity) {
    integer(identity.versionCode, 1, maxApkVersionCode);
    assert(typeof identity.sha256 === 'string' && digestFormat.test(identity.sha256), 'APK SHA-256 无效');
}

export function sameApkIdentity(left, right) {
    return left.versionCode === right.versionCode && left.sha256 === right.sha256;
}

/** 安装授权可撤下，已经签发的 APK 身份仍可从显式下限读取。 */
export function effectiveApkFloor(payload) {
    const identity = payload.update ?? payload.apkFloor;
    return identity && { versionCode: identity.versionCode, sha256: identity.sha256 };
}

/** APK 候选首版使用通用包，摘要和文件大小适用于每条下载线路。 */
export function apkDownloads(update) {
    fields(update, ['versionCode', 'versionName', 'forceUpdate', 'fileSize', 'sha256', 'downloadUrl', 'mirrors'],
        ['minSupportedVersionCode', 'title', 'updateContent', 'date', 'type', 'channel']);
    validateApkIdentity(update);
    publicText(update.versionName, 120);
    assert(update.forceUpdate === false && (update.minSupportedVersionCode ?? 0) === 0, '候选不支持强更');
    if (Object.hasOwn(update, 'minSupportedVersionCode')) integer(update.minSupportedVersionCode, 0, 0);
    integer(update.fileSize, 1, apkLimit);
    for (const key of ['title', 'date', 'channel']) {
        if (Object.hasOwn(update, key) && update[key] !== null) publicText(update[key], 240);
    }
    if (Object.hasOwn(update, 'updateContent') && update.updateContent !== null) {
        publicText(update.updateContent.replaceAll('\n', ' ').replaceAll('\r', ''), 8_192);
    }
    if (Object.hasOwn(update, 'type')) {
        assert(['standard', 'bugfix', 'security', 'feature', 'major'].includes(update.type), 'APK 更新类型无效');
    }
    const mirrors = list(update.mirrors, 8);
    assert(mirrors.length > 0, '缺少 APK HTTPS 镜像');
    const urls = new Set([httpsUrl(update.downloadUrl).href]);
    for (const mirror of mirrors) {
        fields(mirror, ['url'], ['label', 'provider', 'priority']);
        for (const key of ['label', 'provider']) if (Object.hasOwn(mirror, key)) publicText(mirror[key], 80);
        if (Object.hasOwn(mirror, 'priority')) integer(mirror.priority, 0, 2_147_483_647);
        urls.add(httpsUrl(mirror.url).href);
    }
    return [...urls];
}

/** 签发输入和验签载荷共用 APK 元数据结构。 */
export function validateApkMetadata(payload) {
    if (Object.hasOwn(payload, 'update')) apkDownloads(payload.update);
    if (Object.hasOwn(payload, 'apkFloor')) {
        fields(payload.apkFloor, ['versionCode', 'sha256']);
        validateApkIdentity(payload.apkFloor);
        assert(!payload.update || sameApkIdentity(payload.apkFloor, payload.update), 'APK 版本下限与安装包身份不一致');
    }
}

function validatePayload(payload, now) {
    fields(payload, ['schemaVersion', 'channel', 'revision', 'issuedAt', 'expiresAt', 'resources'], ['update', 'apkFloor']);
    assert(payload.schemaVersion === 1 && payload.channel === 'candidate', '清单版本或通道不受支持');
    integer(payload.revision, 1);
    integer(payload.issuedAt, 1);
    integer(payload.expiresAt, 1);
    const duration = payload.expiresAt - payload.issuedAt;
    assert(duration > 0 && duration <= maxLifetime, '清单有效期无效');
    if (now !== null) {
        assert(payload.issuedAt <= now + 300 && payload.expiresAt > now, '清单已过期或尚未生效');
    }
    fields(payload.resources, resourceNames);
    for (const entry of Object.values(payload.resources)) {
        fields(entry, ['path', 'size', 'sha256']);
        assert(entry.path === resourcePath(entry.sha256), '资源路径与 SHA-256 不一致');
        integer(entry.size, 1, resourceLimit);
    }
    validateApkMetadata(payload);
}

function base64(encoded) {
    assert(typeof encoded === 'string', 'Base64 类型无效');
    const bytes = Buffer.from(encoded, 'base64');
    assert(bytes.length > 0 && bytes.toString('base64') === encoded, '需要标准 Base64 编码及填充');
    return bytes;
}

export function readPublicKey(encoded) {
    const der = base64(encoded);
    const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
    assert(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2_048 &&
        key.export({ type: 'spki', format: 'der' }).equals(der), '需要至少 2048 位 RSA SPKI 公钥');
    return key;
}

/** 使用 Java SHA256withRSA 对应的签名参数，对 UTF-8 原字节签名。 */
export function seal(payload, privateKey, publicKey, now = nowSeconds()) {
    validatePayload(payload, now);
    const envelope = sealEnvelope(payload, privateKey);
    openManifest(envelope, publicKey, now);
    return envelope;
}

/** 使用两类发布清单共用的原字节信封编码。调用者负责校验业务载荷并用固定公钥复核。 */
export function sealEnvelope(payload, privateKey) {
    const bytes = jsonBytes(payload);
    const signature = sign('sha256', bytes, { key: privateKey, padding: constants.RSA_PKCS1_PADDING });
    return jsonBytes({ payload: bytes.toString('base64'), signature: signature.toString('base64') });
}

/** 旧清单的有效期不影响其发布修订下限，比较历史时明确传 null。 */
export function openManifest(envelope, publicKey, now = nowSeconds()) {
    const payload = openEnvelope(envelope, publicKey);
    validatePayload(payload, now);
    return payload;
}

/** 对原始载荷验签后才解析 JSON，调用者须继续校验各自的清单结构。 */
export function openEnvelope(envelope, publicKey, integerFields) {
    assert(envelope.length <= manifestLimit, '清单尺寸越界');
    const wrapper = readJson(envelope);
    fields(wrapper, ['payload', 'signature']);
    const bytes = base64(wrapper.payload);
    const signature = base64(wrapper.signature);
    assert(verify('sha256', bytes, { key: publicKey, padding: constants.RSA_PKCS1_PADDING }, signature), '清单签名无效');
    return readJson(bytes, integerFields);
}
