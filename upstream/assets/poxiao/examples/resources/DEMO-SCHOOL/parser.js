/**
 * 合成强智网格子集，移植自 Dawn Course 的 QiangZhiApiEngine.kt
 * parseJson、parseText、parseWeekString（提交 76da49d7e42f9d0ee0052b4dbdb193c5e066e069，GPL-3.0）。
 * App 投影 data 中的 row、col、text，row 表示大节，col 表示星期。
 * 文本以空白分隔四字段，返回课程数组的 JSON 字符串。
 */
function scheduleHtmlParser(input) {
    const result = [];
    const data = JSON.parse(input).data || [];
    for (const cell of data) {
        // 同一格可以依次放多组课程名、教师、周次、地点。
        const fields = cell.text.trim().split(/\s+/);
        for (let i = 0; i < fields.length; i += 4) {
            const [name, teacher, weekText, position] = fields.slice(i, i + 4);
            if (!name || !teacher || !weekText || !position) continue;
            if ([name, teacher, position].some(value => value.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(value))) continue;
            // 先检查全部周次端点，再展开，防止异常区间造成过量计算。
            const text = weekText.replace(/[（(\[][^）)\]]*节[^）)\]]*[）)\]]/g, '');
            const numbers = /([0-9]+)(?:-([0-9]*))?/g;
            const ranges = [];
            let match;
            let valid = true;
            while ((match = numbers.exec(text)) !== null) {
                const first = Number(match[1]);
                const last = match[2] === undefined ? first : Number(match[2]);
                if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last > 53 || last < first) {
                    valid = false;
                    break;
                }
                ranges.push([first, last]);
            }
            if (!valid) continue;
            const uniqueWeeks = new Set();
            for (const [first, last] of ranges) {
                for (let week = first; week <= last; week++) uniqueWeeks.add(week);
            }
            const weeks = [...uniqueWeeks].sort((left, right) => left - right);
            if (weeks.length) {
                const start = (cell.row - 1) * 2 + 1;
                result.push({ name, teacher, position, day: cell.col, weeks, sections: [start, start + 1] });
            }
        }
    }
    return JSON.stringify(result);
}
