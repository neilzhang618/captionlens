import { inspectPage, readTrack, controlVideo } from "./page";
import { normalizeCues, parseCaptions } from "../lib/captions";
import type { VideoSource, Track, Control, BookmarkOperation, BookmarkRecord } from "../types";
import { isAutoVideoPage } from "../lib/sites";
import { createBookmarkStore } from "../lib/bookmarks";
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
  | { type: "bookmarks"; key: string; operation?: BookmarkOperation; operationId?: string }
  | { type: "autoActivate"; pageUrl: string }
  | { type: "openEmbedded" | "openSidePanel"; tabId?: number }
  | { type: "capture"; tabId?: number }
  | { type: "track"; source: VideoSource; track: Track }
  | { type: "control"; source: VideoSource; command: Control };
async function handle(request: Request, sender: chrome.runtime.MessageSender) {
  const contentTabId = sender.url?.startsWith(chrome.runtime.getURL(""))
    ? undefined : sender.tab?.id;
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
      args: [source.index, request.command, source.pageUrl],
    });
    if (!result?.result) throw new Error("无法连接视频，请重新读取。");
    return result.result;
  }
  throw new Error("不支持的操作。");
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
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
