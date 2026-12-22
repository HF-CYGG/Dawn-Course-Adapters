# 教务解析器模板

使用 [DEMO-SCHOOL 完整目录](../../upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/) 和[示例索引](../../upstream/assets/poxiao/examples/index/root_index.yaml)了解文件布局。开发新校时将目录复制到 [正式学校源](../../upstream/assets/poxiao/resources/README.md) `upstream/assets/poxiao/resources/<resource_folder>/`，将真实学校条目加入仓库根 `index/root_index.yaml`。文件命名、解析代码和回放命令见[根 README](../../README.md#学校登记与文件命名)。

## 登记字段

[示例 adapters.yaml](../../upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/adapters.yaml) 中的 `category` 支持 `BACHELOR_AND_ASSOCIATE`（本专科）、`POSTGRADUATE`（研究生）和 `GENERAL_TOOL`（上游通用工具）。`GENERAL_TOOL` 不进入 Dawn 执行目录。可选 `campus` 填适用校区，`time_schemes_file` 引用校内相对路径的 JSON 或 YAML 作息文件。

[示例 dawn.json](../../upstream/assets/poxiao/examples/resources/DEMO-SCHOOL/dawn.json) 的可选 `aliases` 填学校别名。`adapters` 中的键须与 `adapters.yaml` 的 `adapter_id` 精确匹配。每项执行编配需要以下字段。

| 字段 | 填写内容 |
| --- | --- |
| `captureKind` | 强智网格用 `qiangzhi_grid_json`。`zhengfang_v9` 当前绑定 APK 内置的泰山适配器。 |
| `studentType` | 适用学生身份，如本科生。 |
| `status` | `trial` 或 `verified`，按实际审核状态填写。 |
| `capturePathPrefixes` | 与 `import_url` 同一 HTTPS origin 下的具体课表路径前缀。 |
| `evidenceUrl` | 可公开访问的 HTTPS 入口或采集证据。 |
| `entryCheckedOn` 和 `parserCheckedOn` | 实际核实日期，格式 `YYYY-MM-DD`。 |

可选 `parserScope`、`supportNote`、`supports` 用于登记解析范围、支持说明和支持事项。

## 合成夹具

为每个适配器在 `fixtures/<adapter_id>/` 下提供成对的 `*.input.json` 和 `*.expected.json`。按真实投影的字段顺序、分隔符、周次、节次和同格多课等场景构造合成数据。示例的 `DEMO-SCHOOL`、`DEMO-WEB`、`parser.js` 和 `.invalid` 入口保留原样供模板回放。贡献时使用公开证据和合成投影，真实私有课表、账号和令牌不上仓。

脚本入口与合成输入输出见[解析脚本示例](../../README.md#解析脚本示例)。离线命令和维护流程见[本地回放](../../README.md#本地回放)与[脚本发布运维](../../docs/脚本发布运维.md#审阅和联调)。
