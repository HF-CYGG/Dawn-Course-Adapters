# Dawn Course 教务适配

本仓通过 PR 收录校级课表解析脚本。仓库已公开。完成签发、镜像和 App 配置后，App 从[同仓静态发布分支](https://raw.githubusercontent.com/HF-CYGG/Dawn-Course-Adapters/refs/heads/candidate-static/)读取 `scripts-v1.json` 和 `objects/<sha256>.json`，验签后在本地解析已采集的课表投影。

## 上游候选

[`main` 的同步工作流](.github/workflows/sync-upstream.yml)每天北京时间 05:30（UTC 21:30）锁定拾光和轻屿仓库的 `main`，也可手动触发。通过双源校验且内容有变化时，工作流将快照写入 `upstream-candidates` 分支的 `upstream/`。其中的浏览器脚本、目录和变更报告只供维护者审阅。

维护者按下方流程将符合 App 采集契约的候选改写成适配器，提交 PR 并通过回放后，由受保护的 `main` 签发。

## 贡献适配

1. 先建 [Issue](https://github.com/HF-CYGG/Dawn-Course-Adapters/issues/new/choose)，选择「新增学校」或「适配失效」，提供公开官网入口和证据。
2. 使用 **Node.js 22**。从 [templates/school-parser](templates/school-parser) 复制到新的 `adapters/<schoolId>/<adapterId>/`，将示例资料替换为已核实的学校资料，两个目录名须与 ID 一致。
3. 在 `adapter.json` 填写 `{school, adapter, captureKind}`，在 `parser.js` 实现自包含的 `scheduleHtmlParser(input)`。`fixtures/<场景>.input.json` 放合成投影，搭配同名 `.expected.json` 课程数组。夹具、Issue 和 PR 只放公开资料与合成数据。
4. 自测后提交关联 Issue 的 PR。需要发布时，同一 PR 提高 [adapters/release.json](adapters/release.json) 的修订号。

v1 parser 只返回课程数组或该数组的 JSON 字符串。

```powershell
# 在仓库根目录执行，换成要提交的学校和适配器 ID。
New-Item -ItemType Directory -Force adapters/my-school | Out-Null
Copy-Item -Recurse templates/school-parser adapters/my-school/my-web
# 修改 adapter.json、parser.js 和合成夹具后再检查。
node scripts.mjs check
node --test
```

首版新校支持强智 `qiangzhi_grid_json`，输入为 `{data:[{row,col,text}]}`。正方 `zhengfang_v9` 的 `{kbList:[...]}` 仅供 APK 内置泰山适配器复用。App 负责登录、限定采集范围并核对学期。

在仓库根目录生成联调包并验签。

```powershell
New-Item -ItemType Directory -Force out | Out-Null
node scripts.mjs demo out/adapters-demo
node scripts.mjs verify out/adapters-demo/bundle out/adapters-demo/public-key.spki.b64
```

合并后由受保护的 `main` [签发教务脚本](.github/workflows/scripts-publish.yml)，发布默认关闭。见[脚本发布运维](docs/脚本发布运维.md)和 [APK 与静态资料运维](docs/Android%20静态候选运维.md)。
