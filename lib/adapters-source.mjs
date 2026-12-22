import assert from 'node:assert/strict';
import { decodeUtf8, readYamls } from './adapters-files.mjs';
import {
    gridKind, requireReleaseHosts, sourceCode, sourceLimit, taishanAdapterId, taishanKind, taishanSchoolId,
    validateAdapter, validateCaptureKind, validateParserPath, validateSchool, validateSource,
} from './adapters-schema.mjs';
import { fields, list, publicText, readJson, resourceLimit } from './protocol.mjs';

const rootIndex = 'index/root_index.yaml';
const poxiaoPrefix = 'upstream/assets/poxiao/';
const registration = ['adapter_id', 'adapter_name', 'category', 'asset_js_path', 'import_url', 'maintainer', 'description'];
const categories = ['BACHELOR_AND_ASSOCIATE', 'POSTGRADUATE', 'GENERAL_TOOL'];

function unique(set, value) {
    assert(!set.has(value), '大小写归一化后的学校、资源目录或适配器 ID 重复');
    set.add(value);
}

function candidateAsset(base, asset) {
    assert(typeof asset === 'string' && asset.split('/').length <= 4 &&
        /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,79}\/)*[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.js$/iu.test(asset),
        '登记脚本必须是学校目录内的相对 JS 路径');
    return base + '/' + asset;
}

/** 作息引用沿用学校目录的相对路径约束，读取时只校验普通文件和大小。 */
export function validateRegistration(row) {
    fields(row, registration, ['campus', 'time_schemes_file']);
    sourceCode(row.adapter_id);
    publicText(row.adapter_name, 160);
    assert(categories.includes(row.category), '适配类别无效');
    for (const [key, limit] of [['import_url', 2048], ['maintainer', 240], ['description', 16000]]) {
        assert(typeof row[key] === 'string' && row[key].isWellFormed() && row[key].length <= limit, '登记文字无效');
    }
    if (Object.hasOwn(row, 'campus')) publicText(row.campus, 160);
    if (Object.hasOwn(row, 'time_schemes_file')) {
        assert(typeof row.time_schemes_file === 'string' &&
            /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,79}\/){0,3}[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:json|ya?ml)$/u.test(row.time_schemes_file),
            '作息文件相对路径无效');
    }
}

function reviewedEntry(school, row, review, scriptPath, aliases, demo) {
    assert(row.category !== 'GENERAL_TOOL', '通用工具不可授予 Dawn 解析权限');
    fields(review, ['captureKind', 'studentType', 'status', 'capturePathPrefixes', 'evidenceUrl',
        'entryCheckedOn', 'parserCheckedOn'], ['parserScope', 'supportNote', 'supports']);
    assert([gridKind, taishanKind].includes(review.captureKind), '采集类型无效');
    assert(typeof review.parserCheckedOn === 'string', '执行适配器须提供脚本核实日期');
    validateParserPath(scriptPath);
    const taishan = review.captureKind === taishanKind;
    const taishanSchool = school.id.toLowerCase() === 'tskjxy' && school.name === '泰山科技学院';
    assert(school.id.toLowerCase() !== 'tskjxy' || taishanSchool, '泰山源 ID 必须与内置学校身份匹配');
    assert(taishan === taishanSchool, '泰山仅允许沿用 APK 的正方身份');
    const schoolId = taishan ? taishanSchoolId : school.id.toLowerCase();
    const id = taishan ? taishanAdapterId : row.adapter_id.toLowerCase();
    assert(taishan || (id !== taishanAdapterId && schoolId !== taishanSchoolId), '登记 ID 与内置泰山身份冲突');
    const origin = URL.parse(row.import_url)?.origin;
    const { captureKind, ...metadata } = review;
    const adapter = {
        id, schoolId, name: row.adapter_name, provider: taishan ? 'ZF' : 'QIANGZHI', mode: 'web',
        loginUrl: row.import_url, loginOrigins: [origin], captureOrigins: [origin], ...metadata,
        ...(row.campus === undefined ? {} : { campus: row.campus }),
    };
    const publishedSchool = { id: schoolId, name: school.name, aliases };
    validateSchool(publishedSchool);
    validateAdapter(adapter);
    validateCaptureKind(adapter, captureKind);
    if (!demo) requireReleaseHosts(adapter);
    return { school: publishedSchool, adapter, captureKind, scriptPath };
}

/** 纯数据编译。普通上游登记和脚本经过路径及文件检查，只有旁文件精确匹配的条目进入执行目录。 */
export async function readSources(read, { demo = false, resourceFolder } = {}) {
    const [index] = await readYamls(read, [rootIndex]);
    fields(index, ['schools']);
    const schools = list(index.schools, 1000);
    const seenSchools = new Set();
    const seenFolders = new Set();
    const wireIds = new Set();
    const wireSchools = new Set();
    for (const school of schools) {
        fields(school, ['id', 'name', 'initial', 'resource_folder']);
        sourceCode(school.id);
        sourceCode(school.resource_folder);
        publicText(school.name, 160);
        publicText(school.initial, 8);
        unique(seenSchools, school.id.toLowerCase());
        unique(seenFolders, school.resource_folder.toLowerCase());
        unique(wireSchools, school.id.toLowerCase() === 'tskjxy' && school.name === '泰山科技学院'
            ? taishanSchoolId : school.id.toLowerCase());
    }
    const selected = resourceFolder === undefined ? schools : schools.filter((school) => school.resource_folder === resourceFolder);
    assert(resourceFolder === undefined || selected.length > 0, '共享学校索引未登记此资源目录，请核对 resource_folder');
    const paths = selected.map(({ resource_folder }) => 'resources/' + resource_folder + '/adapters.yaml');
    // 以登记确定同校所有材料的来源。根路径只有 JS 副本时，仍从破晓目录读取作者源。
    const authored = new Set();
    const declarations = await readYamls(async (path, limit) => {
        const legacy = await read(path, limit, true);
        const authorPath = poxiaoPrefix + path;
        const local = await read(authorPath, limit, true);
        assert(legacy === null || local === null,
            '学校重复登记：' + path + ' 与 ' + authorPath + '。请只保留实际维护来源的 adapters.yaml；发布副本目录只放 JS。');
        assert(legacy !== null || local !== null, '缺少学校登记：请在 ' + path + ' 或 ' + authorPath + ' 提供 adapters.yaml');
        if (local !== null) authored.add(path);
        return local ?? legacy;
    }, paths);
    const entries = [];
    let sourceBytes = 0;
    for (const [schoolIndex, school] of selected.entries()) {
        const releaseBase = 'resources/' + school.resource_folder;
        const prefix = authored.has(paths[schoolIndex]) ? poxiaoPrefix : '';
        const base = prefix + releaseBase;
        const declaration = declarations[schoolIndex];
        fields(declaration, ['adapters']);
        const rows = list(declaration.adapters, 250);
        const rawReview = await read(base + '/dawn.json', resourceLimit, true);
        const review = rawReview === null ? { adapters: {} } : readJson(rawReview);
        fields(review, ['adapters'], ['aliases']);
        if (Object.hasOwn(review, 'aliases')) list(review.aliases, 40);
        assert(review.adapters && typeof review.adapters === 'object' && !Array.isArray(review.adapters), 'Dawn 审核条目必须是对象');
        const pending = new Set(Object.keys(review.adapters));
        const registered = new Set();
        const assets = new Map();
        for (const row of rows) {
            validateRegistration(row);
            unique(registered, row.adapter_id.toLowerCase());
            if (Object.hasOwn(row, 'time_schemes_file') && !assets.has(base + '/' + row.time_schemes_file)) {
                const timePath = base + '/' + row.time_schemes_file;
                const bytes = await read(timePath, resourceLimit);
                sourceBytes += bytes.length;
                assets.set(timePath, bytes);
            }
            const scriptPath = candidateAsset(releaseBase, row.asset_js_path);
            const sourcePath = prefix + scriptPath;
            if (!assets.has(sourcePath)) {
                const bytes = await read(sourcePath, resourceLimit);
                sourceBytes += bytes.length;
                assets.set(sourcePath, bytes);
            }
            assert(sourceBytes <= 64 * 1024 * 1024, '资源总大小超过 64 MiB');
            if (!pending.delete(row.adapter_id)) continue;
            const entry = reviewedEntry(school, row, review.adapters[row.adapter_id], scriptPath, review.aliases ?? [], demo);
            unique(wireIds, entry.adapter.id);
            const bytes = assets.get(sourcePath);
            assert(bytes.length <= sourceLimit, '执行脚本超过 256 KiB');
            validateSource(decodeUtf8(bytes));
            entries.push({ ...entry, sourcePath, bytes, fixturesPath: base + '/fixtures/' + row.adapter_id });
        }
        assert(pending.size === 0, 'Dawn 审核条目没有精确匹配的 adapter_id');
    }
    return entries.sort((left, right) => left.adapter.id < right.adapter.id ? -1 : Number(left.adapter.id !== right.adapter.id));
}
