import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptySettings, settingsKey, type TranscribeSettings } from "../src/lib/transcribe";

type StorageListener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let changed: StorageListener;
const getContexts = vi.fn<() => Promise<object[]>>();
const sendMessage = vi.fn(async () => ({ ok: true }));
const save = (settings?: TranscribeSettings) => changed({ [settingsKey]: { newValue: settings } }, "local");
async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

beforeEach(async () => {
  vi.resetModules();
  getContexts.mockReset();
  sendMessage.mockClear();
  vi.stubGlobal("chrome", {
    storage: { onChanged: { addListener: (listener: StorageListener) => { changed = listener; } } },
    runtime: {
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
      getContexts, sendMessage, onMessage: { addListener: vi.fn() },
    },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { onClicked: { addListener: vi.fn() } },
  });
  await import("../src/extension/background");
});
afterEach(() => vi.unstubAllGlobals());

describe("转写设置变更分发", () => {
  const original = { url: "https://service-a.test", apiKey: "old-key" };
  const replacements = [
    { name: "服务地址", settings: { ...original, url: "https://service-b.test" } },
    { name: "API key", settings: { ...original, apiKey: "new-key" } },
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
        target: "transcriber", type: "settingsChanged", settings: settings ?? emptySettings,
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
    expect(sendMessage).toHaveBeenCalledWith({ target: "transcriber", type: "settingsChanged", settings: original });
  });
  it("没有转写后台时不分发通知", async () => {
    getContexts.mockResolvedValueOnce([]);
    save(original);
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
