# Dawn 自有学校适配源

新校源文件放在 `resources/<resource_folder>/`，目录名须与 `index/root_index.yaml` 的 `resource_folder` 字节一致。每校包含第一级 JS、`adapters.yaml`、`dawn.json` 和 `fixtures/<adapter_id>/` 成对合成夹具。命名与回放见[学校模板](../../../templates/school-parser/README.md)。新校不在仓库根 `resources/` 手写 JS。根目录与此处对同一学校同时存在适配登记会报冲突。

经审核签发的脚本以原样客户端副本回填同一 PR 的根 `resources/<resource_folder>/<filename>.js`，贡献者无需手动维护该副本、版本或摘要。
