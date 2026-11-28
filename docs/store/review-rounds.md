# 商店材料复审记录

日期：2026-11-28。范围仅 `docs/store/**`；源码/README只读。未访问后台，未上传、发布、托管、commit/push、读取密钥或开启其他 agent。仓库存在其他并行修改，不属于本轮写入。

## 第1轮：已完成文档审查

- 修改 `privacy-policy.draft.md`、`listing.draft.md`、`reviewer-guide.draft.md`；`reviewer-sample.srt` 原样保留，审核指南内加入完全一致的可复制内容。
- 修正自动展开仅 watch/BV/av 路径；区分发行扩展与本地视频预览。导入字幕不自动持久化；字幕导出不是笔记/全部数据备份。
- 补充空地址保存会重置对应 key/model，但不撤权、不清缓存、不撤回服务端数据；测试/模型读取授权保留且覆盖全部路径/端口；逐条删除不擦除旧收藏备份。移除仅据官方说明确认 Chrome 本地设置存储清理，不保证 IndexedDB 清理或安全擦除所有副本。
- 同步安全 agent 已落盘的 HTTPS/回环 HTTP 限制、normalize/fetch 检查、预览禁存服务配置、选项内外发字段和自动校对告知。删除已修 HTTP/UI 旧阻塞，保留静态保存、显著披露/同意审核及实际浏览器验证。
- 补充普通站点 URL 可能保留敏感参数、导入标题/字幕外发、Local Transcribe 校对不受总结开关控制、剪贴板/导出及用户点击外部链接。
- 公开/所有地区为用户已确认意向，非发布授权；联系人/发布商 ID 为用户提供，用户表示邮箱已验证，GitHub Issues 支持渠道已确认。本轮未独立核验后台状态，不否定用户确认、不重复询问。

### 源码证据

- `public/manifest.json`、`src/lib/sites.ts`、`src/extension/auto.ts`：权限、最低 Chrome 116、自动打开条件。
- `src/options.tsx`、`src/components/AIOptions.tsx`、`src/lib/ai.ts`、`src/lib/transcribe.ts`、`src/lib/service-security.ts`：保存空地址、权限申请、明文 key 存储、服务传输、安全检查及告知。
- `src/lib/bridge.ts`、`src/lib/bookmarks.ts`、`src/lib/transcribe-db.ts`、`src/lib/summary-db.ts`：storage.local、旧笔记备份保留、无转写淘汰/删除接口、总结非运行记录 LRU 20 条。
- `src/extension/background.ts`、`src/extension/transcriber.ts`、`src/lib/local-proofreading.ts`：权限核验、旧配置任务中止尝试、音频上传/任务/校对/缓存恢复。
- `src/lib/summary.ts`、`src/lib/summary-links.ts`、`src/components/SummaryMarkdown.tsx`、`src/App.tsx`、`scripts/package.py`：总结载荷、URL 保留、外部链接、导入导出入口与 SRT 不进入安装包。

### 检查结果

- `pnpm exec tsc --noEmit --incremental false`：通过（检查时源码；并行修改后仍需最终门禁）。
- 将真实 `src/lib/captions.ts` 在内存转译并执行：3 句/0–9 秒；review 匹配 2 句，bookmark 匹配 1 句；SRT/VTT 导出再解析一致，TXT 仅文本；指南 SRT 与文件一致。无产物写入。
- `git diff --check`：通过；未跑 `pnpm build`，因为会写范围外的 dist；发行构建及真实 Chrome E2E 尚未验证，不因本轮文档审查而宣称通过。
- 官方公告经 Tavily 提取及 Node 直接 HTTPS 正文（HTTP 200）交叉确认，明确 July 1, 2026 发布、August 1, 2026 执行，因此保留日期；早先无正文的 web.open 不能作为证据。
- FAQ/data-handling 官方正文确认本地处理披露与数据安全要求；Chrome storage 官方说明仅用于 storage.local 移除条款。images 中英文对小宣传图必填性存在冲突，已降为建议准备、后台待核实。

### 剩余外部阻塞与后续复审

所有者批准正式政策/用途和公开 URL（联系人及支持渠道已确认，不重复询问）；实际截图、图标验收、平台视频/字幕轨与匹配媒体；可选服务专用测试安排；真实拒绝/撤权/卸载重装/缓存/旧 HTTP 配置恢复测试；静态保存及同意机制审核；最终版本构建/ZIP/SHA-256与后台字段核实。没有合规认证结论。

安全代码仍并行变化：后续复审必须重新核对 `serviceRequestUrl` 目标/路径约束、后台凭据读取限制、旧不安全配置读取缓存行为和 README 删除/卸载措辞；不能仅以版本号 0.2.2 视为同一已验证实现。

## 第2轮：当前落盘版本交叉复审

在第1轮完成通知后复核当前源码及 README；不是对后续未落盘修改的验收。

- `README.md:99` 已与政策删除条款一致：卸载仅确认 Chrome 本地设置存储；IndexedDB 及重装无残留待实测，不保证安全擦除/备份消失。无需再将“卸载必定清全部缓存”作为现存 README 问题。
- `README.md:50`、`README.md:60`、`README.md:99` 与源码相符：关闭服务不删除缓存；转写无自动淘汰，总结上限仅非运行记录 20 条；服务端已接收任务不因本地取消保证停止。
- 当前 `serviceRequestUrl` 限制目标在所配服务 origin/路径前缀内，并拒绝越界/畸形路径；两个 fetch 路径均调用它。后台 `transcribeSettings` 限定 offscreen 请求来源；旧不安全配置仍可返回可用字幕缓存并给出提示。与政策的“旧配置可能拒绝新请求、不保证缓存删除”一致。
- 未发现新增全缓存删除、旧授权自动撤回或 `storage.local.setAccessLevel` 实现；保留删除/撤权实测及静态保存审核阻塞，不把后台消息来源限制误写成加密存储。
- README 还有可由所有者补齐的细节：`README.md:66` 的主机授权描述未枚举“测试连接”，`README.md:99` 的“清空配置”未区分输入框与保存，也未说明同时重置对应 key/model、旧授权保留及旧收藏备份。不是 IndexedDB 卸载承诺冲突；商店三文档已明确这些边界。本轮不改 README。
- 重跑 `pnpm exec tsc --noEmit --incremental false` 及 `git diff --check`：通过。未构建、未运行写范围外产物的 E2E，外部阻塞与第1轮相同。安全代码或 README 再变动后仍需针对最终快照复审。
- 按主 agent 指出的共享上下文回归，恢复“用户提供/已确认意向、未独立核验后台”的资料分层；邮箱验证为用户明确陈述。撤销本轮曾误写的“前稿记录/未获确认材料”，不抹掉已给信息或授权，仍区分意向与具体发布操作授权。

## 第3轮：最终文档一致性复审通过

- 只读本轮材料、README 与当前源码；补充政策/审核指南对 `serviceRequestUrl` 路径约束及无效 `settingsChanged` 回退的描述。除此之外未发现新增文档/源码实质矛盾。
- `src/lib/service-security.ts:10`、`src/lib/ai.ts:43`、`src/lib/transcribe.ts:85`：请求目标校验 origin（含协议/端口）与服务路径前缀，拒绝路径逃逸；两个 fetch 入口调用该检查，并保持不带 Cookie、拒绝重定向。
- `src/extension/background.ts:25`：最新配置规范化失败时，以 empty settings 通知 offscreen；`src/extension/transcriber.ts:315`、`src/extension/summarizer.ts:23` 对运行任务应用配置变更取消逻辑。回退仅是任务通知，不是 storage.local 清空、缓存删除或服务端撤回。
- `README.md:99` 与政策仍一致：不保证 IndexedDB 卸载清理或重装无残留，不保证安全擦除所有副本。旧授权、缓存及服务端副本边界没有新增过强承诺。用户提供资料/邮箱已验证陈述、GitHub Issues 与公开所有地区已确认意向均保留，不重复询问；政策仍未生效，生效日期待定。
- 主 agent 在本轮执行并向文档 reviewer 报告：build、457 项 Vitest、40 项 helper、E2E、a11y 通过；含新增真实扩展浏览器 HTTP 拒绝检查的转写 15 项、总结 11 项测试通过。源码中可见对应 HTTP 拒绝与无效配置事件测试；文档 reviewer 未独立重跑全部门禁。前两轮“未构建/E2E”是当时文档 reviewer 的操作记录，不否定主 agent 的执行结果。
- 试跑临时 pack 不计为正式 release；没有据此宣称最终发行 ZIP、正式 SHA-256、后台上传、审核或发布已完成。主测通过也不替代真实平台字幕可用性、撤权或卸载重装验证。
- 继续阻塞：应用层静态加密/存储访问安全审核，显著披露/同意版本与更新机制，外部服务及校对下游接收方/保留/训练用途确认；以及此前缺失的政策批准/托管 URL、真实素材/视频/服务测试安排、撤权/卸载重装验证、最终发行包与后台字段核实。无合规认证结论。
- 本轮仅做文档格式、样本一致性与草稿状态检查，不重复全套测试；文档一致性审查通过，结束本轮。若此后源码、README 或材料再变更，该结论不自动覆盖新快照。
