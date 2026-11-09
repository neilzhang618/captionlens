import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptySettings, settingsKey, type Transcription, type TranscribeSettings } from "../src/lib/transcribe";
import type { VideoSource } from "../src/types";

const cache = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/lib/transcribe-db", () => ({ getTranscription: cache.get }));

type StorageListener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let changed: StorageListener;
type Reply = { ok: boolean; data?: Transcription; error?: string };
let messageListener: (message: unknown, sender: chrome.runtime.MessageSender, respond: (reply: Reply) => void) => boolean;
const getContexts = vi.fn<() => Promise<object[]>>();
const sendMessage = vi.fn(async () => ({ ok: true }));
const storageGet = vi.fn(async (_key: string) => ({} as Record<string, unknown>));
const contains = vi.fn(async () => true);
const save = (settings?: TranscribeSettings) => changed({ [settingsKey]: { newValue: settings } }, "local");
async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

beforeEach(async () => {
  vi.resetModules();
  getContexts.mockReset();
  sendMessage.mockClear();
  storageGet.mockReset();
  contains.mockReset().mockResolvedValue(true);
  cache.get.mockReset();
  vi.stubGlobal("chrome", {
    storage: { local: { get: storageGet }, onChanged: { addListener: (listener: StorageListener) => { changed = listener; } } },
    permissions: { contains },
    runtime: {
      id: "review", getURL: (path: string) => "chrome-extension://review/" + path,
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
      getContexts, sendMessage, onMessage: { addListener: (listener: typeof messageListener) => { messageListener = listener; } },
    },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { onClicked: { addListener: vi.fn() } },
  });
  await import("../src/extension/background");
});

describe("中断的缓存同步仍可离线读取", () => {
  const source: VideoSource = { tabId: 1, frameId: 0, index: 0, pageUrl: "https://www.bilibili.com/video/BVreview",
    mediaIdentity: "bilibili:BVreview:101", duration: 5, title: "review", tracks: [] };
  const saved: Transcription = { key: "cache", status: "running", message: "正在 AI 校对…", updatedAt: 0,
    endpoint: "https://service.test", refreshingCache: true, version: "proofread", cues: [{ start: 0, end: 2, text: "上次校对字幕" }] };
  const read = (regenerate = false) => new Promise<Reply>(resolve => {
    messageListener({ type: "transcribe", source, refresh: true, regenerate },
      { id: "review", url: "chrome-extension://review/sidepanel.html" }, resolve);
  });
  it.each(["disabled", "changed", "revoked"])("服务%s时返回已校对缓存，确认重新生成仍受配置和权限检查", async reason => {
    cache.get.mockResolvedValue(saved);
    storageGet.mockResolvedValue({ [settingsKey]: { url: reason === "disabled" ? "" : reason === "changed" ? "https://other.test" : saved.endpoint, apiKey: "" } });
    contains.mockResolvedValue(false);
    const result = await read();
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ status: "ready", cues: saved.cues, version: "proofread", refreshingCache: false });
    expect(result.data?.message).not.toContain("正在");
    expect(sendMessage).not.toHaveBeenCalled();
    const forced = await read(true);
    if (reason === "disabled") expect(forced.data?.status).toBe("disabled");
    else expect(forced.error).toContain("访问权限");
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("后台转写配置的权限核验", () => {
  const request = () => new Promise<Reply>(resolve => {
    messageListener({ type: "transcribeSettings" }, { id: "review", url: "chrome-extension://review/offscreen.html" }, resolve);
  });
  it("每次读取都核验权限，撤销后不再返回可用于提交的配置", async () => {
    storageGet.mockResolvedValue({ [settingsKey]: { url: "http://127.0.0.1:43187", apiKey: "synthetic-private-key" } });
    expect((await request()).ok).toBe(true);
    contains.mockResolvedValue(false);
    const denied = await request();
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("访问权限已被撤销");
    expect(JSON.stringify(denied)).not.toContain("synthetic-private-key");
    expect(contains).toHaveBeenCalledTimes(2);
    expect(contains).toHaveBeenLastCalledWith({ origins: ["http://127.0.0.1/*"] });
  });
  it("关闭服务时允许读取空配置以中止旧任务", async () => {
    storageGet.mockResolvedValue({ [settingsKey]: emptySettings });
    contains.mockResolvedValue(false);
    expect(await request()).toMatchObject({ ok: true, data: emptySettings });
    expect(contains).not.toHaveBeenCalled();
  });
});

describe("转写设置变更分发", () => {
  const original = { url: "https://service-a.test", apiKey: "old-key" };
  const replacements = [
    { name: "服务地址", settings: { ...original, url: "https://service-b.test" } },
    { name: "API key", settings: { ...original, apiKey: "new-key" } },
    { name: "转写模型", settings: { ...original, model: "large-v3" } },
    { name: "删除配置", settings: undefined },
  ];
  for (const { name, settings } of replacements) {
    it.each([true, false])("更改" + name + "只分发最新配置（新查询先完成：%s）", async newestFirst => {
      const older = deferred<object[]>();
      const newer = deferred<object[]>();
      getContexts.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
      save(original);
      save(settings);
      const first = newestFirst ? newer : older;
      const last = newestFirst ? older : newer;
      first.resolve([{}]);
      await flush();
      expect(sendMessage).toHaveBeenCalledTimes(newestFirst ? 1 : 0);
      last.resolve([{}]);
      await flush();
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenLastCalledWith({
        target: "transcriber", type: "settingsChanged", settings: settings ? { model: "", ...settings } : emptySettings,
      });
    });
  }
  it("其他存储事件不使等待中的有效配置失效", async () => {
    const pending = deferred<object[]>();
    getContexts.mockReturnValueOnce(pending.promise);
    save(original);
    changed({ [settingsKey]: { newValue: emptySettings } }, "sync");
    changed({ unrelated: { newValue: true } }, "local");
    pending.resolve([{}]);
    await flush();
    expect(getContexts).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({ target: "transcriber", type: "settingsChanged", settings: { ...original, model: "" } });
  });
  it("没有转写后台时不分发通知", async () => {
    getContexts.mockResolvedValueOnce([]);
    save(original);
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
