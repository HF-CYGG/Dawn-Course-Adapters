# 教务解析器模板

把 `index/root_index.yaml` 的学校条目加入仓库根索引，将 `resources/DEMO-SCHOOL/` 复制为对应的学校目录。保留 YAML 的现有字段并替换合成学校、适配器和入口。执行脚本放在学校目录第一层，使用 UTF-8 编码，不带 BOM，大小至多 256 KiB。

普通上游脚本保留 `adapters.yaml` 声明和原件即可。申请进入 Dawn 执行目录时，在同校 `dawn.json` 的 `adapters` 对象中使用与 YAML 完全相同的 `adapter_id`，填写下列审核资料。

| 字段 | 内容 |
| --- | --- |
| `captureKind` | 强智网格使用 `qiangzhi_grid_json`。APK 内置泰山正方路径使用 `zhengfang_v9`。 |
| `studentType`、`status` | 适用学生身份，以及 `trial` 或 `verified`。 |
| `capturePathPrefixes` | 与 `import_url` 同一 HTTPS origin 的具体课表路径前缀。 |
| `evidenceUrl` | 可公开访问的学校入口或采集依据。 |
| `entryCheckedOn`、`parserCheckedOn` | 入口与解析器各自的实际核实日期，格式为 `YYYY-MM-DD`。 |

为每个申请授权的适配器提供 `fixtures/<adapter_id>/*.input.json` 及同名 `*.expected.json`。输入使用合成投影，期望使用课程数组。模板只调用 `scheduleHtmlParser(input)` 并返回课程数组或其 JSON 字符串。贡献者提交源文件和证据，索引修订及摘要由维护者签发流程生成。

在 Node.js 22+ 和 PyYAML 6.0.2 环境中，运行 `node scripts.mjs demo <新目录>` 可生成自带临时公钥的演示产物。演示学校和 `.invalid` 入口仅用于联调。
