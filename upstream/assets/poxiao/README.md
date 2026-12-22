# Dawn 自有学校适配

正式学校源放在 [resources/](resources/README.md) 的 `<resource_folder>/` 下。目录名与[根索引](../../../index/root_index.yaml)的 `resource_folder` 精确匹配。

[DEMO-SCHOOL](examples/resources/DEMO-SCHOOL/) 是独立的合成示例，`DEMO-WEB` 使用 `.invalid` 虚构入口。复制目录结构开发新校时，改用真实学校目录、登记、适配器 ID、公开入口和证据，并编写对应的脚本与合成夹具。

| 示例文件 | 用途 |
| --- | --- |
| [root_index.yaml](examples/index/root_index.yaml) | 模板回放的学校索引 |
| [adapters.yaml](examples/resources/DEMO-SCHOOL/adapters.yaml) | 适配器、入口和脚本登记 |
| [dawn.json](examples/resources/DEMO-SCHOOL/dawn.json) | Dawn 采集与审核编配 |
| [parser.js](examples/resources/DEMO-SCHOOL/parser.js) | 强智网格的纯解析入口 |
| [basic.input.json](examples/resources/DEMO-SCHOOL/fixtures/DEMO-WEB/basic.input.json) · [basic.expected.json](examples/resources/DEMO-SCHOOL/fixtures/DEMO-WEB/basic.expected.json) | 合成输入与期望课程数组 |

在仓库根目录使用 Node.js 22+、Python 和 PyYAML 6.0.2 回放。第二条命令里的 `RESOURCE_FOLDER` 换成已登记的实际学校目录名。

```sh
node scripts.mjs replay-school --template
node scripts.mjs replay-school RESOURCE_FOLDER
```

查看[根 README 的解析脚本示例](../../../README.md#解析脚本示例)了解输入与输出，查看[学校模板指南](../../../templates/school-parser/README.md)了解编配字段。
