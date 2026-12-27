# Dawn Course 教务适配

本仓库维护 Dawn Course 的学校课表解析器，并通过 [main 的公开根路径](https://raw.githubusercontent.com/HF-CYGG/Dawn-Course-Adapters/refs/heads/main/) 向客户端分发签名清单和已审核的脚本。

从[破晓学校适配入口](upstream/assets/poxiao/README.md)查看正式学校目录和可回放的合成示例。

## 仓库结构

```text
.
├── index/root_index.yaml                          # 正式学校登记
├── resources/<resource_folder>/                   # 同步后的上游登记、原件及已审核脚本的客户端路径
├── upstream/assets/
│   ├── shiguang/                                  # 拾光上游原件归档
│   ├── qingyu/                                    # 轻屿上游原件归档
│   └── poxiao/
│       ├── resources/                             # Dawn 自有学校正式来源
│       └── examples/
│           ├── index/root_index.yaml              # 仅供模板回放的示例登记
│           └── resources/DEMO-SCHOOL/             # 合成学校的全部文件
├── templates/school-parser/README.md              # 字段指南
└── scripts.mjs                                    # 本地回放入口
```

上游学校资源按 `resources/<resource_folder>/` 存放，通用工具沿用上游的 `resources/GLOBAL_TOOLS/` 和原文件名。当前主树尚无该通用工具目录。Android 随包工具见 [Android 解析器目录](https://github.com/HF-CYGG/Dawn-Course/tree/76da49d7e42f9d0ee0052b4dbdb193c5e066e069/feature/import/src/main/assets/parsers)。

Dawn 自有脚本写在 `upstream/assets/poxiao/resources/<resource_folder>/`。同一学校的 `adapters.yaml` 只能登记在一个来源目录。审核签发后，客户端从 main 根路径下的 `resources/<resource_folder>/<filename>.js` 读取脚本，日常贡献无需手工生成客户端副本或签名索引。

## 学校登记与文件命名

在[根索引](index/root_index.yaml)的 `schools` 中为正式学校添加条目。`id` 是稳定的学校编号，`name` 是学校全名，`initial` 是学校名称首字母，用于排序，`resource_folder` 必须与实际学校目录名一致（含大小写）。`id` 和 `resource_folder` 各自忽略大小写去重，建议新校两者统一使用同一个学校缩写。

下列 [示例索引](upstream/assets/poxiao/examples/index/root_index.yaml)仅用于 `--template` 回放。登记新校时填真实学校信息并改用真实目录与 ID。

```yaml
schools:
  - id: DEMO-SCHOOL
    name: 合成示例学校
    initial: S
    resource_folder: DEMO-SCHOOL
```

学校的 [adapters.yaml](upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/adapters.yaml) 在 `adapters` 下逐条登记入口和脚本。

```yaml
adapters:
  - adapter_id: DEMO-WEB
    adapter_name: 强智网格示例
    category: BACHELOR_AND_ASSOCIATE
    asset_js_path: parser.js
    import_url: https://school.invalid/login
    maintainer: Dawn Course
    description: 仅供本地合成投影回放
```

- `adapter_id` 是适配器编号。仓库全部适配登记中的编号须唯一（忽略大小写），并与 `dawn.json` 中的键及夹具目录名精确匹配。正式编号建议用 `SCHOOL_01`。
- `adapter_name` 为展示名称，`category` 为适配类别，`import_url` 为教务入口，`maintainer` 和 `description` 记录维护者和适用说明。
- `asset_js_path` 指向同校目录内的第一级 `.js` 文件。执行脚本使用 UTF-8 无 BOM，至多 256 KiB。正式文件名建议用 `school_01.js`。
- [dawn.json](upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/dawn.json) 中的 `aliases` 填学校别名，`adapters` 按适配器编号填写采集类型、学生身份、审核状态、课表路径前缀、公开证据和核实日期。具体字段见[学校模板指南](templates/school-parser/README.md)。
- 每个执行适配器在 `fixtures/<adapter_id>/` 提供同名的 `*.input.json` 与 `*.expected.json`，覆盖其实际格式和边界。示例提供完整的[合成输入](upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/fixtures/DEMO-WEB/basic.input.json)和[期望结果](upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/fixtures/DEMO-WEB/basic.expected.json)。

## 解析脚本示例

客户端负责登录、采集和学期确认，然后把采集投影作为字符串传给全局入口 `scheduleHtmlParser(input)`。脚本返回课程数组的 JSON 字符串。这里展示强智网格的一种格式。其他采集形态按客户端实际支持的契约适配。

示例从 `data` 里的每个单元格读取 `row`、`col`、`text`。`col` 是星期一至星期日（1–7），直接成为输出的 `day`。`row` 从 1 开始，以每个大节两小节映射到 `sections`。每格的文本按空白分成课程名、教师、周次和地点，每四项为一门课。`weeks` 展开区间和离散周后去重排序，遇到 1–53 周以外或倒序的区间就跳过该门课。周次字符串里的节次括号会被剔除，实际节次由 `row` 决定。

<details>
<summary>展开完整 parser.js</summary>

```js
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
```

</details>

将以下合成 JSON 序列化为字符串传入脚本，得到下方课程数组。完整脚本可直接复制，也可打开 [parser.js](upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/parser.js)。

```json
{
  "data": [
    { "row": 1, "col": 1, "text": "高等数学 张老师 1-3,5周(1-2节) 教室甲" }
  ]
}
```

```json
[
  {
    "name": "高等数学",
    "teacher": "张老师",
    "position": "教室甲",
    "day": 1,
    "weeks": [1, 2, 3, 5],
    "sections": [1, 2]
  }
]
```

示例移植自 Android 的 `parseJson`、`parseText` 和 `parseWeekString`，沿用 GPL-3.0。[QiangZhiApiEngine.kt 原文](https://github.com/HF-CYGG/Dawn-Course/blob/76da49d7e42f9d0ee0052b4dbdb193c5e066e069/feature/import/src/main/java/com/dawncourse/feature/import_module/engine/QiangZhiApiEngine.kt)

## 本地回放

准备 Node.js 22+、Python 和 PyYAML 6.0.2。克隆后在仓库根目录运行模板回放。

```sh
git clone https://github.com/HF-CYGG/Dawn-Course-Adapters.git
cd Dawn-Course-Adapters
node scripts.mjs replay-school --template
```

模板回放成功时输出 `demo-web 回放通过，夹具 1`。`DEMO-SCHOOL/DEMO-WEB` 使用 `.invalid` 虚构入口和合成数据，原样留在 `poxiao/examples/`。

新增学校时，将[示例学校目录](upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/)复制到 `upstream/assets/poxiao/resources/<resource_folder>/`，换成真实学校登记、适配器 ID、公开入口和证据，并按实际投影编写脚本和合成夹具。添加根索引条目后，用实际目录名替换命令里的 `RESOURCE_FOLDER`。

```sh
node scripts.mjs replay-school RESOURCE_FOLDER
```

成功时会逐个显示该校适配器的回放结果和夹具数。本地回放无需 Android SDK、账号、网络或签发配置。

## 贡献流程

1. 从[教务适配 Issue 表单](https://github.com/HF-CYGG/Dawn-Course-Adapters/issues/new?template=school-adapter.yml)提交学校全名、公开教务入口和需求。
2. 在待认领的开放 Issue 评论 `/claim`。工作流会指派评论者，外部贡献者也可认领。
3. 外部贡献者从 Fork 开发，仓库成员可从 `main` 创建普通分支。登记并实现一所学校，回放合成夹具。
4. 提交面向 `main` 的单校 PR，关联 Issue，注明夹具路径、自测结果和核实日期。通过检查与审核后合入 `main`。

## 上游同步与许可

同步计划每天北京时间 05:30 读取拾光和轻屿的 `main`，以拾光为共有登记基准，由轻屿补充独有适配。生成的变更经同步 PR 审查后进入 `main`。上游浏览器原件需补足 Dawn 编配和回放证据并通过审核，才进入客户端执行目录。同步 PR 的权限和签发细节见[脚本发布运维](docs/脚本发布运维.md)。

- Dawn 自有源码及强智示例采用 [GPL-3.0](LICENSE)。
- 感谢拾光与轻屿维护者。两仓复用原件沿用 MIT，保留原编号、维护者及来源路径。本仓保留共同的 [MIT 版权及许可声明](LICENSES/upstream-MIT.txt)及适用的上游局部许可证。
- 拾光 [shiguang_warehouse](https://github.com/ShiGuangSchedule/shiguang_warehouse) · [MIT 许可证](https://github.com/ShiGuangSchedule/shiguang_warehouse/blob/main/LICENSE)
- 轻屿 [qingyu_warehouse](https://github.com/Mutx163/qingyu_warehouse) · [MIT 许可证](https://github.com/Mutx163/qingyu_warehouse/blob/main/LICENSE)

APK 静态候选流程见 [APK 与静态资料运维](docs/Android%20静态候选运维.md)。

## 国内教务镜像

[国内镜像工作流](.github/workflows/adapters-mirror.yml)在受保护的 `main` 推送、每天北京时间 05:17 或手动触发时同步当前公开 `main`。CNB 和 GitCode／AtomGit 两站分别配置和报告结果。

在 GitHub 仓库的 Actions Variables 和 Secrets 中，为每个已授权公开镜像目标按下表配置。将名称中的 `<站点>` 替换为 `CNB` 或 `GITCODE`。第二站选择 GitCode 或 AtomGit 中的一个。

| 类型 | 名称 | 值 |
| --- | --- | --- |
| Variable | `DAWN_ADAPTERS_MIRROR_<站点>_REPO` | CNB 填完整组路径和仓库名，如 `group/subgroup/repo`。GitCode、AtomGit 填 `owner/repo`。 |
| Variable | `DAWN_ADAPTERS_MIRROR_GITCODE_HOST` | 第二站默认使用 `gitcode.com`。选择 AtomGit 时填写 `atomgit.com`。 |
| Variable | `DAWN_ADAPTERS_MIRROR_<站点>_USERNAME` | HTTPS Git 用户名。CNB 留空时使用 `cnb`。 |
| Secret | `DAWN_ADAPTERS_MIRROR_<站点>_PAT` | 该站专用的目标仓库写入令牌。 |
| Variable | `DAWN_ADAPTERS_MIRROR_<站点>_ENABLED` | 配置就绪后设为 `true`。省略时报告未配置，设为 `false` 时报告已关闭。 |

目标使用全空仓，或已有 SHA-1 `main` 且镜像路径空闲的仓库。目标若有平台自动生成的 `README.md`、许可证等同名内容，需先由维护者处理冲突。为目标 `main` 禁止删除和非快进写入，避免创建同名标签。同步保留目标的既有提交和其他路径，并用 `dawn-adapters-mirror.json` 识别上次同步的内容。镜像路径发生人工修改时，该站停止同步。

每次运行以匿名 HTTPS 核对签名索引、学校目录、根索引和目录登记的每个脚本与源 Blob 完全一致。首次启用后手动运行，在相应站点作业出现校验通过时确认接入。若 Git 已快进而匿名 Raw 尚未可读，维护者可在 Raw 生效后重跑同一站点的失败作业。
