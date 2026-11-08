import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Transcription, TranscribeSettings } from "../src/lib/transcribe";
import type { VideoSource } from "../src/types";
import type { AudioReply, AudioRequest } from "../src/extension/audio";

const database = vi.hoisted(() => ({ records: new Map<string, Transcription>() }));
vi.mock("../src/lib/transcribe-db", () => ({
  getTranscription: async (key: string) => structuredClone(database.records.get(key)),
  putTranscription: async (record: Transcription) => { database.records.set(record.key, structuredClone(record)); },
}));

type Reply = { ok: boolean; data?: Transcription; error?: string };
type Listener = (message: unknown, sender: chrome.runtime.MessageSender, respond: (reply: Reply) => void) => boolean;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const source: VideoSource = {
  pageUrl: "https://www.bilibili.com/video/BVreview/", tabId: 1, frameId: 0, index: 0,
  title: "review", duration: 5, tracks: [], mediaIdentity: "bilibili:BVreview:101",
};
const originalSettings = { url: "https://old-service.test", apiKey: "old-key" };
const completed = (text = "current transcript") => ({ status: "completed", result: { segments: [{ start: 0, end: 1, text }] } });
let listener: Listener;
let key: string;
let settings: TranscribeSettings;
let protocol: "local" | "openai";
let prepare: () => Promise<AudioReply>;
let override: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;
let requests: { host: string; path: string; method: string; authorization: string | null; signal?: AbortSignal | null }[];
let audioRequests: AudioRequest[];
let submissions: number;
const sender = { id: "review", url: "chrome-extension://review/background.js" };
const call = (retry = false, config = settings) => new Promise<Reply>(resolve => {
  listener({ target: "transcriber", source, settings: { ...config }, retry }, sender, resolve);
});
function changed(config: TranscribeSettings) {
  settings = { ...config };
  listener({ target: "transcriber", type: "settingsChanged", settings }, sender, () => {});
}
async function flush() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    await flush();
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(1);
  }
  throw new Error("transcription condition did not settle");
}
function seed(remoteJobId: string) {
  database.records.set(key, { key, status: "error", message: "previous failure", updatedAt: 0,
    endpoint: originalSettings.url, remoteJobId });
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  database.records.clear();
  settings = { ...originalSettings };
  protocol = "local";
  requests = [];
  audioRequests = [];
  submissions = 0;
  prepare = async () => ({ size: 3, type: "audio/mp4" });
  override = () => undefined;
  vi.stubGlobal("chrome", { runtime: {
    id: "review", getURL: (path: string) => "chrome-extension://review/" + path,
    onMessage: { addListener: (value: Listener) => { listener = value; } },
    sendMessage: async (message: { type: string; request: AudioRequest }) => {
      if (message.type === "transcribeSettings") return { ok: true, data: { ...settings } };
      audioRequests.push(message.request);
      if (message.request.action === "prepare") return { ok: true, data: await prepare() };
      if (message.request.action === "read") return { ok: true, data: { size: 3, type: "audio/mp4", data: "AAEC" } };
      return { ok: true, data: { size: 0, type: "" } };
    },
  } });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    requests.push({ host: url.host, path: url.pathname, method: init.method ?? "GET",
      authorization: new Headers(init.headers).get("Authorization"), signal: init.signal });
    const custom = override(url, init);
    if (custom) return custom;
    if (url.pathname === "/health") return protocol === "local"
      ? Response.json({ status: "ok", service: "local-transcribe" }) : new Response("", { status: 404 });
    if (url.pathname === "/api/config") return Response.json({});
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "whisper-1" }] });
    if (init.method === "POST") {
      submissions++;
      return Response.json(url.pathname === "/api/jobs" ? { id: "new-job-" + submissions } : completed().result);
    }
    return Response.json(completed());
  }));
  const helpers = await import("../src/lib/transcribe");
  key = helpers.transcriptionKey(source);
  await import("../src/extension/transcriber");
});
afterEach(async () => {
  changed({ url: "", apiKey: "" });
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("终止任务与暂时故障恢复", () => {
  it.each([404, 410])("任务 HTTP %s 立即清除旧 ID，明确重试才新建任务", async status => {
    seed("expired-job");
    override = url => url.pathname === "/api/jobs/expired-job" ? Response.json({}, { status }) : undefined;
    await call(true);
    await until(() => database.records.get(key)?.status === "error");
    expect(database.records.get(key)?.remoteJobId).toBeUndefined();
    expect(submissions).toBe(0);
    expect(requests.filter(request => request.path === "/api/jobs/expired-job")).toHaveLength(1);
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
    expect(requests.filter(request => request.path === "/api/jobs/expired-job")).toHaveLength(1);
  });
  it.each([null, {}, { segments: [] }, { text: "untimed" }, { segments: [{ start: 4, end: 1, text: "invalid" }] }])(
    "completed 无有效结果时清除旧 ID，手动重试可重新提交：%j", async result => {
      seed("empty-job");
      override = url => url.pathname === "/api/jobs/empty-job" ? Response.json({ status: "completed", result }) : undefined;
      await call(true);
      await until(() => database.records.get(key)?.status === "error");
      expect(database.records.get(key)?.remoteJobId).toBeUndefined();
      expect(database.records.get(key)?.message).not.toContain("等待超时");
      await call(true);
      await until(() => database.records.get(key)?.status === "ready");
      expect(submissions).toBe(1);
      expect(requests.filter(request => request.path === "/api/jobs/empty-job")).toHaveLength(1);
    },
  );
  it("暂时网络故障保留远程 ID，恢复时查询原任务，不重复上传", async () => {
    seed("recoverable-job");
    override = url => url.pathname === "/api/jobs/recoverable-job" ? Promise.reject(new Error("offline")) : undefined;
    await call(true);
    await vi.advanceTimersByTimeAsync(15000);
    await until(() => database.records.get(key)?.status === "error");
    expect(database.records.get(key)?.remoteJobId).toBe("recoverable-job");
    override = () => undefined;
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(0);
    expect(requests.filter(request => request.path === "/api/jobs/recoverable-job")).toHaveLength(6);
  });
});

describe("转写配置变化和异步任务所有权", () => {
  it.each([
    { url: "https://new-service.test", apiKey: "old-key" },
    { url: "", apiKey: "" },
    { url: originalSettings.url, apiKey: "new-key" },
  ])("下载中更改配置立即 release，不向旧服务提交：%j", async replacement => {
    const downloading = deferred<AudioReply>();
    prepare = () => downloading.promise;
    await call();
    await until(() => audioRequests.some(request => request.action === "prepare"));
    changed(replacement);
    await until(() => database.records.get(key)?.status === "error");
    expect(audioRequests.some(request => request.action === "release")).toBe(true);
    expect(database.records.get(key)?.message).toContain("设置已变更");
    if (replacement.url) {
      prepare = async () => ({ size: 3, type: "audio/mp4" });
      await call(true);
      await until(() => database.records.get(key)?.status === "ready");
      expect(submissions).toBe(1);
      const uploads = requests.filter(request => request.method === "POST");
      expect(uploads[0].host).toBe(new URL(replacement.url).host);
      expect(uploads[0].authorization).toBe("Bearer " + replacement.apiKey);
    } else {
      expect((await call()).data?.status).toBe("disabled");
    }
    const current = structuredClone(database.records.get(key));
    downloading.resolve({ size: 3, type: "audio/mp4" });
    await flush();
    expect(database.records.get(key)).toEqual(current);
    expect(submissions).toBe(replacement.url ? 1 : 0);
  });
  it("即使漏掉 settingsChanged 事件，上传前也会重新核验设置", async () => {
    const downloading = deferred<AudioReply>();
    prepare = () => downloading.promise;
    await call();
    await until(() => audioRequests.some(request => request.action === "prepare"));
    settings = { url: "https://new-service.test", apiKey: "new-key" };
    downloading.resolve({ size: 3, type: "audio/mp4" });
    await until(() => database.records.get(key)?.status === "error");
    expect(submissions).toBe(0);
    expect(database.records.get(key)?.message).toContain("设置已变更");
  });
  it("忽略 abort 的旧同步请求晚到时不能覆盖新任务结果", async () => {
    protocol = "openai";
    const oldResponse = deferred<Response>();
    override = (url, init) => url.host === "old-service.test" && init.method === "POST" ? oldResponse.promise : undefined;
    await call();
    await until(() => requests.some(request => request.method === "POST"));
    const oldSignal = requests.find(request => request.method === "POST")!.signal;
    changed({ url: "https://new-service.test", apiKey: "new-key" });
    await until(() => database.records.get(key)?.status === "error");
    expect(oldSignal?.aborted).toBe(true);
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    oldResponse.resolve(Response.json(completed("obsolete transcript").result));
    await flush();
    expect(database.records.get(key)?.cues?.[0].text).toBe("current transcript");
    expect(database.records.get(key)?.endpoint).toBe("https://new-service.test");
  });
  it("同一视频的并发请求仍只提交一个转写任务", async () => {
    await Promise.all([call(), call(), call()]);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
  });
  it("运行中更新 key 后明确重试会用新 key 恢复已提交任务", async () => {
    seed("existing-job");
    const oldResponse = deferred<Response>();
    override = (url, init) => url.pathname === "/api/jobs/existing-job" && new Headers(init.headers).get("Authorization") === "Bearer old-key" ? oldResponse.promise : undefined;
    await call(true);
    await until(() => requests.some(request => request.path === "/api/jobs/existing-job"));
    changed({ ...originalSettings, apiKey: "new-key" });
    await until(() => database.records.get(key)?.status === "error");
    expect(database.records.get(key)?.remoteJobId).toBe("existing-job");
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    oldResponse.resolve(Response.json(completed("obsolete transcript")));
    await flush();
    expect(database.records.get(key)?.cues?.[0].text).toBe("current transcript");
    expect(requests.filter(request => request.path === "/api/jobs/existing-job").map(request => request.authorization))
      .toEqual(["Bearer old-key", "Bearer new-key"]);
    expect(submissions).toBe(0);
  });
});
