import { afterEach, beforeEach, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  recover: vi.fn<() => Promise<void>>(),
  get: vi.fn(async () => undefined),
  put: vi.fn(async () => {}),
}));
vi.mock("../src/lib/summary-db", () => ({
  getSummary: database.get, putSummary: database.put, recoverInterruptedSummaries: database.recover,
}));
type Reply = { ok: boolean; data?: unknown; error?: string };
type Listener = (message: unknown, sender: chrome.runtime.MessageSender, respond: (reply: Reply) => void) => boolean;
let listener: Listener;
const sender = { id: "fixture", url: "chrome-extension://fixture/background.js" };
const read = () => new Promise<Reply>(resolve => listener({ target: "summarizer", type: "summaryRead", key: "summary:v1:" + "a".repeat(64) }, sender, resolve));

beforeEach(async () => {
  vi.resetModules();
  database.recover.mockReset();
  database.get.mockClear();
  vi.stubGlobal("chrome", { runtime: {
    id: "fixture", getURL: (path: string) => "chrome-extension://fixture/" + path,
    onMessage: { addListener: (value: Listener) => { listener = value; } },
  } });
  await import("../src/extension/summarizer");
});
afterEach(() => vi.unstubAllGlobals());

it("retries initialization after a transient recovery failure without requiring browser restart", async () => {
  database.recover.mockRejectedValueOnce(new Error("temporary cache failure")).mockResolvedValueOnce();
  expect(await read()).toMatchObject({ ok: false, error: "temporary cache failure" });
  expect(database.get).not.toHaveBeenCalled();
  expect(await read()).toEqual({ ok: true, data: undefined });
  expect(database.recover).toHaveBeenCalledTimes(2);
  expect(database.get).toHaveBeenCalledOnce();
  await read();
  expect(database.recover).toHaveBeenCalledTimes(2);
});

it("concurrent requests share one successful recovery before reading or starting work", async () => {
  let release!: () => void;
  database.recover.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const reads = [read(), read()];
  expect(database.recover).toHaveBeenCalledOnce();
  expect(database.get).not.toHaveBeenCalled();
  release();
  expect((await Promise.all(reads)).every(reply => reply.ok)).toBe(true);
  expect(database.recover).toHaveBeenCalledOnce();
  expect(database.get).toHaveBeenCalledTimes(2);
});
