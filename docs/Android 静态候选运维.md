# Dawn Course Android 静态候选分发

使用 Node.js 22 和 Git。此流程管理 `static-android-v1.json` 引用的目录、教务指纹、修正规则和可选 APK 下载元数据。教务脚本由适配仓 `main` 独立分发，见[脚本发布运维](脚本发布运维.md#签发)。

## 本地试点与 Android 联调

在仓库根目录执行以下命令。每次生成请选择一个新的输出目录。

~~~powershell
node static.mjs check fixtures/candidate
node --test
New-Item -ItemType Directory -Force out | Out-Null
node static.mjs demo out/interop
node static.mjs verify out/interop/bundle out/interop/public-key.spki.b64
~~~

Android 工位使用 `out/interop/bundle/static-android-v1.json` 和同目录下的 `objects/`，并在测试环境固定同次生成的 `out/interop/public-key.spki.b64`。签名命令只在进程内存中生成临时 RSA 私钥。产物只含清单和三个对象，公钥另存，测试目录由 Git 忽略。夹具学校为虚构资料，规则目标为 `synthetic-demo`，清单不包含 APK。

清单外层仅含 `payload` 和 `signature`。两者使用带填充的标准 Base64。Android 的 `SHA256withRSA` 验证 `payload` 的原 UTF-8 字节，公钥格式为 Base64 DER X.509 SPKI。清单限制 64 KiB，资源按现有 Android codec 限制 512 KiB，资源路径固定为 `objects/<sha256>.json`。清单修订号为正的 JavaScript 安全整数，签发时钟容差 5 分钟，有效期最长 30 天。

## 审核候选数据

在 PR 中提交 `release/` 中以下固定文件。资料须有可审查的公开来源，并由维护者核对其中没有课表样本、师生资料、账号、凭据、安装标识或旧系统内部参数。普通 PR 只运行离线校验和临时密钥测试。

| 文件 | 允许的内容 |
| --- | --- |
| `release.json` | 正整数 `revision` 和 `lifetimeSeconds`。修订号应高于所有镜像曾发布的修订。可选 `apkFloor` 对象，含正的 Int 范围 `versionCode` 和小写 64 位十六进制 `sha256`。 |
| `directory.json` | 既有 v2 全量结构。学校名称和别名可补充。可选的适配器行只用于展示，状态为 `unavailable`。登录、采集、账号绑定及脚本由 APK 固定。 |
| `fingerprints.json` | 既有 v1 结构。只给 `EduFingerprintV1.probes` 已知信号配置评分。`schools` 为空，`defaultParser` 为空或省略，指纹有效期覆盖外层清单。 |
| `rules.json` | v1 只允许 `swap-teacher-location`。加入真实 ID 前，在同一 PR 核对目标为已发布 APK 固定的适配器，并更新 `policy/rule-adapters.mjs`。由 Android 在本地确认 ID 与真实页面范围。 |
| `update.json` | 可省略。沿用 Android `UpdateInfo` 通用包字段。需要正的 `versionCode`、`versionName`、`sha256`、`fileSize`、`downloadUrl` 和 `mirrors`，`forceUpdate` 为 `false`，`minSupportedVersionCode` 省略或为 0。 |

APK 由现有 Android 签名和构建程序产出。发布前将同一通用包放到已获授权的 Release 资产端点，再在 `update.json` 登记匿名 HTTPS 直链及实际字节大小和 SHA-256。同步工具会匿名读取每条已配置下载线路并逐条比对摘要和大小，客户端仍走已有的 APK 安装校验。

随清单发布 `update` 时，其 APK 版本号和摘要就是下限。如同时填写 `apkFloor`，两者必须一致。撤下 APK 安装入口或单独更规则时，省略 `update.json` 并在 `release.json` 保留最近已发布的 `apkFloor`。早期清单只包含 `update` 时，从该 APK 的版本号和摘要提取身份。版本下限过期后仍参与比较。规则版可以沿用已观察到的身份，版本号提升须由包含 `update` 的新清单授权。尚无 APK 发布历史时，规则首发可省略下限。

目录及指纹各自维护 `revision`。修改对象字节时提高对应的修订号。对象字节完全相同可以沿用原修订号。

## 接入专用镜像

每站提供可匿名读取的 `candidate-static` 分支。初始化分支时放一个普通的 `static-origin.txt` 文件，内容精确为 `dawn-course-static github`、`dawn-course-static cnb` 或 `dawn-course-static gitcode`，使用 UTF-8、LF、无 BOM。仅授权发布身份向该分支做快进写入，启用防删除和非快进保护。CNB、GitCode 和 AtomGit 的 Raw 地址使用短分支名，应避免建立同名标签。

| Git HTTPS 地址 | 对应的匿名 Raw 根 |
| --- | --- |
| `https://github.com/OWNER/REPO.git` | `https://raw.githubusercontent.com/OWNER/REPO/refs/heads/candidate-static/`。APK 可放公开 Release 资产。 [仓库内容](https://docs.github.com/en/rest/repos/contents) · [Release 资产](https://docs.github.com/en/rest/releases/assets) |
| `https://cnb.cool/GROUP/REPO` | `https://cnb.cool/GROUP/REPO/-/git/raw/candidate-static/`。保留实际 Git 地址的完整组路径。 [Git 地址](https://docs.cnb.cool/zh/guide/git-access.html) · [原始文件示例](https://docs.cnb.cool/en/repo/settings.html) |
| `https://gitcode.com/OWNER/REPO.git` | `https://api.gitcode.com/api/v5/repos/OWNER/REPO/raw/`。也接受同仓旧根 `https://raw.gitcode.com/OWNER/REPO/raw/candidate-static/`，发布器归一化为 API 根并仅对匿名数据请求附加 `?ref=candidate-static`。 |
| `https://atomgit.com/OWNER/REPO.git` | `https://raw.atomgit.com/OWNER/REPO/raw/candidate-static/`。平台 ID 同为 `gitcode`。 [AtomGit 路径示例](https://atomcode.atomgit.com/docs/en/getting-started.html) |

Git 地址和 Raw 根使用同一 owner 或组路径及仓库名，保留相同拼写。Raw 根使用表中的地址格式和末尾斜杠。引入站点前，在无会话的环境和目标网络实测标记、嵌套对象和清单均可直接获取原始字节。静态数据拒绝重定向。APK 重定向必须落到审核过的精确 HTTPS origin。

GitHub 允许将 `HF-CYGG/Dawn-Course-Adapters` 的独立 `candidate-static` 分支作为目标。启用前须确认该分支满足匿名读取。若签发仓库保持私有，则选用经授权的独立公开镜像仓库。现有 `Dawn-Course` 和 `DawnCourse-server` 入口仍走各自的发布流程。

`DAWN_STATIC_MIRRORS` 是镜像保护环境的 JSON 变量。将示例中的仓库坐标替换为实际已授权、已验活的目标。

~~~json
{
  "mirrors": [
    {
      "id": "github",
      "gitUrl": "https://github.com/example/dawn-static-public.git",
      "publicRoot": "https://raw.githubusercontent.com/example/dawn-static-public/refs/heads/candidate-static/"
    }
  ],
  "apkRedirectOrigins": ["https://release-assets.githubusercontent.com"]
}
~~~

每站的 `id` 为 `github`、`cnb` 或 `gitcode`。Git 对象格式默认 `sha1`，若授权目标使用 `sha256` 则显式配置 `objectFormat`。`DAWN_STATIC_MIRROR_AUTH` 是镜像保护环境的单独 Secret，键为站点 ID，值分别包含 `username` 与 `token`。每个令牌仅授权对应内容仓库。CNB HTTPS Git 使用用户名 `cnb`。Git 凭据只给对应仓库的 Git 请求，匿名验活使用独立请求。

## 手动签发与恢复

确认私有仓库的订阅支持所需保护规则，配置 `candidate-signing` 和 `candidate-mirrors` 的 `main` 分支限制、独立审批及防止自审。将新的候选 RSA 私钥只放入签发环境的 `DAWN_STATIC_SIGNING_KEY`，将对应的 `DAWN_STATIC_VERIFY_PUBLIC_KEY` 分别固定到两个环境和候选 APK。镜像环境只持有对应镜像的写权限。保护环境需经现场验证，再将仓库变量 `DAWN_STATIC_RELEASE_ENABLED` 设为 `true`。私有仓库对必需审核者的支持取决于订阅。 [GitHub 保护环境](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments)

从已审查的 `main` 手动触发工作流，填写所审核的 `revision`。签发任务输出一次有签名的 Artifact，镜像任务从同一运行取该产物并再验签。首次写入前，镜像任务在每站比对 Git 与匿名清单，按旧签名描述核验 Git 对象的大小及摘要，再判断清单、目录、指纹和 APK 身份下限。对象快进同步后逐站匿名核验，APK 线路也全部通过后，才推广同一份签名清单。已有对象保持原字节。

若已推广部分镜像，同一工作流运行只重试失败的镜像任务，复用原 Artifact。在该产物过期或已出现更高修订时，通过已审核的更高修订继续，可重新引用上一批已验收对象。若站点已观察到不同的 APK 身份，先让各站同步到最新确认的 APK 候选，再发布撤授权的规则版。内容寻址与保留旧对象使客户端在清单传播期间仍可下载对应资源。

发布后可再次执行只读探测。设置已审核的 `DAWN_STATIC_MIRRORS` 和 `DAWN_STATIC_VERIFY_PUBLIC_KEY` 后，运行 `node static.mjs probe <已签产物目录>`。此检查读取公开清单、全部对象和可选的 APK 镜像。它以精确内容为通过标准。

## Android 生效配置

镜像逐站验活后，在 Dawn Course Android 候选构建环境配置以下 Gradle 属性或同名环境变量。

- `STATIC_ANDROID_MANIFEST_PUBLIC_KEY` 使用与签发和镜像环境一致的 Base64 DER X.509 SPKI 公钥。
- `STATIC_ANDROID_MIRROR_ROOTS` 使用逗号分隔的已验活 `publicRoot` 列表。

GitCode 的 API 根需要客户端对每个数据请求附加固定 `?ref=candidate-static`；先确认候选 APK 已支持此格式，再将该根加入客户端配置。构建候选 APK 后，在隔离测试环境验证该 APK 能从一站拉取并验签，在该站不可用时能使用另一已验活站点。公钥或镜像根缺失时，客户端继续使用内置资源。已经安装的 APK 需要通过现有签名安装流程换成带配置的候选构建，才会使用这些镜像。
