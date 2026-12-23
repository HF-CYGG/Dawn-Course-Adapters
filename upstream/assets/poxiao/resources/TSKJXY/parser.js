/**
 * 正方 kbList 投影解析，依据 Dawn Course 的 zhengfang.js 与 common_parser_utils.js
 * 对应分支（提交 76da49d7e42f9d0ee0052b4dbdb193c5e066e069，GPL-3.0）。
 * 宿主提供已规范化的六字段 JSON 投影；这里只处理纯数据，不执行采集。
 */
function scheduleHtmlParser(input) {
    const rows = JSON.parse(input).kbList;
    const courses = [];
    const seen = new Set();
    for (const row of rows) {
        // 与内置解析器的同课去重规则一致，教师和地点不同的课保留。
        let teacher = row.xm.replace(/\s+/g, ' ').trim();
        teacher = teacher.replace(/^(教师|任课教师|上课地点|教室|地点)\s*[:：]\s*/, '');
        teacher = teacher.replace(/泰山科技学院/g, '');
        teacher = teacher.replace(/^(本部|校本部|[一-龥]{2,6}校区)\s+/, '');
        const stop = /(教学班组成|教学班|选课备注|考核方式|课程学时组成|课程学时|总学时|学时|学分|课程性质|课程属性|课程类别|课程类型|课序号|课程号|课程代码|开课单位|上课对象|授课对象|授课形式|人数|班级组成|班级)\s*[:：]?/.exec(teacher);
        if (stop && stop.index > 0) teacher = teacher.substring(0, stop.index);
        teacher = teacher.replace(/[，,;；/]+$/g, '').replace(/\s+/g, ' ').trim();
        const course = {
            name: row.kcmc.trim(),
            day: row.xqj,
            sections: row.jcs.split(',').map(Number),
            weeks: row.zcd.split(',').map(Number),
            teacher,
            position: row.cdmc.replace(/\s+/g, ' ').trim(),
        };
        const key = JSON.stringify([course.name, course.day, course.weeks, course.sections, course.teacher, course.position]);
        if (!seen.has(key)) {
            seen.add(key);
            courses.push(course);
        }
    }
    return JSON.stringify(courses);
}
