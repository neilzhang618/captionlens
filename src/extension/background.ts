import { inspectPage, readTrack, controlVideo } from "./page";
import { normalizeCues, parseCaptions } from "../lib/captions";
import type { VideoSource, Track, Control, BookmarkOperation, BookmarkRecord } from "../types";
import { isAutoVideoPage } from "../lib/sites";
import { createBookmarkStore } from "../lib/bookmarks";
import { pageAudio, type AudioRequest } from "./audio";
import { emptySettings, listTranscribeModels, normalizeSettings, testTranscribeService, serviceOrigin, settingsKey, transcriptionKey, type TranscribeSettings } from "../lib/transcribe";
import { getTranscription } from "../lib/transcribe-db";
import { aiSettingsKey, aiServiceOrigin, emptyAISettings, listAIModels, normalizeAISettings, requireAISettings, type AISettings } from "../lib/ai";
import type { SummaryInput } from "../lib/summary";
import { connectionKeys, initializeConnectionStorage, readConnection, saveConnection, secretKey, type ConnectionSettings } from "../lib/connection-storage";
void initializeConnectionStorage().catch(() => {});
let creatingOffscreen: Promise<void> | undefined;
async function ensureTranscriber() {
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = (async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    if (!contexts.length) await chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: [chrome.offscreen.Reason.BLOBS],
      justification: "Assemble video audio blobs and keep transcription and AI summary requests running across page reloads.",
    });
  })();
  try { await creatingOffscreen; } finally { creatingOffscreen = undefined; }
}
let settingsRevision = 0;
let aiSettingsRevision = 0;
chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "local" && changes[aiSettingsKey]) || (area === "session" && changes[secretKey(aiSettingsKey)])) {
    const revision = ++aiSettingsRevision;
    void (async () => {
      const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
      if (revision !== aiSettingsRevision || !contexts.length) return;
      let settings: AISettings;
      try { settings = normalizeAISettings(await readConnection(aiSettingsKey) as AISettings); }
      catch { settings = { ...emptyAISettings }; }
      if (revision !== aiSettingsRevision) return;
      await chrome.runtime.sendMessage({ target: "summarizer", type: "settingsChanged", settings });
    })().catch(() => {});
  }
  if (!((area === "local" && changes[settingsKey]) || (area === "session" && changes[secretKey(settingsKey)]))) return;
  const revision = ++settingsRevision;
  void (async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    // Concurrent queries can finish out of order. An obsolete event must not
    // cancel a task that already uses the latest saved settings.
    if (revision !== settingsRevision || !contexts.length) return;
    let settings: TranscribeSettings;
    try { settings = normalizeSettings(await readConnection(settingsKey)); }
    catch { settings = { ...emptySettings }; }
    if (revision !== settingsRevision) return;
    await chrome.runtime.sendMessage({ target: "transcriber", type: "settingsChanged", settings });
  })().catch(() => {});
});
const bookmarks = createBookmarkStore({
  get: async key => (await chrome.storage.local.get(key))[key] as BookmarkRecord | undefined,
  all: () => chrome.storage.local.get(null),
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
});
function bindPanel(tabId: number, windowId: number) {
  return chrome.storage.session.set({ ["captionWindow:" + windowId]: { tabId, at: Date.now() } });
}
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: false })
  .catch(() => {});
chrome.action.onClicked.addListener((tab) => {
  if (tab.id) {
    void openEmbedded(tab.id).catch(() => {
      void chrome.action.setBadgeText({ tabId: tab.id, text: "!" });
      void chrome.action.setTitle({ tabId: tab.id, title: "此页面无法插入字幕栏，请在视频原站重试" });
    });
    void bindPanel(tab.id, tab.windowId);
  }
});
async function openEmbedded(tabId: number) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["embedded.js"],
  });
  await chrome.action.setBadgeText({ tabId, text: "" });
  await chrome.action.setTitle({ tabId, title: "打开 CaptionLens" });
}
type Request =
  | { type: "readConnection"; key: string }
  | { type: "saveConnection"; key: string; settings: ConnectionSettings }
  | { type: "aiSettings" }
  | { type: "listAIModels" | "testAI"; settings: AISettings }
  | { type: "summaryStart" | "summaryPrepare"; input: SummaryInput; regenerate?: boolean }
  | { type: "summaryRead" | "summaryCancel"; key: string }
  | { type: "transcribeSettings" }
  | { type: "openOptions" }
  | { type: "testTranscribe" | "listTranscribeModels"; settings: TranscribeSettings }
  | { type: "transcribe"; source: VideoSource; retry?: boolean; regenerate?: boolean; refresh?: boolean }
  | { type: "audio"; source: VideoSource; request: AudioRequest }
  | { type: "bookmarks"; key: string; operation?: BookmarkOperation; operationId?: string }
  | { type: "autoActivate"; pageUrl: string }
  | { type: "openEmbedded" | "openSidePanel"; tabId?: number }
  | { type: "capture"; tabId?: number }
  | { type: "track"; source: VideoSource; track: Track }
  | { type: "control"; source: VideoSource; command: Control };
async function handle(request: Request, sender: chrome.runtime.MessageSender) {
  const contentTabId = sender.url?.startsWith(chrome.runtime.getURL(""))
    ? undefined : sender.tab?.id;
  if (request.type === "openOptions") return chrome.runtime.openOptionsPage();
  if (request.type === "readConnection" || request.type === "saveConnection") {
    if (sender.url !== chrome.runtime.getURL("options.html")) throw new Error("请在扩展选项页配置服务。");
    if (!connectionKeys.includes(request.key)) throw new Error("不支持的服务配置。");
    if (request.type === "readConnection") return readConnection(request.key, false);
    const settings = request.key === aiSettingsKey ? normalizeAISettings(request.settings as AISettings) : normalizeSettings(request.settings);
    const origin = request.key === aiSettingsKey ? aiServiceOrigin : serviceOrigin;
    if (settings.url && !await chrome.permissions.contains({ origins: [origin(settings.url)] }))
      throw new Error("请先授予所填写服务的访问权限。");
    return saveConnection(request.key, settings);
  }
  if (request.type === "aiSettings") {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) throw new Error("AI 配置仅供后台读取。");
    const settings = normalizeAISettings(await readConnection(aiSettingsKey) as AISettings);
    requireAISettings(settings);
    if (!await chrome.permissions.contains({ origins: [aiServiceOrigin(settings.url)] }))
      throw new Error("AI 服务访问权限已被撤销，请在扩展选项中重新保存设置。");
    return settings;
  }
  if (request.type === "listAIModels" || request.type === "testAI") {
    if (sender.url !== chrome.runtime.getURL("options.html")) throw new Error("请在扩展选项页配置 AI 服务。");
    const settings = normalizeAISettings(request.settings);
    if (!settings.url || !await chrome.permissions.contains({ origins: [aiServiceOrigin(settings.url)] }))
      throw new Error("请先授予所填写 AI 服务的访问权限。");
    if (request.type === "listAIModels") return listAIModels(settings);
    requireAISettings(settings);
    await ensureTranscriber();
    const reply = await chrome.runtime.sendMessage({ target: "summarizer", type: "testAI", settings });
    if (!reply?.ok) throw new Error(reply?.error || "无法连接 AI 后台。");
    return reply.data;
  }
  if (request.type === "summaryStart" || request.type === "summaryPrepare" || request.type === "summaryRead" || request.type === "summaryCancel") {
    if ("key" in request && !/^summary:v1:[a-f0-9]{64}$/.test(request.key)) throw new Error("无效的总结标识。");
    await ensureTranscriber();
    const reply = await chrome.runtime.sendMessage({ ...request, target: "summarizer" });
    if (!reply?.ok) throw new Error(reply?.error || "无法连接 AI 总结后台。");
    return reply.data;
  }
  if (request.type === "transcribeSettings") {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) throw new Error("转写配置仅供后台读取。");
    const settings = normalizeSettings(await readConnection(settingsKey));
    if (settings.url && !await chrome.permissions.contains({ origins: [serviceOrigin(settings.url)] }))
      throw new Error("转写服务访问权限已被撤销，请在扩展设置页重新保存。");
    return settings;
  }
  if (request.type === "testTranscribe" || request.type === "listTranscribeModels") {
    if (sender.url !== chrome.runtime.getURL("options.html")) throw new Error("请在扩展设置页测试服务。");
    const settings = normalizeSettings(request.settings);
    if (!settings.url || !await chrome.permissions.contains({ origins: [serviceOrigin(settings.url)] }))
      throw new Error("请先授予所填写转写服务的访问权限。");
    return request.type === "listTranscribeModels" ? listTranscribeModels(settings) : testTranscribeService(settings);
  }
  if (request.type === "bookmarks")
    return bookmarks(request.key, request.operation, request.operationId);
  if (request.type === "autoActivate") {
    if (!contentTabId || !isAutoVideoPage(request.pageUrl))
      throw new Error("该页面不支持自动字幕栏。");
    const tab = await chrome.tabs.get(contentTabId);
    if (tab.url !== request.pageUrl) return;
    await openEmbedded(contentTabId);
    return;
  }
  if (request.type === "openSidePanel") {
    const tabId = contentTabId ?? request.tabId;
    if (!tabId) throw new Error("请先连接视频。");
    // Must run before awaiting anything, while the button's gesture is active.
    await chrome.sidePanel.open({ tabId });
    const windowId = contentTabId ? sender.tab!.windowId : (await chrome.tabs.get(tabId)).windowId;
    await bindPanel(tabId, windowId);
    return;
  }
  if (request.type === "openEmbedded") {
    const tabId = contentTabId ?? request.tabId;
    if (!tabId) throw new Error("请先连接视频。");
    await openEmbedded(tabId);
    return;
  }
  if (request.type === "capture") {
    const [active] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const tabId = contentTabId ?? request.tabId ?? active?.id;
    if (!tabId) throw new Error("找不到当前网页。");
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: inspectPage,
    });
    return results.flatMap((r) =>
      (r.result ?? []).map((video) => ({
        ...video,
        tabId,
        frameId: r.frameId,
      })),
    );
  }
  if (!("source" in request)) throw new Error("不支持的操作。");
  const { source } = request;
  if (contentTabId !== undefined && source.tabId !== contentTabId)
    throw new Error("页面字幕栏只能连接当前标签页。");
  const target = { tabId: source.tabId, frameIds: [source.frameId] };
  if (request.type === "transcribe") {
    if (!source.mediaIdentity) throw new Error("无法确认视频媒体身份。请刷新视频页后重试；blob 或受保护媒体可导入字幕文件。");
    const key = transcriptionKey(source);
    const cached = await getTranscription(key);
    // A cache sync interrupted by browser shutdown still carries a usable
    // transcript. Configuration and permission checks only gate new work.
    const usableCache = cached?.status === "ready" ? cached :
      cached?.status === "running" && cached.refreshingCache && cached.cues?.length
        ? { ...cached, status: "ready" as const, refreshingCache: false, message: "已使用缓存字幕" } : undefined;
    if (!request.regenerate && (cached?.status === "ready" && !request.refresh || cached?.status === "error" && cached.cues?.length && !request.retry)) return cached;
    let settings: TranscribeSettings;
    try {
      settings = normalizeSettings(await readConnection(settingsKey));
    } catch {
      if (usableCache && !request.regenerate) return { ...usableCache, proofreadingError: "转写配置不可用，已保留缓存字幕；请在扩展选项中检查服务地址和已保存的 API key（远程服务必须 HTTPS）。" };
      throw new Error("转写配置不可用，请在扩展选项中检查服务地址和已保存的 API key，然后保存（远程服务必须 HTTPS）。");
    }
    if (usableCache && !request.regenerate && (!settings.url || usableCache.endpoint !== settings.url || usableCache.protocol === "openai")) return usableCache;
    if (!settings.url) return { key, status: "disabled", updatedAt: Date.now(), message: request.regenerate ? "请先配置转写服务，再重新生成字幕。" : "未找到网页字幕。可配置转写服务，或导入字幕文件。" };
    if (settings.url && !await chrome.permissions.contains({ origins: [serviceOrigin(settings.url)] })) {
      if (usableCache && !request.regenerate) return usableCache;
      throw new Error("转写服务访问权限已被撤销，请在扩展设置页重新保存。");
    }
    try {
      await ensureTranscriber();
      const reply = await chrome.runtime.sendMessage({ target: "transcriber", source, settings, retry: request.retry, regenerate: request.regenerate, refresh: request.refresh });
      if (!reply?.ok) throw new Error(reply?.error || "无法连接转写后台。");
      return reply.data;
    } catch (error) {
      if (usableCache && !request.regenerate) return { ...usableCache, proofreadingError: "暂时无法同步 AI 校对结果，当前显示已缓存字幕。" };
      throw error;
    }
  }
  if (request.type === "audio") {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) throw new Error("音频读取仅供转写后台使用。");
    const [result] = await chrome.scripting.executeScript({ target, world: "MAIN", func: pageAudio, args: [source, request.request] });
    if (result?.result?.error) throw new Error(result.result.error);
    if (!result?.result) throw new Error("音频读取失败，请保持视频页面打开后重试。");
    return result.result;
  }
  if (request.type === "track") {
    const [result] = await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      func: readTrack,
      args: [source.index, request.track, source.pageUrl],
    });
    if (!result?.result)
      throw new Error("字幕读取失败。请在播放器内开启字幕，或导入本地字幕。");
    const cues =
      typeof result.result === "string"
        ? parseCaptions(result.result)
        : normalizeCues(result.result);
    if (!cues.length)
      throw new Error(
        "该轨道暂无可读字幕。可先在播放器中开启字幕，再重新读取。",
      );
    return cues;
  }
  if (request.type === "control") {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: controlVideo,
      args: [source.index, request.command, source.pageUrl, source.mediaIdentity],
    });
    if (!result?.result) throw new Error("无法连接视频，请重新读取。");
    return result.result;
  }
  throw new Error("不支持的操作。");
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target === "transcriber" || message?.target === "summarizer") return false;
  if (
    sender.id !== chrome.runtime.id ||
    (!sender.url?.startsWith(chrome.runtime.getURL("")) &&
      !(sender.tab?.id !== undefined && sender.frameId === 0))
  )
    return false;
  handle(message, sender)
    .then((data) => respond({ ok: true, data }))
    .catch((error) =>
      respond({
        ok: false,
        error: error instanceof Error ? error.message : "操作失败",
      }),
    );
  return true;
});
