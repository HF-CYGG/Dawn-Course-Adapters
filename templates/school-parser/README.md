# 教务解析器模板

将本模板 `index/root_index.yaml` 的学校条目加入仓库根索引，将 `upstream/assets/poxiao/resources/DEMO-SCHOOL/` 复制到仓库同层 `upstream/assets/poxiao/resources/<resource_folder>/`，替换示例学校信息。目录名须与索引的 `resource_folder` 字节一致，建议使用学校缩写。索引沿用上游的 `id`、`name`、`initial`、`resource_folder`。登记格式参考[拾光仓说明](https://github.com/ShiGuangSchedule/shiguang_warehouse#readme)和[轻屿 Quick Start](https://github.com/Mutx163/qingyu_warehouse/blob/main/docs/QUICK_START.md)。

同校目录放脚本、`adapters.yaml`、`dawn.json` 和 `fixtures/<adapter_id>/`。`adapter_id` 全局唯一，必须与 `dawn.json` 的键及夹具目录一致，建议 `SCHOOL_01`。`asset_js_path` 指向校内第一级 UTF-8 无 BOM 的 `.js` 文件，建议 `school_01.js`，大小至多 256 KiB。`DEMO-SCHOOL`、`DEMO-WEB` 和 `parser.js` 是合成示例，供原样回放。根 `resources/` 与 poxiao 对同一学校同时存在适配登记会报冲突。

`dawn.json` 中 `aliases` 填写学校别名，`adapters` 以适配器 ID 为键。每项填写以下字段。

| 字段 | 含义 |
| --- | --- |
| `captureKind` | 采集投影类型，强智网格使用 `qiangzhi_grid_json` |
| `studentType` | 适用学生身份 |
| `status` | `trial` 或 `verified` |
| `capturePathPrefixes` | 与 `import_url` 同一 HTTPS origin 的具体课表路径前缀 |
| `evidenceUrl` | 可公开访问的学校入口或采集依据 |
| `entryCheckedOn`、`parserCheckedOn` | 入口和解析器实际核实日期，格式 `YYYY-MM-DD` |

每个适配器提供成对的 `fixtures/<adapter_id>/*.input.json` 和 `*.expected.json`。真实私有教务数据、令牌和个人信息不上仓。完整流程见[发布运维](../../docs/脚本发布运维.md)。

## 示例范围

示例只实现 Dawn 入口 `scheduleHtmlParser(input)`，返回课程数组的 JSON 字符串，字段为 `name`、`teacher`、`position`、`day`、`weeks`、`sections`。App 采集并投影 JSON 的 `data`，其中每格含 `row`、`col`、`text`。示例按空白拆分每四段课程名、教师、周次、地点，支持同格多课、逗号离散周及连字符区间（如 `1-3,5周`），周次限 1 至 53 并去重排序，`row` 映射两小节、`col` 映射星期。含节次的括号组从周次中剔除。学校若字段顺序、分隔符、周次或节次映射不同，须依据实际格式修改并补充合成夹具。本示例不代表兼容所有强智学校。

解析依据为 [QiangZhiApiEngine.kt 的 parseJson、parseText 和 parseWeekString](https://github.com/HF-CYGG/Dawn-Course/blob/76da49d7e42f9d0ee0052b4dbdb193c5e066e069/feature/import/src/main/java/com/dawncourse/feature/import_module/engine/QiangZhiApiEngine.kt)，移植代码继承 GPL-3.0。示例不包含浏览器采集代码。登录、采集与学期确认由客户端负责。

安装 Node.js 22+、Python 和 PyYAML 6.0.2 后，在适配仓根目录运行以下命令。

```sh
node scripts.mjs replay-school --template
node scripts.mjs replay-school <resource_folder>
```

本地合成回放无需 Android SDK、网络、账号或签发配置。贡献者提交源文件、登记和证据。审核与签发见[发布运维](../../docs/脚本发布运维.md)，无需手工维护客户端副本、版本或摘要。
