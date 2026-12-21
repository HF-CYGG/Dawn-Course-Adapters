import assert from 'node:assert/strict';
import { fields, httpsUrl, integer, list, publicText, resourceLimit, resourcePath } from './protocol.mjs';

export const sourceLimit = 256 * 1024;
export const gridKind = 'qiangzhi_grid_json';
export const taishanKind = 'zhengfang_v9';
export const wireIntegers = new Set([
    'schemaVersion', 'version', 'revision', 'issuedAt', 'expiresAt', 'size', 'lifetimeSeconds',
    'parserApiVersion', 'runnerContractVersion',
]);

const taishanId = 'tskjxy-web';
const taishanSchool = 'taishan-university-of-science-and-technology';
const taishanOrigin = 'https://jw.tskjxy.edu.cn';
const adapterRequired = [
    'id', 'schoolId', 'name', 'studentType', 'provider', 'mode', 'status', 'loginUrl',
    'loginOrigins', 'captureOrigins', 'capturePathPrefixes', 'evidenceUrl', 'entryCheckedOn',
];
const adapterOptional = {
    campus: 160, parserScope: 512, supportNote: 512,
};

export function stableId(value) {
    assert(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/u.test(value), '学校或适配器 ID 无效');
}

function schoolText(value, max) {
    publicText(value, max);
    assert(!/[<>@]|(?:https?|mailto):|\d{7,}/iu.test(value), '目录展示文字含链接、标记或长号码');
}

function texts(value, count, size) {
    for (const text of list(value, count)) schoolText(text, size);
}

export function validateSchool(value) {
    fields(value, ['id', 'name', 'aliases']);
    stableId(value.id);
    schoolText(value.name, 160);
    texts(value.aliases, 40, 120);
}

function safePath(path) {
    assert(path.startsWith('/') && !/\/\/|[\\?#\s\p{Cc}]|%(?:0[0-9a-f]|1[0-9a-f]|25|2e|2f|5c|7f)/iu.test(path) &&
        !path.split('/').some((segment) => segment === '.' || segment === '..') &&
        !/%(?![a-f0-9]{2})/iu.test(path), '入口或采集路径含不安全的路径边界');
}

function entryUrl(value) {
    const url = httpsUrl(value, { query: true });
    const authority = /^https:\/\/([a-z0-9.-]+(?::[0-9]+)?)([^?]*)/u.exec(value);
    assert(authority && url.port !== '0' && url.host === authority[1] &&
        url.hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)),
        '入口须使用规范的 HTTPS 主机和端口');
    const rawPath = authority[2] || '/';
    // 按 JVM URI 检查原字符串，保留查询中的方括号。URL 解析后的编码会掩盖部分非法字符。
    assert(!/[<>"{}|^`]/u.test(value) && !/[\[\]]/u.test(rawPath), '入口路径或查询包含未转义的非法字符');
    assert(!/%(?![a-f0-9]{2})/iu.test(value), '入口包含无效转义');
    safePath(rawPath);
    return url;
}

function checkedDate(value) {
    assert(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value), '核实日期须使用 YYYY-MM-DD');
    const date = new Date(value);
    assert(Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value, '核实日期无效');
}

export function validateCaptureKind(adapter, kind) {
    if (kind === gridKind) {
        assert(adapter.provider === 'QIANGZHI' && adapter.id !== taishanId && adapter.schoolId !== taishanSchool,
            '强智网格仅可绑定 QIANGZHI 适配器');
        return;
    }
    assert(kind === taishanKind && adapter.provider === 'ZF' && adapter.id === taishanId &&
        adapter.schoolId === taishanSchool, '正方 v9 仅可绑定 APK 内置泰山适配器');
    // 与 APK 内置目录保持同一来源和捕获范围。设备侧还须继续保留已有入口权限。
    assert(adapter.loginUrl === taishanOrigin + '/', '泰山内置登录入口不可替换');
    assert.deepEqual([...adapter.capturePathPrefixes].sort(), ['/jwglxt/kbcx/', '/kbcx/'], '泰山内置捕获路径不可替换');
}

export function validateAdapter(adapter) {
    fields(adapter, adapterRequired, [...Object.keys(adapterOptional), 'supports', 'parserCheckedOn']);
    stableId(adapter.id);
    stableId(adapter.schoolId);
    schoolText(adapter.name, 160);
    schoolText(adapter.studentType, 160);
    assert(adapter.mode === 'web' && ['trial', 'verified'].includes(adapter.status), '适配器状态或模式无效');
    assert(['QIANGZHI', 'ZF'].includes(adapter.provider), 'v1 尚不支持该采集系统');
    const login = entryUrl(adapter.loginUrl);
    if (adapter.provider === 'QIANGZHI') assert(login.pathname !== '/', '强智登录入口须使用非根路径');
    const loginOrigin = login.origin;
    entryUrl(adapter.evidenceUrl);
    assert.deepEqual(adapter.loginOrigins, [loginOrigin], '登录来源须与入口为同一精确 HTTPS origin');
    assert.deepEqual(adapter.captureOrigins, [loginOrigin], '捕获来源须与登录入口同源');
    const prefixes = list(adapter.capturePathPrefixes, 32);
    assert(prefixes.length > 0 && new Set(prefixes).size === prefixes.length, '缺少捕获路径或存在重复前缀');
    for (const path of prefixes) {
        publicText(path, 512);
        safePath(path);
        assert(path !== '/', '捕获前缀不可为根路径');
    }
    checkedDate(adapter.entryCheckedOn);
    if (adapter.parserCheckedOn != null) checkedDate(adapter.parserCheckedOn);
    for (const [key, limit] of Object.entries(adapterOptional)) {
        if (adapter[key] != null) schoolText(adapter[key], limit);
    }
    if (Object.hasOwn(adapter, 'supports')) texts(adapter.supports, 24, 120);
}

/** 排除已保留的演示主机。真实证据和入口归属仍由 PR 人工核对。 */
export function requireReleaseHosts(adapter) {
    assert(adapter.schoolId !== 'demo-school' && adapter.id !== 'demo-web', '合成适配器 ID 仅供演示');
    for (const value of [adapter.loginUrl, adapter.evidenceUrl]) {
        const host = entryUrl(value).hostname;
        assert(host.includes('.') && !/(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test|localhost|local)$/u.test(host),
            '合成或站内主机仅供演示');
    }
}

/** 签发只校验源码数据边界。JavaScript 入口和行为由无凭据的 PR 回放检查。 */
export function validateSource(source) {
    assert(typeof source === 'string' && source.isWellFormed() && !/[\u0000\uFEFF]/u.test(source) &&
        /[^\p{Z}\t-\r\u001c-\u001f]/u.test(source) &&
        Buffer.byteLength(source, 'utf8') <= sourceLimit, '脚本源码必须为无 BOM 或 NUL 的 UTF-8，至多 256 KiB');
}

/** 描述绑定对象的 UTF-8 原字节大小和 SHA-256。 */
export function validateDescriptor(entry) {
    assert(entry.path === resourcePath(entry.sha256), '对象路径须与小写 SHA-256 一致');
    integer(entry.size, 1, resourceLimit);
}

export function validateDirectory(directory, revision) {
    fields(directory, ['version', 'revision', 'schools', 'adapters', 'parserObjects']);
    assert(directory.version === 2 && directory.revision === revision, '目录版本或修订号不一致');
    const schools = new Set();
    for (const school of list(directory.schools, 500)) {
        validateSchool(school);
        assert(!schools.has(school.id), '学校 ID 重复');
        schools.add(school.id);
    }
    const adapters = new Map();
    for (const adapter of list(directory.adapters, 2_000)) {
        validateAdapter(adapter);
        assert(schools.has(adapter.schoolId) && !adapters.has(adapter.id), '适配器未绑定学校或 ID 重复');
        adapters.set(adapter.id, adapter);
    }
    const mapped = new Set();
    const paths = new Set();
    for (const entry of list(directory.parserObjects, 2_000)) {
        fields(entry, ['adapterId', 'captureKind', 'path', 'size', 'sha256']);
        const adapter = adapters.get(entry.adapterId);
        assert(adapter && !mapped.has(entry.adapterId) && !paths.has(entry.path), '脚本映射须与适配器一一对应');
        validateCaptureKind(adapter, entry.captureKind);
        validateDescriptor(entry);
        mapped.add(entry.adapterId);
        paths.add(entry.path);
    }
    assert(mapped.size === adapters.size, '适配器缺少脚本映射');
    return adapters;
}

export function validateParserObject(parser, entry, adapter) {
    fields(parser, [
        'schemaVersion', 'adapterId', 'schoolId', 'provider', 'captureKind',
        'parserApiVersion', 'runnerContractVersion', 'source',
    ]);
    assert(parser.schemaVersion === 1 && parser.parserApiVersion === 1 && parser.runnerContractVersion === 1,
        '脚本对象协议版本无效');
    assert(parser.adapterId === entry.adapterId && parser.schoolId === adapter.schoolId &&
        parser.provider === adapter.provider && parser.captureKind === entry.captureKind, '脚本对象作用域不匹配');
    validateSource(parser.source);
}
