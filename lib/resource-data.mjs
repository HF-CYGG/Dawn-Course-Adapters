import assert from 'node:assert/strict';
import { apkProbes } from './apk-probes.mjs';
import { fields, integer, list, publicText } from './protocol.mjs';
import { reviewedRuleAdapters } from '../policy/rule-adapters.mjs';

const idPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/u;
const supportedSystems = new Set(Object.values(apkProbes).map(([system]) => system));

function stableId(id) {
    assert(typeof id === 'string' && idPattern.test(id), '适配器或学校 ID 无效');
}

function unique(keys, key) {
    assert(!keys.has(key), '公开数据存在重复 ID');
    keys.add(key);
}

/** 字段单列，拦截常见地址和个人资料混入。文字事实及公开来源由 PR 审核。 */
function schoolText(text, max) {
    publicText(text, max);
    assert(!/[<>@]|(?:https?|mailto):|\d{7,}/iu.test(text), '学校展示文字含链接、标记或长号码');
}

function directory(value) {
    fields(value, ['version', 'revision', 'schools', 'adapters']);
    assert(value.version === 2, '需要学校目录 v2 全量文档');
    integer(value.revision, 1);
    const schoolIds = new Set();
    for (const school of list(value.schools, 500)) {
        fields(school, ['id', 'name'], ['aliases']);
        stableId(school.id);
        unique(schoolIds, school.id);
        schoolText(school.name, 160);
        if (Object.hasOwn(school, 'aliases')) {
            for (const alias of list(school.aliases, 40)) schoolText(alias, 120);
        }
    }
    const adapterIds = new Set();
    for (const adapter of list(value.adapters, 2_000)) {
        fields(adapter, ['id', 'schoolId', 'name', 'studentType', 'provider', 'mode', 'status'], ['campus', 'supportNote']);
        stableId(adapter.id);
        unique(adapterIds, adapter.id);
        assert(schoolIds.has(adapter.schoolId), '目录适配器缺少对应学校');
        assert(['web', 'file'].includes(adapter.mode) && adapter.status === 'unavailable', '远程目录仅支持展示型适配器');
        schoolText(adapter.name, 160);
        schoolText(adapter.studentType, 160);
        schoolText(adapter.provider, 80);
        if (Object.hasOwn(adapter, 'campus')) schoolText(adapter.campus, 160);
        if (Object.hasOwn(adapter, 'supportNote')) schoolText(adapter.supportNote, 512);
    }
}

function fingerprints(value) {
    fields(value, ['kind', 'schemaVersion', 'revision', 'expiresAt', 'systems', 'schools']);
    assert(value.kind === 'dawn-edu-fingerprints' && value.schemaVersion === 1, '需要指纹 v1 文档');
    integer(value.revision, 1, 2_147_483_647);
    publicText(value.expiresAt, 20);
    assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value.expiresAt) &&
        Number.isFinite(Date.parse(value.expiresAt)) &&
        new Date(value.expiresAt).toISOString().replace('.000Z', 'Z') === value.expiresAt, '指纹有效期需为 UTC 时间');
    // 学校身份与解析器继续由 APK 管控。发布端仅提供检测评分。
    list(value.schools, 0);
    const systems = new Set();
    for (const system of list(value.systems, 32)) {
        fields(system, ['systemType', 'displayName', 'isThreeMajor', 'variants'], ['defaultParser']);
        assert(supportedSystems.has(system.systemType), '教务系统未获 APK 支持');
        unique(systems, system.systemType);
        schoolText(system.displayName, 160);
        assert(typeof system.isThreeMajor === 'boolean' && system.defaultParser == null, '指纹系统配置无效');
        const variants = new Set();
        for (const variant of list(system.variants, 32)) {
            fields(variant, ['id', 'isModified', 'signals']);
            schoolText(variant.id, 80);
            unique(variants, variant.id);
            assert(typeof variant.isModified === 'boolean', '指纹变体配置无效');
            const signals = new Set();
            for (const signal of list(variant.signals, 64)) {
                fields(signal, ['id', 'kind', 'value', 'weight', 'strong']);
                const probe = Object.hasOwn(apkProbes, signal.id) && apkProbes[signal.id];
                assert(probe && probe[0] === system.systemType && probe[1] === signal.kind &&
                    probe[2] === signal.value, '指纹标志未获 APK 支持');
                unique(signals, signal.id);
                integer(signal.weight, 0, 100);
                assert(typeof signal.strong === 'boolean', '指纹信号配置无效');
            }
        }
    }
}

function rules(value) {
    fields(value, ['schemaVersion', 'rules']);
    assert(value.schemaVersion === 1, '需要规则 v1 文档');
    const adapterIds = new Set();
    for (const rule of list(value.rules, 2_000)) {
        fields(rule, ['adapterId', 'kind']);
        stableId(rule.adapterId);
        unique(adapterIds, rule.adapterId);
        assert(reviewedRuleAdapters.has(rule.adapterId) && rule.kind === 'swap-teacher-location', '规则未获批准');
    }
}

export const validateResource = { directory, fingerprints, rules };
