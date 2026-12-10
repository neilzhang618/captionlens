# CaptionLens 审核材料（草稿）

修订日期：2026-12-04；材料对应版本：0.2.4。所有者已提供商品 ID `egldffkcdehnfkplieacmiipcmhhbimo` 并确认已上架；此处未独立核验线上版本或后台字段，以下不是已通过的验收报告。历史构建与手工交接见 `../releases/0.2.4.md`，后续 API 操作须另取实时回执。

## Single purpose（英文可粘贴）

CaptionLens helps users study video content through a synchronized subtitle panel: reading, searching, timestamp navigation, sentence replay, bookmarks, notes and subtitle import/export. Optional user-configured transcription and AI summaries support the same video-study purpose.

## Reviewer instructions（英文草稿；补齐测试材料后才能粘贴）

CaptionLens requires no CaptionLens account. Core subtitle reading and import/export do not require an API key or a paid AI subscription. Use desktop Chrome 116 or later.

1. Open an owner-supplied public YouTube `/watch?v=…` or Bilibili `/video/BV…` or `/video/av…` test video with a readable subtitle track (URLs and expected tracks are still missing). The extension opens an in-page subtitle panel when the supported video page has a video element and site access is granted, not on every page of these domains. Wait for video metadata/subtitles to load. For other routes, try the toolbar icon. If no subtitles are available, use the subtitle-import workflow below; absence of a track is not a promise of automatic free transcription.
2. Search for a word visible in the transcript. Click a subtitle timestamp and confirm the video seeks to that moment. Try playback speed and sentence-loop controls where the site's player allows them.
3. Click the star beside a subtitle, open “笔记”, and enter a non-sensitive note. Reopen the panel for the same video and confirm the bookmark persists. Remove it with “删除笔记” or “取消收藏”. This removes the current bookmark, not all historical storage backups.
4. Use the separately supplied UTF-8 `reviewer-sample.srt` (not included in the installation ZIP), or save the complete text below to that filename. Open “阅读设置” and choose “导入”, or “导入字幕” in the empty state. Select the sample file; confirm three cues from 0 to 9 seconds appear. Search for “review”; the first and second cues match. Searching for “bookmark” matches only the second cue. Clear the search, then open “阅读设置” → “导出” and choose SRT, VTT or TXT. All three cues should be exported; TXT has no timings. Re-import the SRT/VTT to check cue text and timing. The fixture is authored test text, not a transcript of the online test video; use it for parser/search/export, not to claim speech synchronization. Test seek/loop with a matching playable video of at least 9 seconds supplied separately; that video is currently missing. Imported full subtitles are not promised to persist across a page reload.
5. On an ordinary non-YouTube/non-Bilibili video page, click the extension toolbar icon to authorize the active tab and open the subtitle interface. A usable HTML video/subtitle track is required; not every website is supported.
6. Open the extension's “选项” from Chrome's extension management, or “阅读设置” → “转写服务设置”. Use a fresh, unconfigured extension for the core test; do not click model discovery/connection tests or enter service credentials. Existing users must clear each service URL and click “保存设置” / “保存 AI 设置” to reset the saved connection, key and model; editing an unsaved form alone does not stop the saved service. Disabling a service does not erase caches, revoke host grants or withdraw earlier requests/server jobs. Website subtitle/media requests may still occur. A configured transcription service may automatically receive audio when no readable subtitles/cache exist. Manual regeneration may incur charges. Local Transcribe may start/synchronize server-side AI proofreading and forward transcript text according to its own AI settings, including cache synchronization; disabling CaptionLens summaries does not disable that path.
7. Optional summaries require a user-specified compatible AI endpoint, model, permission and, if required by that provider, API key. Clicking “生成总结” sends the title, video URL, current subtitle text/timestamps (including imports) and moment links to that endpoint. Ordinary-site URLs may retain non-time query parameters/fragments. External services may charge. Model discovery/connection tests also contact the entered endpoint and can send its key before settings are saved; AI tests send a short text request, not video captions, and transcription tests send no actual audio. Tests/model discovery do not save form settings but their permission grants persist. Cached summaries may be reused without a new generation request.
8. For a separately authorized test endpoint whose host has not already been granted, decline its optional host permission prompt. Expect an error and no save/test/model request for that new configuration; an older saved service may remain enabled. If access is already granted, Chrome may show no prompt. Core import/export remains available. Test unavailable endpoints separately; provider/network failures should be reported without implying a successful transcription or summary. Only HTTPS remote endpoints and HTTP loopback hosts (`localhost`, `127.0.0.0/8`, `[::1]`) are accepted; LAN/private IP HTTP is rejected. Previously saved remote HTTP settings must be corrected to HTTPS and saved again. HTTP loopback traffic is still unencrypted. Version 0.2.4 encrypts saved API keys locally using AES-GCM and restores them automatically after restart; this is not OS-keychain protection or protection against full-profile/device compromise. Subtitle, note and summary caches have no new application-layer encryption.

No reviewer credentials, guaranteed-live sample video URLs or configured external service are supplied yet. Do not use or submit the developer's personal API key. Before submission, the owner must supply reproducible public video URLs and, if reviewers need the optional path, a separately authorized testing arrangement through an appropriate private channel.

The local authored SRT fixture exists at `docs/store/reviewer-sample.srt`; this does not mean reviewers have received it. The owner must supply it separately or include the following complete UTF-8 text in the submitted reviewer instructions, allowing a reviewer to save it as `reviewer-sample.srt`. It is not in the runtime ZIP, and no matching media, guaranteed-live platform fixture or service testing arrangement has been supplied.

```srt
1
00:00:00,000 --> 00:00:03,000
Welcome to the CaptionLens review sample.

2
00:00:03,000 --> 00:00:06,000
Search for review and bookmark this subtitle.

3
00:00:06,000 --> 00:00:09,000
Export these subtitles to finish the import test.
```

## Permission justifications（英文草稿）

| Permission | Justification |
| --- | --- |
| `activeTab` | After a toolbar click, access the current ordinary video page for its subtitle panel without persistent all-site access. |
| `scripting` | Inject packaged scripts/UI into authorized pages to read accessible video/subtitle metadata and control playback. |
| `storage` | Save local bookmarks, notes, preferences and user-configured service settings, including API keys. |
| `sidePanel` | Display the synchronized subtitle study interface in Chrome's side panel. |
| `offscreen` | Run background media/transcription/summary processing requiring DOM APIs outside the service worker. |
| Required YouTube/Bilibili hosts | Read accessible subtitles/video information on the listed www/bare domains and m.youtube.com; automatic in-page panel opening is limited to the supported watch/BV/av video routes. |
| Optional `http://*/*`, `https://*/*` | Support user-selected transcription/AI hosts. The UI requests a protocol/hostname grant covering all paths and ports, not all sites. Save, model discovery and connection tests can request access; changing/clearing a URL does not revoke old grants. Runtime validation allows only remote HTTPS or HTTP loopback hosts; the broad manifest declaration is not a promise to accept remote HTTP. Minimal-permission review is still pending. |

Remote code draft answer: No remotely hosted executable code is intended. Extension scripts are packaged locally; captions, transcription responses and AI-generated Markdown are treated as data, not executable JavaScript. Recheck the final ZIP and rendering paths before certifying this answer. A remote AI API call is not by itself a remote-code declaration.

## 隐私字段映射（内部建议，不是已填写后台）

应按最终实现及当前后台定义逐项审阅，不可因为“数据只保存在本地”或“服务由用户配置”就全部选择不处理数据。

| 类别 | 当前证据与填写建议 |
| --- | --- |
| 网站内容 / Website content | 字幕、视频标题、媒体和导入内容；需要披露处理及可选外发 |
| 网络记录 / Web history | 功能涉及视频/页面 URL，且总结会发送视频 URL；按后台定义披露相关活动，不宣称记录全站历史 |
| 身份验证信息 / Authentication information | 用户 API key 本地保存并用于指定服务鉴权；网站请求可能携带平台 Cookie；需要披露，不向支持渠道公开 |
| 用户活动 / User activity | 收藏、笔记及播放器交互用于学习功能；需核对当前表单是否将这些操作纳入该项，不能把“无分析 SDK”等同于不处理用户活动 |
| 个人身份信息、私人通信 | 无独立注册/通信读取功能，但用户内容可能含个人信息；公开 Issues 和联系邮件为用户主动支持渠道。按表单定义和实际内容用途最终判定，不推断所有字幕均为公开无敏感信息 |
| 健康、财务/支付、位置 | 未发现专门采集这些数据的功能；不能保证用户导入或上传的任意内容不含此类信息 |

用途：仅视频字幕学习及用户选择的转写/校对/总结；无广告、出售数据或信用评估用途。第三方传输并非零；服务端保留和下游 AI 由相应提供方决定。用途认证及 Limited Use 声明须所有者按最终行为确认，不能以本文代替合规审查。

## 提交前阻塞项与证据

- [ ] 所有者已批准隐私政策并选用 GitHub main 的 `PRIVACY.md` 作为稳定公开 URL；本次 push 后须核对公开页面已包含 0.2.4 修订和用途限制披露，不能只检查本地文件。
- [ ] 已同步安全 agent 的回环 HTTP 限制、请求时二次校验及路径防逃逸、无效配置变更按空连接通知取消旧任务、预览禁存服务配置及选项页字段/自动校对/密钥/授权告知，不再列远程 HTTP 放行或 URL/时间链接告知缺失为未修问题。仍须审核首次本地处理、自动打开字幕栏、启用服务的显著披露与明确同意动作，以及后续实践变更通知；未见持久化同意版本记录，告知文本存在不等于审核已通过。外部服务及校对下游接收方/保留/训练用途未获确认材料。
- [ ] 核对 0.2.4 的 API key 本机加密与后台访问边界：密文存于 storage.local，不可导出的 CryptoKey 存于扩展 IndexedDB；选项页通过受限后台消息读取和保存凭据。普通偏好仍需内容脚本访问，未整体限制 storage.local；不宣称操作系统钥匙串级保护或完整 profile 失窃防护。字幕、笔记、总结缓存未新增应用层静态加密；技术测试不能认证商店合规。
- [ ] 核实宽泛可选主机声明是否满足最小权限要求；保存新服务申请的范围正确，拒绝/撤回后的行为有实际测试证据。
- [ ] 已有 4 张真实扩展演示截图和 128 × 128 PNG 图标，来源为 0.2.3 已校验包，清单见 `listing.draft.md`；不是新设置页或真实平台验证。仍须核对后台宣传图必填项，并补齐可复现的 YouTube/Bilibili 公共测试视频、字幕轨及预期。SRT 已存在但未对外提供，匹配的至少 9 秒公开媒体和可选服务测试安排仍缺失。不要提交私人内容、密钥或未经授权的素材。
- [ ] 人工验证两站字幕、站内导航、普通站点 activeTab、无字幕、字幕导入、权限拒绝、离线/服务错误、自动转写/校对和手动总结；记录视频 URL、日期、Chrome 版本与结果。Fixtures 不替代真实站点验证。
- [ ] 本次完整 0.2.4 门禁与最终 ZIP SHA-256 以 `../releases/0.2.4.md` 和本地回执为准；不要将旧版本测试数量、上轮 review 或临时 pack 当作本次最终门禁，也不要将技术门禁通过当作上传/审核回执。
- [ ] 所有者确认账号两步验证等前置条件；上传后才能获得商品 ID，不能用发布商 ID 代替。未核验后台。
- [ ] 联系人、发布商 ID 为用户提供，用户表示邮箱已验证，GitHub Issues 支持渠道及公开/所有地区均已确认；本次已明确授权 commit、push、更新现有商品、提交审核及审核通过后自动公开。后台仍未独立核验，须记录真实操作结果，不重复询问已给出的授权，也不将授权当作已经执行。

## 删除与撤权验收（内部，尚未实测）

分别验证：保存空转写/AI 地址后，对应已保存 key/model 重置，旧任务尝试中止且新请求被禁用；缓存仍能阅读，旧授权仍存在。Chrome 扩展管理的站点控制入口因版本而异，未提供已验证的逐主机撤权点击路径；先在最终 Chrome 中核实可用控制，真正撤权后再触发新任务，检查错误和网络记录，不要在验证前点击“保存”重新授予权限。仅拒绝新授权不是撤回旧权限的证据。

扩展没有清除全部缓存或撤权按钮。用独立测试安装验证移除、重新安装后 Chrome 本地设置存储及 IndexedDB 中的凭据主密钥、转写缓存和总结缓存状态；停用扩展、清空地址、逐条删除笔记均不等于全部数据清除。旧收藏迁移备份、浏览器备份、独立网页预览数据、导出文件和服务端任务/日志须分别考虑；不要承诺卸载安全擦除所有副本。字幕导出不是笔记或全部数据备份。

## 源码依据

- `public/manifest.json`：必选/可选主机、权限及最低 Chrome 版本。
- `src/options.tsx`、`src/components/AIOptions.tsx`：配置保存、主机授权和现有告知。
- `src/lib/ai.ts`、`src/lib/transcribe.ts`：HTTP/HTTPS、Bearer 鉴权、模型/连接测试。
- `src/lib/service-security.ts`：仅 HTTPS 或指定回环 HTTP；由 normalize 与 fetch 路径校验。
- `src/lib/sites.ts`、`src/extension/auto.ts`：自动展开路径及视频元素条件；`src/App.tsx`：导入、导出、删除笔记、预览与扩展入口区别。
- `src/lib/summary.ts`：标题、视频 URL、字幕时间戳/文本/链接组成总结请求。
- `src/lib/summary-links.ts`、`src/components/SummaryMarkdown.tsx`：普通站点 URL 非时间参数保留、外部链接点击、禁用模型图片及原始 HTML 渲染。
- `src/lib/local-proofreading.ts`、`src/extension/transcriber.ts`：音频上传、服务端任务、自动校对及缓存恢复。
- `src/lib/transcribe-db.ts`、`src/lib/summary-db.ts`：转写无自动淘汰；总结最多 20 条非运行记录。
- `src/lib/bridge.ts`、`src/lib/bookmarks.ts`：本地设置、收藏与笔记。
- `src/lib/connection-storage.ts`、`src/lib/credential-vault.ts`：凭据迁移、加密、恢复与失败边界。
- `src/extension/page.ts`、`src/extension/audio.ts`：平台字幕/媒体请求与部分 Cookie 随请求行为。

## 官方依据

2026-11-28 本轮直接读取官方 FAQ、data-handling、images 和公告正文；隐私表单与发布流程链接为待复核参考，未访问后台。`web.open`/搜索未返回可用正文不能算核验；公告随后由 Tavily 提取及 Node HTTPS 直接读取交叉确认（HTTP 200，官方最终 URL，正文明确包含发布日期与执行日期）。提交时仍重新核对政策、页面变更与后台字段。

- 隐私表单：https://developer.chrome.com/docs/webstore/cws-dashboard-privacy/
- 本地数据、公开政策、安全处理、同意及例外 FAQ：https://developer.chrome.com/docs/webstore/program-policies/user-data-faq/
- 数据处理要求：https://developer.chrome.com/docs/webstore/program-policies/data-handling/
- 官方公告正文明确标注 Published: July 1, 2026，执行段明确为 August 1, 2026；据本轮上述直接正文证据保留这两个日期，不依据 URL 外观推断：https://developer.chrome.com/blog/cws-policy-updates-2026
- 截图及小宣传图（英文称可提供，中文称必需；记录冲突、必填性待复核）：https://developer.chrome.com/docs/webstore/images?hl=en 与 https://developer.chrome.com/docs/webstore/images?hl=zh-cn
- Chrome 本地设置存储移除说明（仅据此确认 storage.local，不推断 IndexedDB 安全擦除）：https://developer.chrome.com/docs/extensions/reference/api/storage
- 主机权限 request/contains/remove 行为参考（未替代真实浏览器测试）：https://developer.chrome.com/docs/extensions/reference/api/permissions
- 上架阶段及延后发布：https://developer.chrome.com/docs/webstore/publish/
