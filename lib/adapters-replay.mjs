import assert from 'node:assert/strict';
import { createContext, Script } from 'node:vm';
import { decodeUtf8 } from './adapters-files.mjs';
import { gridKind } from './adapters-schema.mjs';
import { fields, integer, list, readJson } from './protocol.mjs';

const inputLimit = 250_000;
const resultLimit = 1024 * 1024;
const maxSections = 64;
const maxWeeks = 53;
const maxCourses = 2_000;
const maxFieldChars = 512;
const forbiddenEntries = [
    'scheduleHtmlProvider', 'scheduleTimer', 'parse', 'run', 'extractTermOptions', 'navigateToSchedule', 'detectPageState',
];
const courseIntegerFields = new Set(['day', 'dayOfWeek', 'startSection', 'duration', 'startWeek', 'endWeek', 'weekType', 'section']);
const resultIntegers = {
    // 数组项和对象字段都保留原整数词法，与 App 对数值文本的检查一致。
    has: (key) => courseIntegerFields.has(key) || /^(?:0|[1-9][0-9]*)$/u.test(key),
};
const readResult = new Script('globalThis.__adapterReplayRead()');

function validateFixture(input, kind) {
    const bytes = Buffer.from(input, 'utf8');
    assert(input.length <= inputLimit && (kind === gridKind || bytes.length <= inputLimit), '夹具超过投影尺寸上限');
    const parsed = readJson(bytes, new Set(['row', 'col', 'xqj']));
    if (kind !== gridKind) {
        fields(parsed, ['kbList']);
        assert(list(parsed.kbList, maxCourses).length > 0, '正方合成投影为空');
        for (const row of parsed.kbList) {
            fields(row, ['xqj', 'kcmc', 'xm', 'cdmc', 'zcd', 'jcs']);
            integer(row.xqj, 1, 7);
            for (const key of ['kcmc', 'xm', 'cdmc']) {
                assert(typeof row[key] === 'string' && row[key].length <= maxFieldChars &&
                    !/\p{Cc}/u.test(row[key]), '正方投影文字字段无效');
            }
            assert(trimCourseText(row.kcmc).length > 0, '正方投影课程名称为空');
            strictProjectionList(row.zcd, maxWeeks);
            strictProjectionList(row.jcs, maxSections);
        }
        return;
    }
    fields(parsed, ['data']);
    assert(list(parsed.data, maxCourses).length > 0, '强智合成投影为空');
    for (const row of parsed.data) {
        fields(row, ['row', 'col', 'text']);
        integer(row.row, 1, 32);
        integer(row.col, 1, 7);
        assert(typeof row.text === 'string' && row.text.length <= 4096, '强智网格单元格格式无效');
    }
}

function strictProjectionList(value, max) {
    assert(typeof value === 'string' && value.length > 0 && value.length <= max * 3, '正方投影周次或节次无效');
    let previous = 0;
    for (const item of value.split(',')) {
        const next = Number(item);
        assert(item === String(next), '正方投影须使用规范整数');
        integer(next, previous + 1, max);
        previous = next;
    }
}

function trimCourseText(value) {
    return value.replace(/^[\p{Z}\t-\r\u001c-\u001f]+|[\p{Z}\t-\r\u001c-\u001f]+$/gu, '');
}

function courseText(course, key) {
    const value = Object.hasOwn(course, key) ? course[key] : '';
    assert(typeof value === 'string', '课程文字字段须为字符串');
    const trimmed = trimCourseText(value);
    assert(trimmed.length <= maxFieldChars && !/\p{Cc}/u.test(trimmed), '课程文字超过 512 字符或含控制字符');
    return trimmed;
}

function courseNumbers(value, max, sectionObjects = false) {
    const values = list(value, max);
    assert(values.length > 0, '周次和节次不能为空');
    return values.map((item) => {
        const number = sectionObjects && item && typeof item === 'object' && !Array.isArray(item) ? item.section : item;
        integer(number, 1, max);
        return number;
    });
}

/** 与 App 的周次区间和节次区间拆分一致，按去重后的有序索引计算展开条数。 */
function rangeCount(values, maxStep) {
    const sorted = [...new Set(values)].sort((left, right) => left - right);
    let ranges = 1;
    let step = 0;
    for (let index = 1; index < sorted.length; index += 1) {
        const difference = sorted[index] - sorted[index - 1];
        if (step === 0) step = difference;
        if (difference !== step || step > maxStep) {
            ranges += 1;
            step = 0;
        }
    }
    return ranges;
}

/** 校验 App 接受的两种课程形态及拆分前后的数量上限。 */
export function validateCourses(value) {
    const courses = list(value, maxCourses);
    assert(courses.length > 0, '课程结果不能为空');
    let count = 0;
    for (const course of courses) {
        assert(course && typeof course === 'object' && !Array.isArray(course), '课程必须是对象');
        assert(courseText(course, 'name').length > 0, '课程名称不能为空');
        courseText(course, 'teacher');
        if (Object.hasOwn(course, 'weeks') || Object.hasOwn(course, 'sections')) {
            courseText(course, 'position');
            integer(Object.hasOwn(course, 'day') ? course.day : course.dayOfWeek, 1, 7);
            const weeks = courseNumbers(course.weeks, maxWeeks);
            const sections = courseNumbers(course.sections, maxSections, true);
            count += rangeCount(weeks, 2) * rangeCount(sections, 1);
        } else {
            courseText(course, 'location');
            integer(course.dayOfWeek, 1, 7);
            integer(course.startSection, 1, maxSections);
            integer(course.duration, 1, maxSections - course.startSection + 1);
            integer(course.startWeek, 1, maxWeeks);
            integer(course.endWeek, course.startWeek, maxWeeks);
            if (Object.hasOwn(course, 'weekType')) integer(course.weekType, 0, 2);
            count += 1;
        }
        assert(count <= maxCourses, '课程拆分后超过 2000 条');
    }
}

function replayParser(parser, input) {
    const context = createContext(Object.create(null), {
        codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
    });
    parser.runInContext(context, { timeout: 1_000 });
    // 输入通过参数传递，避免给 parser 多提供一个 App 中不存在的全局输入变量。
    const launch = new Script('(() => {' +
        'let raw; ' +
        'const normalize = (value) => { ' +
        'raw = typeof value === "string" ? value : null; ' +
        'if (Array.isArray(value)) raw = JSON.stringify(value); }; ' +
        'Promise.resolve((0, globalThis.scheduleHtmlParser)(' + JSON.stringify(input) + ')).then(normalize).catch(() => {}); ' +
        'return () => JSON.stringify({ raw, diagnostics: Array.isArray(globalThis.__dc_diag) && ' +
        'globalThis.__dc_diag.slice(0, 512).some((code) => ["no_weeks", "no_sections", "no_day"].includes(code)) }); ' +
        '})()');
    context.__adapterReplayRead = launch.runInContext(context, { timeout: 1_000 });
    const encoded = readResult.runInContext(context, { timeout: 1_000 });
    assert(Buffer.byteLength(encoded, 'utf8') <= resultLimit, '回放结果超限');
    const { raw, diagnostics } = JSON.parse(encoded);
    assert(raw !== undefined && raw !== '' && !diagnostics, '课程回放未产生可导入的结果');
    // v1 使用单一课程数组，回放和宿主从同一份结果读取课程。
    const actual = typeof raw === 'string' ? readJson(Buffer.from(raw, 'utf8'), resultIntegers) : undefined;
    assert(Array.isArray(actual), '脚本结果须为课程数组或其 JSON 字符串');
    validateCourses(actual);
    const protocolBytes = Buffer.byteLength(JSON.stringify({
        raw, ok: true, schemaValid: true, resultCount: actual.length, errorCode: '', errorMessage: '',
        entryUsed: 'scheduleHtmlParser', contractVersion: 1, diagnostics: [],
    }), 'utf8');
    assert(protocolBytes <= resultLimit, '回放结果超限');
    return actual;
}

export const replayPlanLimit = 64 * 1024 * 1024;

/** 先提取有界原字节，交给只读且无网络、无子进程权限的回放进程。 */
export async function makeReplayPlan(entries, read) {
    let total = 0;
    const plan = [];
    for (const entry of entries) {
        const fixtures = await loadFixtures(read, entry);
        total += entry.bytes.length + fixtures.reduce((sum, fixture) =>
            sum + Buffer.byteLength(fixture.input) + Buffer.byteLength(fixture.expected), 0);
        assert(total <= replayPlanLimit, '回放数据总大小超过 64 MiB');
        plan.push({ id: entry.adapter.id, captureKind: entry.captureKind, source: decodeUtf8(entry.bytes), fixtures });
    }
    return plan;
}

async function loadFixtures(read, entry) {
    const root = entry.fixturesPath;
    const files = new Set(await read.children(root));
    const inputFiles = [...files].filter((name) => /^[a-z0-9_-]+\.input\.json$/u.test(name)).sort();
    assert(inputFiles.length > 0 && inputFiles.length <= 16 && files.size === inputFiles.length * 2,
        '夹具须成对提供 *.input.json 和 *.expected.json，每条适配最多 16 对');
    const fixtures = [];
    for (const inputName of inputFiles) {
        const outputName = inputName.replace(/\.input\.json$/u, '.expected.json');
        assert(files.has(outputName), '夹具缺少同名预期文件');
        const input = await read(root + '/' + inputName, entry.captureKind === gridKind ? inputLimit * 3 : inputLimit);
        const expected = await read(root + '/' + outputName, resultLimit);
        fixtures.push({ inputName, input: decodeUtf8(input), expected: decodeUtf8(expected) });
    }
    return fixtures;
}

/** vm 仅隔离语言上下文，CI 调用入口另置于无网络命名空间，回放作业不持有发布凭据。 */
export function replayEntry(entry) {
    // 守卫与 App 在同一脚本作用域检查备用入口。宿主经 globalThis 查找主入口。
    const guard = ['typeof scheduleHtmlParser !== "function"', ...forbiddenEntries.map((name) =>
        'typeof ' + name + ' !== "undefined"'), 'typeof globalThis.scheduleHtmlParser !== "function"'].join(' || ');
    const parser = new Script(entry.source + '\n;if (' + guard + ') throw new Error("不支持的宿主入口");',
        { filename: 'parser.js' });
    for (const { inputName, input, expected: expectedText } of entry.fixtures) {
        validateFixture(input, entry.captureKind);
        const expected = readJson(Buffer.from(expectedText, 'utf8'), resultIntegers);
        validateCourses(expected);
        const actual = replayParser(parser, input);
        assert.deepEqual(actual, expected, '回放不符合预期：' + inputName);
    }
    return entry.fixtures.length;
}
