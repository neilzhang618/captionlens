import type { VideoSource } from "../types";
import type { AudioReply, AudioRequest } from "./audio";
import { getTranscription, putTranscription } from "../lib/transcribe-db";
import { ServiceRequestError, serviceFetch, serviceKind, transcriptionCues, transcriptionKey, type Transcription, type TranscribeSettings } from "../lib/transcribe";

type Task = {
  record: Transcription;
  settings: TranscribeSettings;
  controller: AbortController;
  done: Promise<void>;
};
const running = new Map<string, Task>();
const starting = new Map<string, Promise<Transcription>>();
const changedMessage = "转写服务设置已变更，旧任务已停止。请使用当前设置重试转写。";
const sameSettings = (a: TranscribeSettings, b: TranscribeSettings) => a.url === b.url && a.apiKey === b.apiKey;
function cancel(task: Task) { task.controller.abort(new Error(changedMessage)); }

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener("abort", aborted);
    signal.addEventListener("abort", aborted, { once: true });
    operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}
function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", aborted); };
    const aborted = () => { cleanup(); reject(signal.reason); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal.addEventListener("abort", aborted, { once: true });
  });
}
async function audio(source: VideoSource, request: AudioRequest): Promise<AudioReply> {
  const reply = await chrome.runtime.sendMessage({ type: "audio", source, request });
  if (!reply?.ok) throw new Error(reply?.error || "无法读取视频音频。");
  return reply.data;
}
async function download(source: VideoSource, signal: AbortSignal) {
  signal.throwIfAborted();
  const token = crypto.randomUUID();
  const release = () => { void audio(source, { action: "release", token }).catch(() => {}); };
  // Releasing also aborts an in-progress prepare request in the page.
  signal.addEventListener("abort", release, { once: true });
  try {
    const info = await abortable(audio(source, { action: "prepare", token }), signal);
    signal.throwIfAborted();
    const chunks: BlobPart[] = [];
    for (let offset = 0; offset < info.size; offset += 512 * 1024) {
      signal.throwIfAborted();
      const part = await abortable(audio(source, { action: "read", token, offset }), signal);
      signal.throwIfAborted();
      if (!part.data) throw new Error("音频读取中断，请手动重试。");
      const bytes = Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
      if (bytes.length !== Math.min(512 * 1024, info.size - offset)) throw new Error("音频数据不完整，请手动重试。");
      chunks.push(bytes);
    }
    return new Blob(chunks, { type: info.type });
  } finally {
    signal.removeEventListener("abort", release);
    release();
  }
}

async function verifySettings(task: Task) {
  const signal = task.controller.signal;
  signal.throwIfAborted();
  const reply = await abortable(chrome.runtime.sendMessage({ type: "transcribeSettings" }), signal);
  if (!reply?.ok) throw new Error("无法核验当前转写设置，请重新读取字幕。");
  if (!sameSettings(task.settings, reply.data)) cancel(task);
  signal.throwIfAborted();
}
async function requestJson(task: Task, path: string, init: RequestInit = {}, timeoutMs = 12000) {
  const signal = task.controller.signal;
  signal.throwIfAborted();
  // AbortSignal.any is newer than our Chrome 116 minimum.
  const request = new AbortController();
  const aborted = () => request.abort(signal.reason);
  signal.addEventListener("abort", aborted, { once: true });
  const timeout = setTimeout(() => request.abort(), timeoutMs);
  try {
    return await abortable(serviceFetch(task.settings, path, { ...init, signal: request.signal }).then(response => response.json()), signal);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", aborted);
  }
}

async function run(source: VideoSource, task: Task) {
  const { record, settings, controller } = task;
  const signal = controller.signal;
  const update = async (message: string) => {
    signal.throwIfAborted();
    if (running.get(record.key) !== task) throw new Error(changedMessage);
    record.message = message;
    record.updatedAt = Date.now();
    await putTranscription(record);
    signal.throwIfAborted();
  };
  try {
    await verifySettings(task);
    let result: unknown;
    if (!record.remoteJobId) {
      const kind = await abortable(serviceKind(settings, signal), signal);
      await update("正在下载视频音频…");
      const blob = await download(source, signal);
      const body = new FormData();
      body.set("file", blob, blob.type.includes("webm") ? "audio.webm" : "audio.mp4");
      body.set("model", "whisper-1");
      await update("正在上传音频并转写…");
      // A settings event can be missed while this document is starting. Never
      // submit the downloaded audio until the background confirms the current settings.
      await verifySettings(task);
      if (kind === "local") {
        const job = await requestJson(task, "/api/jobs", { method: "POST", body }, 180000);
        signal.throwIfAborted();
        if (typeof job.id !== "string" || !/^[\w-]{1,128}$/.test(job.id)) throw new Error("服务未返回有效的转写任务 ID。");
        record.remoteJobId = job.id;
        await update("音频已上传，正在等待转写…");
      } else {
        body.set("response_format", "verbose_json");
        body.append("timestamp_granularities[]", "segment");
        result = await requestJson(task, "/v1/audio/transcriptions", { method: "POST", body }, 2 * 60 * 60 * 1000);
      }
    }
    if (record.remoteJobId) {
      const deadline = Date.now() + 2 * 60 * 60 * 1000;
      let failures = 0, completed = false;
      while (Date.now() < deadline) {
        let job;
        try {
          job = await requestJson(task, "/api/jobs/" + encodeURIComponent(record.remoteJobId));
          failures = 0;
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ServiceRequestError && [404, 410].includes(error.status)) {
            record.remoteJobId = undefined;
            throw new Error("上次转写任务已过期或被删除。请点击重试转写创建新任务。");
          }
          if (++failures >= 5) throw error;
          await update("转写服务暂时无法连接，正在恢复任务…");
          await wait(3000, signal);
          continue;
        }
        signal.throwIfAborted();
        if (job.status === "completed") {
          // A terminal result cannot improve by repeatedly querying the same ID.
          record.remoteJobId = undefined;
          result = job.result;
          completed = true;
          break;
        }
        if (["failed", "cancelled"].includes(job.status)) {
          record.remoteJobId = undefined;
          throw new Error("服务转写失败或已取消，请检查服务状态后手动重试。");
        }
        if (!["queued", "loading", "transcribing", "cancelling"].includes(job.status)) throw new Error("转写服务返回了未知的任务状态。");
        const progress = typeof job.progress === "number" && Number.isFinite(job.progress) ? Math.min(99, Math.max(0, Math.round(job.progress))) : 0;
        await update(job.status === "queued" ? "正在排队转写…" : "正在转写音频… " + progress + "%");
        await wait(2000, signal);
      }
      if (!completed) throw new Error("转写等待超时。点击重试可继续查询原任务，不会重复上传。");
    }
    signal.throwIfAborted();
    record.cues = transcriptionCues(result);
    if (!record.cues.length) throw new Error("未识别出语音字幕。可导入字幕，或手动重试。");
    record.status = "ready";
    record.message = "已使用转写字幕（已缓存）";
    record.remoteJobId = undefined;
    await update(record.message);
  } catch (error) {
    if (running.get(record.key) === task) {
      record.status = "error";
      record.cues = undefined;
      record.message = signal.aborted ? changedMessage : error instanceof Error ? error.message : "转写失败，请手动重试。";
      record.updatedAt = Date.now();
      await putTranscription(record).catch(() => {});
    }
  } finally {
    if (running.get(record.key) === task) running.delete(record.key);
  }
}

async function ensure(source: VideoSource, settings: TranscribeSettings, retry = false): Promise<Transcription> {
  const key = transcriptionKey(source);
  const active = running.get(key);
  if (active) {
    if (!active.controller.signal.aborted && sameSettings(active.settings, settings)) return active.record;
    cancel(active);
    // Serialize the old final write before a replacement task can own this key.
    await active.done;
    return ensure(source, settings, retry);
  }
  const existingStart = starting.get(key);
  if (existingStart) {
    await existingStart;
    return ensure(source, settings, retry);
  }
  const start = (async () => {
    const saved = await getTranscription(key);
    if (saved?.status === "ready") return saved;
    if (!settings.url) return { key, status: "disabled" as const, updatedAt: Date.now(), message: "未找到网页字幕。可配置转写服务，或导入字幕文件。" };
    if (saved?.status === "error" && !retry) return saved;
    if (saved?.status === "running" && (!saved.remoteJobId || saved.endpoint !== settings.url) && !retry) {
      const interrupted: Transcription = { ...saved, status: "error", message: "上次转写已中断或服务设置已变更。请检查服务中的任务后手动重试。" };
      await putTranscription(interrupted);
      return interrupted;
    }
    const record: Transcription = { key, status: "running", message: "正在连接转写服务…", updatedAt: Date.now(), endpoint: settings.url,
      remoteJobId: saved?.endpoint === settings.url ? saved.remoteJobId : undefined };
    await putTranscription(record);
    const task: Task = { record, settings: { ...settings }, controller: new AbortController(), done: Promise.resolve() };
    running.set(key, task);
    task.done = run(source, task);
    return record;
  })();
  starting.set(key, start);
  try { return await start; } finally { if (starting.get(key) === start) starting.delete(key); }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "transcriber" || sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (message.type === "settingsChanged") {
    for (const task of running.values()) if (!sameSettings(task.settings, message.settings)) cancel(task);
    respond({ ok: true });
    return false;
  }
  ensure(message.source, message.settings, message.retry)
    .then(data => respond({ ok: true, data }))
    .catch(() => respond({ ok: false, error: "无法读取或保存转写缓存，请检查存储空间。" }));
  return true;
});
