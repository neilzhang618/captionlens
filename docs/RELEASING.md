# CaptionLens 发行

所有者于 2026-12-04 确认 CaptionLens 已上架，商品 ID 为 `egldffkcdehnfkplieacmiipcmhhbimo`；这不是独立获取的实时状态回执，也未独立核验线上版本。0.2.4 的构建、验证及此前手工交接见 [历史发行记录](releases/0.2.4.md)，不回写为事后自动发布证明。所有者已批准 [公开隐私政策](../PRIVACY.md)；政策公开不等于后续版本自动获得发布授权。

项目 release skill 在 `.claude/skills/captionlens-release/SKILL.md`，随仓库版本管理。
调用示例（只有明确请求的阶段才会执行）：

```text
/captionlens-release 检查上架准备情况，不改版本、不提交
/captionlens-release 准备 0.2.3，完整验证并打包，先不要 commit
/captionlens-release 本地发版 0.2.3，全部变更一个 commit 到 main，不 push、不上传
/captionlens-release 上传已验证的 0.2.3 到现有商店条目，只保存草稿
/captionlens-release 提交 0.2.3 审核，通过后暂存，不自动公开
/captionlens-release 正式发布已审核暂存的 0.2.3
/captionlens-release 准备 0.2.5，完整验证，全部相关变更一个 commit 到 main，push，上传并提交审核，通过后自动公开
```

版本号只是示例，不代表已发行。Codex 也可用 `$captionlens-release` 调用。

## 本地检查及包

只读检查只运行以下命令，不安装依赖、不构建/测试、不升版本、不写说明、不打包或暂存。缺少产物直接报告；`verify` 仅在已有 ZIP 和摘要时使用。

```sh
python3 .claude/skills/captionlens-release/scripts/release_check.py check
python3 .claude/skills/captionlens-release/scripts/release_check.py verify
```

以下仅用于已授权的本地准备；完成后停止，不自动进入 commit/push/upload。版本已准备时不要再次 `bump`。`pnpm package` 会重新构建并覆盖同版本离线 ZIP，执行前检查该文件；已存在时先获得替换授权，否则停止该步骤并报告。

准备前只读检查 `git diff --cached --name-only` 并记录原暂存路径；prepare 不暂存也不取消暂存。计划编辑的版本/说明若与用户已暂存改动重叠，先确认，不使已有 index 悄然过时。

```sh
(
set -eu
python3 .claude/skills/captionlens-release/scripts/release_check.py bump --version 0.2.3
VERSION=$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')
test ! -L release
test ! -e "release/captionlens-$VERSION.zip"
test ! -L "release/captionlens-$VERSION.zip"
pnpm build
pnpm test
pnpm test:e2e
pnpm test:transcribe
pnpm test:proofreading
pnpm test:summary
pnpm test:a11y
PYTHONDONTWRITEBYTECODE=1 python3 .claude/skills/captionlens-release/scripts/test_release_check.py
PYTHONDONTWRITEBYTECODE=1 python3 .claude/skills/captionlens-release/scripts/test_store_api.py
pnpm package
python3 .claude/skills/captionlens-release/scripts/release_check.py pack
python3 .claude/skills/captionlens-release/scripts/release_check.py verify
git diff --check
)
```

命令块须从仓库目录执行；子 shell 遇到失败立即停止，不继续打包。不要放入会抑制 `errexit` 的 shell 条件语句。已有离线包/软链接会在构建前阻止继续；只有明确授权后才另行处理替换，不静默删除或去掉保护。示例升版本仍须先确认版本与已暂存路径。

辅助脚本需要 Python 3.9+，不会自动 commit、push、创建 tag 或访问商店。`bump` 同步源码中的两个版本号，拒绝降级或重复版本；之后必须重新构建。`pack` 只读取一次运行文件字节快照，打包并针对同一快照验证，输出商店 ZIP 和 SHA-256，拒绝覆盖已有同版本商店包；不依赖上次运行的状态。`verify` 独立捕获当前 `dist` 字节快照，必须有匹配的摘要文件，比较同一 ZIP 字节快照与该构建快照，检查必选/可选权限声明及入口引用；并非脱离原构建的历史包归档验证。`--zip` 限于仓库内部。打包异常或中断会尝试清理本次创建的所有输出；清理失败明确报告遗留路径，不宣称成功。输入/输出路径拒绝软链接，但脚本不是防并发恶意文件替换的安全沙箱。

ZIP 与 `dist` 一致不证明构建来自当前源码或某个 commit，helper 明确返回 `build_provenance: not_verified`。源码改变而 manifest 未变时，陈旧 bundle 仍可能通过；需记录实际 build/test 命令及结果、源码 HEAD 与已审阅的未提交路径、版本、最终 ZIP 路径/摘要和验证时间。有未提交产品改动时不能把包仅归属于 HEAD。所有会重新构建的验证/离线打包步骤必须先完成，再制作最终商店 ZIP。源码、锁文件、构建配置或运行产物变化后重跑验证，不以旧摘要冒充新产物 identity。helper 不能替代功能测试、隐私审查、真实站点检查或源码构建来源证明。

- 本地解压安装包：`release/captionlens-<version>.zip`（现有 `pnpm package`；含 `INSTALL.md` 和全部 assets，商店 helper 不验证该离线 ZIP）。
- 商店上传包：`release/captionlens-<version>-chrome-web-store.zip`。
- 摘要文件：商店 ZIP 文件名加 `.sha256`。
- 更新说明：发版时生成 `docs/releases/<version>.md`，记录变化、验证及迁移要求。
- 生成目录均不进入 Git；仅明确授权 commit 后才暂存/提交已审阅的源码、版本和说明。现有暂存区若包含授权外改动，应停下确认，不擅自包含或取消暂存。

## 后续自动发布

整个流程由现有 `captionlens-release` skill 编排：版本同步 → 文案/隐私差异检查 → 完整测试与构建 → 商店 ZIP/摘要 → 明确授权的一个 commit 和 push → API 上传 → 提交审核 → 状态回执。不是每次 push 自动上线，也不绕过 Google 审核；本次完善工具不会自动发一个新版本。

新增 `pnpm release:store`，底层为官方 Chrome Web Store V2 API：

```sh
pnpm release:store plan
pnpm release:store status --service-account SERVICE_ACCOUNT_EMAIL
pnpm release:store release --execute --service-account SERVICE_ACCOUNT_EMAIL \
  --commit FULL_TESTED_COMMIT --sha256 VERIFIED_ZIP_SHA256 --mode auto
```

`plan` 只离线检查已有包，不联网、不读取认证。`status` 只查询；`release` 必须明确指定 `draft`（只上传）、`staged`（通过后暂存）或 `auto`（通过后自动发布），并匹配完整 commit、ZIP 摘要及干净的 `main`。存在审核、上传、政策警告或不递增版本时停止，不自动取消审核或重试写入。生成的非敏感回执在 `release/`，不会覆盖旧回执。

**尚需所有者一次性配置认证**：启用 Google Cloud Chrome Web Store API、创建并在商店后台关联 service account、配置最小范围的 impersonation 权限，在本机私下完成 `gcloud auth login`。之后只需提供 service account 邮箱，不给聊天发 token、JSON 私钥或密码。工具内部获取短期令牌，不输出或保存令牌。当前新增的是代码和流程，不代表云端配置或真实上传已经完成。完整步骤与限制见 [API 自动化配置](../.claude/skills/captionlens-release/references/api-automation.md)。

API 不修改商店描述、截图、隐私声明或地区；如果本次更新涉及这些字段，skill 必须提供具体可粘贴内容，等用户确认保存后才提交。发布前保持独占操作，避免其他客户端/后台同时覆盖草稿；API 不提供可绑定上传内容的草稿 revision token，异步上传也不返回可再次核验的草稿版本。详见配置文档的安全限制。

## 商店材料与持续核查

仓库中的商店描述及审核说明保留为维护草稿，不能假设与后台逐字段一致。所有者已批准隐私政策正文通过 GitHub 托管，历史公开访问验证见发行记录：

- [公开隐私政策](../PRIVACY.md)：数据流、第三方、自动触发、缓存及删除、安全限制；历史草稿保留作审查依据。
- [商店描述](store/listing.draft.md)：名称/文案、GitHub 主页和 Issues 支持、已确认的公开/所有地区意向、截图清单。
- [审核材料](store/reviewer-guide.draft.md)：英文单一用途/测试步骤、权限说明、隐私字段建议和提交前阻塞项。
- [审核导入样例](store/reviewer-sample.srt)：自制三句字幕，不代表真实平台测试通过。

上架信息来自所有者；后续每次发布仍须获取当前状态并核对材料，不能据此声称未来版本已经通过审核。

- 开发者账号、身份验证、注册费用由所有者自行完成；确定商店条目及发布主体。
- 准备真实产品截图、所需图标/推广素材、描述、支持联系方式和测试说明。
- 提供所有者确认的隐私政策及稳定公开 URL；不自动公开草稿。
- 审核本地保存的字幕、笔记、缓存、设置和 API key，以及可选服务的上传内容、自动触发条件、保留/删除方式和 UI 告知。
- 必选站点权限仅限 YouTube、Bilibili；其他网页保持 `activeTab`。同时必须说明当前广泛的可选 host 声明及实际授权范围，不能称其为“只有两个站点权限”。
- 当前源码要求远程转写/AI 服务使用 HTTPS，HTTP 仅允许 `localhost`、`127.0.0.0/8` 或 `[::1]` 回环地址；保存规范化和实际请求入口均校验，旧远程 HTTP 配置需改为 HTTPS。指定服务请求不携带浏览器 Cookie，并拒绝 HTTP 重定向。发布前验证最终构建包含这些限制、旧配置错误可恢复；回环 HTTP 仍不加密。0.2.4 起 API key 默认在本机用 AES-GCM 加密记住，不可导出 CryptoKey 保存在扩展 IndexedDB，跨重启恢复；这不是系统钥匙串保障，也不抵御完整 profile/设备被攻陷，字幕等缓存未新增应用层静态加密。不据此认证全部传输、下游服务或商店合规。
- 测试脚本采用 fixtures，并不代表所有真实视频都可用；发布前人工验证真实站点、无字幕、权限拒绝、离线和可选 AI 的失败降级。
- 上传草稿、提交审核、审核通过暂存、正式上线分别记录状态；任一步阻塞都不假称完成。

详细商店流程和官方依据见 skill 的 `references/chrome-web-store.md`。
