/**
 * 解析合成强智网格投影。示例单元格使用五行文字表示课程名、教师、地点、周次和节次。
 * 适配学校时应按其已核实的网格单元格格式调整匹配逻辑和合成夹具。
 *
 * @param {string} input 由 App 采集并确认学期后的强智 JSON 投影文本。
 * @returns {string} 课程数组的 JSON 字符串。跳过字段不完整或排课值无效的行。
 */
function scheduleHtmlParser(input) {
    const courses = [];
    const { data } = JSON.parse(input);

    /** 保留离散周次和节次，避免把间隔补成连续区间。 */
    function parseNumberList(text, max) {
        if (!/^[1-9][0-9]*(?:\s*,\s*[1-9][0-9]*)*$/.test(text)) return [];
        const values = text.split(',').map(Number);
        if (values.some((value) => value > max)) return [];
        return [...new Set(values)].sort((left, right) => left - right);
    }

    for (const { col, text } of data) {
        const parts = text.split('\n').map((value) => value.trim());
        if (parts.length !== 5 || col < 1 || col > 7) continue;

        const [name, teacher, position, weekList, sectionList] = parts;
        if (name === '' || !weekList.endsWith('周') || !sectionList.endsWith('节')) continue;
        if ([name, teacher, position].some((value) => value.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(value))) continue;

        // 使用 App 的目录 parser 周次和节次上限。
        const weeks = parseNumberList(weekList.slice(0, -1), 53);
        const sections = parseNumberList(sectionList.slice(0, -1), 64);
        if (weeks.length === 0 || sections.length === 0) continue;

        courses.push({ name, teacher, position, day: col, weeks, sections });
    }

    return JSON.stringify(courses);
}
