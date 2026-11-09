import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Transcription, TranscribeSettings } from "../src/lib/transcribe";
import type { VideoSource } from "../src/types";
import type { AudioReply, AudioRequest } from "../src/extension/audio";

const database = vi.hoisted(() => ({ records: new Map<string, Transcription>(), rejectOriginalCues: false, writes: 0, failAfter: Infinity }));
vi.mock("../src/lib/transcribe-db", () => ({
  getTranscription: async (key: string) => structuredClone(database.records.get(key)),
  putTranscription: async (record: Transcription) => {
    if (++database.writes > database.failAfter || database.rejectOriginalCues && record.originalCues) throw new Error("字幕缓存保存失败");
    database.records.set(record.key, structuredClone(record));
  },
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
let settingsAllowed: boolean;
let protocol: "local" | "openai";
let prepare: () => Promise<AudioReply>;
let override: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;
let requests: { host: string; path: string; method: string; authorization: string | null; model?: FormDataEntryValue | null; signal?: AbortSignal | null }[];
let audioRequests: AudioRequest[];
let submissions: number;
const sender = { id: "review", url: "chrome-extension://review/background.js" };
const call = (retry = false, config = settings, regenerate = false, refresh = false) => new Promise<Reply>(resolve => {
  listener({ target: "transcriber", source, settings: { ...config }, retry, regenerate, refresh }, sender, resolve);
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
  database.rejectOriginalCues = false;
  database.writes = 0;
  database.failAfter = Infinity;
  settingsAllowed = true;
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
      if (message.type === "transcribeSettings") return settingsAllowed ? { ok: true, data: { ...settings } } :
        { ok: false, error: "转写服务访问权限已被撤销，请在扩展设置页重新保存。" };
      audioRequests.push(message.request);
      if (message.request.action === "prepare") return { ok: true, data: await prepare() };
      if (message.request.action === "read") return { ok: true, data: { size: 3, type: "audio/mp4", data: "AAEC" } };
      return { ok: true, data: { size: 0, type: "" } };
    },
  } });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    requests.push({ host: url.host, path: url.pathname, method: init.method ?? "GET",
      authorization: new Headers(init.headers).get("Authorization"), model: init.body instanceof FormData ? init.body.get("model") : undefined, signal: init.signal });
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

describe("转写后的自动 AI 校对与旧缓存同步", () => {
  const raw = completed("歡迎收聽第669期。");
  const proof = { ...raw, proofreading: { status: "completed", result: completed("欢迎收听第669期。").result } };
  it("只上传一次音频，转写完成后自动校对并缓存简体版本", async () => {
    let proofreading = false, finish = false;
    override = (url, init) => {
      if (url.pathname === "/api/proofreading/settings") return Response.json({ configured: true });
      if (url.pathname.endsWith("/proofread") && init.method === "POST") {
        proofreading = true;
        return Response.json({ ...raw, proofreading: { status: "queued" } }, { status: 202 });
      }
      if (url.pathname === "/api/jobs/new-job-1") return Response.json(finish ? proof : proofreading ? { ...raw, proofreading: { status: "running", progress: 50 } } : raw);
    };
    await Promise.all([call(), call()]);
    await until(() => proofreading);
    await vi.advanceTimersByTimeAsync(2000);
    expect(database.records.get(key)?.message).toContain("AI 校对");
    expect(database.records.get(key)?.cues).toEqual(raw.result.segments);
    finish = true;
    await vi.advanceTimersByTimeAsync(2000);
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.cues).toEqual(proof.proofreading.result.segments);
    expect(database.records.get(key)?.originalCues).toEqual(raw.result.segments);
    expect(database.records.get(key)?.version).toBe("proofread");
    expect(database.records.get(key)?.localJobId).toBe("new-job-1");
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
    expect(requests.filter(request => request.path.endsWith("/proofread"))).toHaveLength(1);
  });
  it("旧繁体缓存找回已有校对结果，无需重新上传或再次校对", async () => {
    database.records.set(key, { key, status: "ready", message: "cached", updatedAt: 0, endpoint: settings.url, cues: raw.result.segments });
    override = url => url.pathname === "/api/jobs" ? Response.json({ jobs: [{ id: "old-job", status: "completed" }] }) :
      url.pathname === "/api/jobs/old-job" ? Response.json(proof) : undefined;
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.cues).toEqual(proof.proofreading.result.segments);
    expect(database.records.get(key)?.localJobId).toBe("old-job");
    expect(audioRequests).toHaveLength(0);
    expect(requests.some(request => request.method === "POST")).toBe(false);
  });
  it("校对中 offscreen 重建恢复原任务，既不重传音频也不重复 POST", async () => {
    database.records.set(key, { key, status: "running", message: "proofreading", updatedAt: 0, endpoint: settings.url,
      localJobId: "old-job", proofreadingAttempted: true, cues: raw.result.segments, originalCues: raw.result.segments });
    let finish = false;
    override = url => url.pathname === "/api/jobs/old-job" ? Response.json(finish ? proof : { ...raw, proofreading: { status: "running" } }) : undefined;
    await call();
    await until(() => requests.some(request => request.path === "/api/jobs/old-job"));
    finish = true;
    await vi.advanceTimersByTimeAsync(2000);
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.version).toBe("proofread");
    expect(requests.some(request => request.method === "POST")).toBe(false);
  });
  it("校对失败保留原始字幕并提示，刷新不会重复发起校对", async () => {
    override = url => url.pathname.startsWith("/api/jobs/") ? Response.json({ ...raw, proofreading: { status: "failed" } }) : undefined;
    await call();
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.cues).toEqual(raw.result.segments);
    expect(database.records.get(key)?.proofreadingError).toContain("未完成");
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
    expect(requests.some(request => request.path.endsWith("/proofread"))).toBe(false);
  });
  it("离线时刷新成功缓存不会丢失已有字幕，也不重复上传", async () => {
    database.records.set(key, { key, status: "ready", message: "cached", updatedAt: 0, endpoint: settings.url, localJobId: "old-job", cues: raw.result.segments });
    override = () => Promise.reject(new Error("offline"));
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.cues).toEqual(raw.result.segments);
    expect(database.records.get(key)?.proofreadingError).toContain("缓存字幕");
    expect(submissions).toBe(0);
  });
  it("配置更改后不把旧缓存同步请求发送给新的服务", async () => {
    database.records.set(key, { key, status: "ready", message: "cached", updatedAt: 0, endpoint: originalSettings.url, localJobId: "old-job", cues: raw.result.segments });
    changed({ url: "https://different.test", apiKey: "new-key" });
    expect((await call(false, settings, false, true)).data?.cues).toEqual(raw.result.segments);
    expect(requests).toHaveLength(0);
  });
});

describe("第 1 轮校对审查回归", () => {
  it.each([404, 410])("过期校对任务 HTTP %s 后重传的新任务不继承旧提交标记", async status => {
    database.records.set(key, { key, status: "error", message: "interrupted", updatedAt: 0, endpoint: settings.url,
      localJobId: "expired-proof-job", proofreadingAttempted: true, cues: completed().result.segments });
    override = (url, init) => {
      if (url.pathname === "/api/jobs/expired-proof-job") return Response.json({}, { status });
      if (url.pathname === "/api/proofreading/settings") return Response.json({ configured: true });
      if (url.pathname.endsWith("/proofread") && init.method === "POST") return Response.json({ ...completed(),
        proofreading: { status: "completed", result: completed("corrected new transcript").result } });
    };
    await call(true);
    await until(() => database.records.get(key)?.status === "error");
    expect(database.records.get(key)?.remoteJobId).toBeUndefined();
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
    expect(requests.filter(request => request.path.endsWith("/proofread"))).toHaveLength(1);
    expect(database.records.get(key)?.version).toBe("proofread");
  });
  it("转写完成后校对前撤权，不提交校对且保留原始字幕", async () => {
    const config = deferred<Response>();
    override = url => url.pathname === "/api/proofreading/settings" ? config.promise : undefined;
    await call();
    await until(() => requests.some(request => request.path === "/api/proofreading/settings"));
    settingsAllowed = false;
    config.resolve(Response.json({ configured: true }));
    await until(() => database.records.get(key)?.status === "error");
    expect(requests.some(request => request.path.endsWith("/proofread"))).toBe(false);
    expect(database.records.get(key)?.cues).toEqual(completed().result.segments);
    expect(database.records.get(key)?.message).toContain("访问权限已被撤销");
  });
  it.each(["transcription", "settings", "submission", "poll"])("%s 返回非 JSON 时不将响应片段保存到错误提示", async stage => {
    let reads = 0;
    const malformed = () => new Response("synthetic-private-response is malformed JSON");
    override = (url, init) => {
      if (url.pathname === "/api/proofreading/settings") return stage === "settings" ? malformed() : Response.json({ configured: true });
      if (url.pathname.endsWith("/proofread") && init.method === "POST") return malformed();
      if (url.pathname === "/api/jobs/new-job-1") {
        if (stage === "transcription" || stage === "poll" && reads++ > 0) return malformed();
        return Response.json(stage === "poll" ? { ...completed(), proofreading: { status: "running" } } : completed());
      }
    };
    await call();
    await vi.advanceTimersByTimeAsync(15000);
    await until(() => ["ready", "error"].includes(database.records.get(key)?.status ?? ""));
    const saved = database.records.get(key)!;
    expect(JSON.stringify(saved)).not.toContain("synthetic-private-response");
    expect(saved.proofreadingError ?? saved.message).toContain("有效 JSON");
    expect(saved.proofreadingError ?? saved.message).not.toContain("Unexpected");
  });
  it.each([false, true])("缓存扩容写入失败时返回终态，反复轮询不会重启同步（回滚也失败：%s）", async rollbackFails => {
    const raw = completed("old cached transcript");
    database.records.set(key, { key, status: "ready", message: "cached", updatedAt: 0, endpoint: settings.url,
      localJobId: "cached-job", cues: raw.result.segments });
    database.rejectOriginalCues = !rollbackFails;
    database.failAfter = rollbackFails ? 1 : Infinity;
    override = url => url.pathname === "/api/jobs/cached-job" ? Response.json({ ...raw,
      proofreading: { status: "completed", result: completed("corrected").result } }) : undefined;
    await call(false, settings, false, true);
    await flush();
    for (let i = 0; i < 5; i++) {
      expect((await call()).data).toMatchObject({ status: "ready", cues: raw.result.segments });
      await flush();
    }
    expect(requests.filter(request => request.path === "/api/jobs/cached-job")).toHaveLength(1);
    expect(submissions).toBe(0);
    database.rejectOriginalCues = false;
    database.failAfter = Infinity;
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.status === "ready" && database.records.get(key)?.version === "proofread");
    expect((await call()).data?.cues).toEqual(completed("corrected").result.segments);
  });
});

describe("第 2 轮校对审查回归", () => {
  it.each(["original", "proofread"])("合法 JSON 中的 %s 字符串解析失败不泄漏响应片段", async version => {
    override = url => url.pathname === "/api/jobs/new-job-1" ? Response.json(version === "original" ?
      { ...completed(), result: "[SYNTHETIC_PRIVATE_RESPONSE]" } :
      { ...completed(), proofreading: { status: "completed", result: "[SYNTHETIC_PRIVATE_RESPONSE]" } }) : undefined;
    await call();
    await until(() => ["ready", "error"].includes(database.records.get(key)?.status ?? ""));
    const saved = database.records.get(key)!;
    expect(JSON.stringify(saved)).not.toContain("SYNTHETIC_PRIVATE_RESPONSE");
    expect(saved.proofreadingError ?? saved.message).toContain("字幕格式无效");
    expect(saved.proofreadingError ?? saved.message).not.toContain("Unexpected");
    expect(requests.some(request => request.path.endsWith("/proofread"))).toBe(false);
    if (version === "proofread") expect(saved.cues).toEqual(completed().result.segments);
  });
});

describe("第 3 轮服务探测审查回归", () => {
  it("服务配置的解析错误写入终态时不包含响应正文", async () => {
    override = url => url.pathname === "/api/config" ? new Response("SYNTHETIC_PRIVATE_RESPONSE is malformed JSON") : undefined;
    await call();
    await until(() => database.records.get(key)?.status === "error");
    expect(database.records.get(key)?.message).toContain("未返回有效 JSON");
    expect(JSON.stringify(database.records.get(key))).not.toContain("SYNTHETIC_PRIVATE_RESPONSE");
    expect(audioRequests).toHaveLength(0);
    expect(submissions).toBe(0);
  });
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
    { ...originalSettings, model: "large-v3" },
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
  it.each(["local", "openai"] as const)("%s 实际上传携带所选模型，完成缓存仍按视频复用", async kind => {
    protocol = kind;
    settings = { ...originalSettings, model: "large-v3" };
    await call();
    await until(() => database.records.get(key)?.status === "ready");
    expect(requests.find(request => request.method === "POST")?.model).toBe("large-v3");
    expect(database.records.get(key)?.model).toBe("large-v3");
    changed({ ...settings, model: "base" });
    expect((await call()).data?.status).toBe("ready");
    expect(submissions).toBe(1);
  });
  it("切换模型后明确重试新建任务，不恢复旧模型任务", async () => {
    seed("old-model-job");
    const oldResponse = deferred<Response>();
    override = url => url.pathname === "/api/jobs/old-model-job" ? oldResponse.promise : undefined;
    await call(true);
    await until(() => requests.some(request => request.path === "/api/jobs/old-model-job"));
    changed({ ...originalSettings, model: "large-v3" });
    await until(() => database.records.get(key)?.status === "error");
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    oldResponse.resolve(Response.json(completed("obsolete model")));
    await flush();
    expect(database.records.get(key)?.cues?.[0].text).toBe("current transcript");
    expect(requests.filter(request => request.path === "/api/jobs/old-model-job")).toHaveLength(1);
    expect(requests.find(request => request.method === "POST")?.model).toBe("large-v3");
  });
  it.each([undefined, "large-v3"])("后台重建使用相同模型时恢复原任务，兼容旧记录：%s", async model => {
    seed("restored-job");
    database.records.set(key, { ...database.records.get(key)!, status: "running", model });
    settings = { ...settings, model };
    await call();
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(0);
    expect(requests.some(request => request.path === "/api/jobs/restored-job")).toBe(true);
  });
  it("后台重建发现模型变更时等待明确重试，不查询旧模型任务", async () => {
    seed("old-model-job");
    database.records.set(key, { ...database.records.get(key)!, status: "running", model: "base" });
    settings = { ...settings, model: "large-v3" };
    expect((await call()).data?.status).toBe("error");
    expect(requests).toHaveLength(0);
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
    expect(requests.some(request => request.path === "/api/jobs/old-model-job")).toBe(false);
    expect(requests.find(request => request.method === "POST")?.model).toBe("large-v3");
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

describe("确认后重新转写", () => {
  const previous = [{ start: 0, end: 2, text: "previous transcript" }];
  function seedReady() {
    database.records.set(key, { key, status: "ready", message: "cached", cues: previous, updatedAt: 0,
      endpoint: originalSettings.url, model: "base" });
  }
  it.each(["local", "openai"] as const)("%s 强制跳过成功缓存，使用当前模型上传并替换字幕", async kind => {
    protocol = kind;
    seedReady();
    settings = { ...originalSettings, model: "large-v3" };
    await call(false, settings, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(submissions).toBe(1);
    expect(requests.find(request => request.method === "POST")?.model).toBe("large-v3");
    expect(database.records.get(key)?.cues?.[0].text).toBe("current transcript");
    expect((await call()).data?.cues?.[0].text).toBe("current transcript");
    expect(submissions).toBe(1);
  });
  it("并发确认及轮询共享一次重新转写，不重复上传", async () => {
    seedReady();
    await Promise.all([call(false, settings, true), call(false, settings, true), call(false, settings, true)]);
    await until(() => database.records.get(key)?.status === "ready");
    await Promise.all([call(), call()]);
    expect(submissions).toBe(1);
  });
  it("重做期间保留上次字幕，失败后可读取缓存，明确重试才再提交", async () => {
    seedReady();
    const result = deferred<Response>();
    override = url => url.pathname === "/api/jobs/new-job-1" ? result.promise : undefined;
    await call(false, settings, true);
    await until(() => requests.some(request => request.path === "/api/jobs/new-job-1"));
    expect(database.records.get(key)?.status).toBe("running");
    expect(database.records.get(key)?.cues).toEqual(previous);
    result.resolve(Response.json({ status: "failed" }));
    await until(() => database.records.get(key)?.status === "error");
    expect((await call()).data?.cues).toEqual(previous);
    expect(submissions).toBe(1);
    changed({ url: "", apiKey: "" });
    expect((await call()).data?.cues).toEqual(previous);
    changed(originalSettings);
    await call(true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.cues?.[0].text).toBe("current transcript");
    expect(submissions).toBe(2);
  });
  it("显式重新生成不恢复缓存中的旧远程任务", async () => {
    seed("old-job");
    await call(false, settings, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(requests.some(request => request.path === "/api/jobs/old-job")).toBe(false);
    expect(submissions).toBe(1);
  });
  it("并发的普通缓存读取不会吞掉重新生成请求", async () => {
    seedReady();
    await Promise.all([call(), call(false, settings, true)]);
    await until(() => database.records.get(key)?.status === "ready" && database.records.get(key)?.cues?.[0].text === "current transcript");
    expect(submissions).toBe(1);
  });
  it("转写服务关闭时拒绝重新生成并保留成功缓存", async () => {
    seedReady();
    const saved = structuredClone(database.records.get(key));
    changed({ url: "", apiKey: "" });
    expect((await call(false, settings, true)).data?.status).toBe("disabled");
    expect(database.records.get(key)).toEqual(saved);
    expect((await call()).data?.cues).toEqual(previous);
    expect(submissions).toBe(0);
  });
});

describe("审查回归：缓存同步与明确操作并发", () => {
  const raw = completed("previous transcript");
  const proof = { ...raw, proofreading: { status: "completed", result: completed("corrected transcript").result } };
  function ready() {
    database.records.set(key, { key, status: "ready", message: "cached", updatedAt: 0, endpoint: settings.url,
      protocol: "local", localJobId: "old-job", cues: raw.result.segments, originalCues: raw.result.segments, proofreadingAttempted: undefined });
  }
  it("缓存同步中确认重新生成会结束同步并新建转写，旧同步晚到不能覆盖结果", async () => {
    ready();
    const old = deferred<Response>();
    override = url => url.pathname === "/api/jobs/old-job" ? old.promise : undefined;
    await call(false, settings, false, true);
    await until(() => requests.some(request => request.path === "/api/jobs/old-job"));
    await call(false, settings, true);
    await until(() => database.records.get(key)?.status === "ready" && database.records.get(key)?.cues?.[0].text === "current transcript");
    expect(submissions).toBe(1);
    old.resolve(Response.json(proof));
    await flush();
    expect(database.records.get(key)?.cues?.[0].text).toBe("current transcript");
  });
  it.each([false, true])("并发读取保留同步意图并共享刷新（首个请求刷新：%s）", async firstRefresh => {
    ready();
    override = url => url.pathname === "/api/jobs/old-job" ? Response.json(proof) : undefined;
    await Promise.all([call(false, settings, false, firstRefresh), call(false, settings, false, true)]);
    await until(() => database.records.get(key)?.status === "ready" && database.records.get(key)?.version === "proofread");
    expect(requests.filter(request => request.path === "/api/jobs/old-job")).toHaveLength(1);
    expect(database.records.get(key)?.cues).toEqual(proof.proofreading.result.segments);
    expect(submissions).toBe(0);
  });
  it("校对 POST 回执未决时取消同步，保留提交标记以防再次发出付费请求", async () => {
    ready();
    const reply = deferred<Response>();
    override = url => {
      if (url.pathname === "/api/jobs/old-job") return Response.json(raw);
      if (url.pathname === "/api/proofreading/settings") return Response.json({ configured: true });
      if (url.pathname === "/api/jobs/old-job/proofread") return reply.promise;
    };
    await call(false, settings, false, true);
    await until(() => requests.some(request => request.path.endsWith("/proofread")));
    changed({ ...settings, apiKey: "new-key" });
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)?.proofreadingAttempted).toBe(true);
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.status === "ready");
    expect(requests.filter(request => request.path.endsWith("/proofread"))).toHaveLength(1);
    reply.resolve(Response.json(proof));
    await flush();
    expect(database.records.get(key)?.proofreadingAttempted).toBe(true);
    expect(database.records.get(key)?.cues).toEqual(raw.result.segments);
  });
  it("已校对缓存的同步进度与后台重建都不把上次成功版本降级为原文", async () => {
    ready();
    const previous = proof.proofreading.result.segments;
    database.records.set(key, { ...database.records.get(key)!, cues: previous, version: "proofread" });
    override = url => url.pathname === "/api/jobs/old-job" ? Response.json({ ...proof, proofreading: { ...proof.proofreading, status: "running" } }) : undefined;
    await call(false, settings, false, true);
    await until(() => database.records.get(key)?.message.includes("正在 AI 校对") === true);
    const interrupted = structuredClone(database.records.get(key)!);
    expect(interrupted).toMatchObject({ status: "running", refreshingCache: true, cues: previous, version: "proofread" });
    changed({ url: "", apiKey: "" });
    await until(() => database.records.get(key)?.status === "ready");
    // Recreate the module from exactly the record persisted before shutdown.
    database.records.set(key, interrupted);
    settings = { ...originalSettings };
    override = () => Response.json({}, { status: 503 });
    vi.resetModules();
    await import("../src/extension/transcriber");
    await call();
    await until(() => database.records.get(key)?.status === "ready");
    expect(database.records.get(key)).toMatchObject({ cues: previous, version: "proofread", refreshingCache: false });
    expect(database.records.get(key)?.message).not.toContain("正在");
    expect(submissions).toBe(0);
  });
});
