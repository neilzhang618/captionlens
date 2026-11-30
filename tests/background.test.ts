import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptySettings, settingsKey, type Transcription, type TranscribeSettings } from "../src/lib/transcribe";
import type { VideoSource } from "../src/types";
import { aiSettingsKey, emptyAISettings } from "../src/lib/ai";

const cache = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/lib/transcribe-db", () => ({ getTranscription: cache.get }));
vi.mock("../src/lib/connection-storage", () => ({
  connectionKeys: [settingsKey, aiSettingsKey],
  secretKey: (key: string) => "connectionSecret:" + key,
  initializeConnectionStorage: async () => {},
  readConnection: async (key: string) => (await storageGet(key))[key] ?? (key === settingsKey ? emptySettings : emptyAISettings),
  saveConnection: vi.fn(),
}));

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
  const eventSettings: Record<string, unknown> = {};
  vi.stubGlobal("chrome", {
    storage: { local: { get: storageGet }, onChanged: { addListener: (listener: StorageListener) => { changed = (changes, area) => {
      if (area === "local") {
        Object.assign(eventSettings, Object.fromEntries(Object.entries(changes).map(([key, change]) => [key, change.newValue])));
        storageGet.mockResolvedValue(eventSettings);
      }
      listener(changes, area);
    }; } } },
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
  it.each(["ready", "running"] as const)("旧远程 HTTP 配置不阻断 %s 缓存，也不能用于重新生成", async status => {
    cache.get.mockResolvedValue({ ...saved, status });
    storageGet.mockResolvedValue({ [settingsKey]: { url: "http://service.test", apiKey: "fixture-hidden-key" } });
    const result = await read();
    expect(result).toMatchObject({ ok: true, data: { status: "ready", cues: saved.cues, version: "proofread" } });
    expect(result.data?.proofreadingError).toContain("HTTPS");
    expect(JSON.stringify(result)).not.toContain("fixture-hidden-key");
    const forced = await read(true);
    expect(forced).toMatchObject({ ok: false });
    expect(forced.error).toContain("HTTPS");
    expect(JSON.stringify(forced)).not.toContain("fixture-hidden-key");
    expect(contains).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getContexts).not.toHaveBeenCalled();
  });
  it.each(["http://service.test", "invalid", "https://fixture-hidden-key@service.test"])("无缓存时拒绝无效旧配置且不外发：%s", async url => {
    cache.get.mockResolvedValue(undefined);
    storageGet.mockResolvedValue({ [settingsKey]: { url, apiKey: "fixture-hidden-key" } });
    const result = await read();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("配置不可用");
    expect(JSON.stringify(result)).not.toContain("fixture-hidden-key");
    expect(contains).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getContexts).not.toHaveBeenCalled();
  });
  it("存储读取失败时仍可降级为可用缓存", async () => {
    cache.get.mockResolvedValue(saved);
    storageGet.mockRejectedValue(new Error("fixture-hidden-key"));
    const result = await read();
    expect(result).toMatchObject({ ok: true, data: { status: "ready", cues: saved.cues } });
    expect(JSON.stringify(result)).not.toContain("fixture-hidden-key");
    expect(sendMessage).not.toHaveBeenCalled();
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

describe("设置消息权限边界", () => {
  it.each(["https://www.youtube.com/watch?v=fixture", "chrome-extension://review/sidepanel.html", "chrome-extension://review/offscreen.html"])("%s 不能通过设置消息读取或写入密钥", async url => {
    for (const type of ["readConnection", "saveConnection"]) {
      const result = await new Promise<Reply>(resolve => messageListener({ type, key: settingsKey, settings: { url: "", apiKey: "synthetic-key" } },
        { id: "review", url, tab: { id: 1 } as chrome.tabs.Tab, frameId: 0 }, resolve));
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("synthetic-key");
    }
  });
});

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
        target: "transcriber", type: "settingsChanged", settings: settings ? { model: "", ...settings, apiKeyRequired: !!settings.apiKey } : emptySettings,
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
    expect(sendMessage).toHaveBeenCalledWith({ target: "transcriber", type: "settingsChanged", settings: { ...original, model: "", apiKeyRequired: true } });
  });
  it("没有转写后台时不分发通知", async () => {
    getContexts.mockResolvedValueOnce([]);
    save(original);
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe.each([
  { key: settingsKey, target: "transcriber", empty: emptySettings },
  { key: aiSettingsKey, target: "summarizer", empty: emptyAISettings },
])("无效 $target 设置变更仍取消旧任务", ({ key, target, empty }) => {
  it.each(["http://service.test", "invalid", "https://fixture-hidden-key@service.test"])(
    "invalid latest settings notify with empty settings: %s", async url => {
      getContexts.mockResolvedValue([{}]);
      changed({ [key]: { newValue: { url, apiKey: "fixture-hidden-key", model: "fixture-model" } } }, "local");
      await flush();
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ target, type: "settingsChanged", settings: empty });
      expect(JSON.stringify(sendMessage.mock.calls)).not.toContain("fixture-hidden-key");
    },
  );
  it.each([true, false])("ignores invalid obsolete event regardless of completion order: %s", async newestFirst => {
    const older = deferred<object[]>();
    const newer = deferred<object[]>();
    getContexts.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    changed({ [key]: { newValue: { url: "http://service.test", apiKey: "fixture-hidden-key", model: "fixture-model" } } }, "local");
    const latest = { url: "https://latest.test", apiKey: "", model: "fixture-model" };
    changed({ [key]: { newValue: latest } }, "local");
    (newestFirst ? newer : older).resolve([{}]);
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(newestFirst ? 1 : 0);
    (newestFirst ? older : newer).resolve([{}]);
    await flush();
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ target, type: "settingsChanged",
      settings: { ...latest, url: target === "summarizer" ? "https://latest.test/v1" : latest.url, apiKeyRequired: false } });
  });
});
