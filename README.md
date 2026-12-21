# Dawn Course 教务适配

Dawn Course 从[适配仓 main 的公开根路径](https://raw.githubusercontent.com/HF-CYGG/Dawn-Course-Adapters/refs/heads/main/)读取签名清单和学校 parser，在本地解析已采集的课表投影。

## 贡献一所学校

1. 打开[教务适配 Issue 表单](https://github.com/HF-CYGG/Dawn-Course-Adapters/issues/new?template=school-adapter.yml)，选择「新增学校」或「修复适配」，填写学校全名与公开教务入口。
2. 在待处理 Issue 评论精确的 `/claim`。工作流会把无人认领的开放适配 Issue 指派给评论者。公开贡献者无需仓库写权限，管理员可以在 GitHub 调整负责人。
3. 以 `main` 为基线创建普通分支。外部贡献者从 Fork 提交。参考[学校模板](templates/school-parser)，更新对应学校的索引、适配登记、Dawn 编配与合成夹具。
4. 按[联调步骤](docs/脚本发布运维.md#审阅和联调)回放合成夹具，提交关联 Issue 的 PR，填写实际自测、夹具路径和核实日期。通过检查及审查后合入 `main`。

## 每日双源同步

[同步工作流](.github/workflows/sync-upstream.yml)每天北京时间 05:30（前一日 UTC 21:30）读取拾光与轻屿的 `main`。拾光作为共有登记基准，轻屿补充独有适配。同步 PR 将无冲突的登记与原件写入 `index/root_index.yaml` 和 `resources/<folder>/`，差异与上游撤回记录在 `upstream/report.json`。浏览器原件须经 Dawn 编配、回放及审核才进入执行目录。

同步使用仓库的 `GITHUB_TOKEN`。目前仓库未允许 Actions 建 PR。管理员须另行授权在 **Settings → Actions → General → Workflow permissions** 启用 **Allow GitHub Actions to create and approve pull requests**，保留默认只读。维护者在同步 PR 中批准对应的检查运行。详见[脚本发布运维](docs/脚本发布运维.md)。[GitHub Actions 仓库设置](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository) · [内置令牌触发规则](https://docs.github.com/en/actions/concepts/security/github_token)

## 来源与许可

Dawn 自有源码采用 GPL-3.0，见[根许可证](LICENSE)。感谢拾光和轻屿维护者，复用原件沿用对应的上游许可，原始编号、维护者和来源路径一并保留。两仓共用的根 MIT 版权与许可声明见 [upstream-MIT.txt](LICENSES/upstream-MIT.txt)。

- 拾光课表仓库。[上游仓库](https://github.com/ShiGuangSchedule/shiguang_warehouse) · [原始许可证](https://github.com/ShiGuangSchedule/shiguang_warehouse/blob/main/LICENSE)
- 轻屿课表仓库。[上游仓库](https://github.com/Mutx163/qingyu_warehouse) · [原始许可证](https://github.com/Mutx163/qingyu_warehouse/blob/main/LICENSE)

APK 静态候选流程见 [APK 与静态资料运维](docs/Android%20静态候选运维.md)。
