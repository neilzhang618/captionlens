import "./summarizer";
import type { VideoSource } from "../types";
import type { AudioReply, AudioRequest } from "./audio";
import { getTranscription, putTranscription } from "../lib/transcribe-db";
import { findCachedLocalJob, proofreadLocalJob, type LocalJob } from "../lib/local-proofreading";
import { ServiceRequestError, readServiceJson, serviceFetch, serviceKind, transcriptionCues, transcriptionKey, transcriptionModel, type Transcription, type TranscribeSettings } from "../lib/transcribe";

type Task = {
  record: Transcription;
  settings: TranscribeSettings;
  controller: AbortController;
  done: Promise<void>;
  cached?: Transcription;
};
const running = new Map<string, Task>();
// Keep terminal replies available when IndexedDB cannot replace a running snapshot.
const unsavedRecords = new Map<string, Transcription>();
const starting = new Map<string, { promise: Promise<Transcription>; settings: TranscribeSettings; regenerate: boolean; refresh: boolean }>();
const changedMessage = "转写服务设置已变更，旧任务已停止。请使用当前设置重试转写。";
const sameSettings = (a: TranscribeSettings, b: TranscribeSettings) => a.url === b.url && a.apiKey === b.apiKey && transcriptionModel(a) === transcriptionModel(b);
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
  if (!reply?.ok) throw new Error(reply?.error || "无法核验当前转写设置，请重新读取字幕。");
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
    const response = await abortable(serviceFetch(task.settings, path, { ...init, signal: request.signal }), signal);
    return await abortable(readServiceJson(response, signal, request.signal), signal);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", aborted);
  }
}

async function run(source: VideoSource, task: Task) {
  const { settings, controller } = task;
  let record = task.record;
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
    let localJob: LocalJob | undefined;
    if (task.cached) {
      const cached = await findCachedLocalJob(task.cached, (path, init) => requestJson(task, path, init, 5000));
      signal.throwIfAborted();
      if (!cached) {
        Object.assign(record, task.cached);
        record.refreshingCache = false;
        await update(record.message);
        return;
      }
      record.localJobId = cached.id;
      record.protocol = "local";
      localJob = cached.job;
      result = localJob.result;
    } else if (!record.remoteJobId) {
      const kind = await abortable(serviceKind(settings, signal), signal);
      record.protocol = kind;
      await update("正在下载视频音频…");
      const blob = await download(source, signal);
      const body = new FormData();
      body.set("file", blob, blob.type.includes("webm") ? "audio.webm" : "audio.mp4");
      body.set("model", transcriptionModel(settings));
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
          const completedId = record.remoteJobId;
          record.remoteJobId = undefined;
          transcriptionCues(job.result);
          record.localJobId = completedId;
          record.protocol = "local";
          localJob = job;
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
    record.originalCues = transcriptionCues(result);
    // Sync progress may be persisted and resumed after a browser restart.
    // Keep the last successful version until its replacement is available.
    if (!task.cached) {
      record.cues = record.originalCues;
      record.version = "original";
    }
    record.proofreadingError = undefined;
    if (localJob && record.localJobId) {
      await update("转写完成，正在检查 AI 校对…");
      try {
        await proofreadLocalJob(record.localJobId, localJob, record, {
          request: (path, init) => requestJson(task, path, init), update,
          verify: () => verifySettings(task), wait: () => wait(2000, signal), signal,
        });
      } catch (error) {
        signal.throwIfAborted();
        record.proofreadingError = error instanceof Error ? error.message : "AI 校对失败，已保留原始转写。";
        if (task.cached?.version === "proofread") {
          record.cues = task.cached.cues;
          record.version = "proofread";
        }
      }
    }
    await verifySettings(task);
    record.status = "ready";
    record.refreshingCache = false;
    record.message = record.version === "proofread" ? "已使用 AI 校对字幕（已缓存）" : "已使用原始转写字幕（已缓存）";
    record.remoteJobId = undefined;
    await update(record.message);
  } catch (error) {
    if (running.get(record.key) === task) {
      if (task.cached) {
        const proofreadingAttempted = record.proofreadingAttempted || task.cached.proofreadingAttempted;
        // Replace the snapshot entirely: Object.assign leaves newly added large fields behind.
        record = { ...task.cached, localJobId: record.localJobId ?? task.cached.localJobId,
          proofreadingAttempted, refreshingCache: false,
          proofreadingError: "暂时无法同步 AI 校对结果，当前显示已缓存字幕。" };
        task.record = record;
        await saveTerminal(record);
        return;
      }
      record.status = "error";
      // Keep the last successful transcript available if regeneration fails.
      record.message = signal.aborted ? changedMessage : error instanceof Error ? error.message : "转写失败，请手动重试。";
      record.updatedAt = Date.now();
      await saveTerminal(record);
    }
  } finally {
    if (running.get(record.key) === task) running.delete(record.key);
  }
}

async function saveTerminal(record: Transcription) {
  try {
    await putTranscription(record);
    unsavedRecords.delete(record.key);
  } catch {
    record.proofreadingError = "字幕缓存保存失败，已暂时保留字幕。请释放存储空间后重新打开字幕栏。";
    unsavedRecords.set(record.key, record);
  }
}

async function ensure(source: VideoSource, settings: TranscribeSettings, retry = false, regenerate = false, refresh = false): Promise<Transcription> {
  const key = transcriptionKey(source);
  const active = running.get(key);
  if (active) {
    if (!active.controller.signal.aborted && sameSettings(active.settings, settings) && !(regenerate && active.cached)) return active.record;
    cancel(active);
    // Serialize the old final write before a replacement task can own this key.
    await active.done;
    return ensure(source, settings, retry, regenerate, refresh);
  }
  const existingStart = starting.get(key);
  if (existingStart) {
    await existingStart.promise;
    // Concurrent confirmations share a regeneration even if it completes
    // before this waiter resumes. A normal cache read must not consume one.
    const joined = existingStart.regenerate && sameSettings(existingStart.settings, settings);
    const refreshed = (existingStart.refresh || existingStart.regenerate) && sameSettings(existingStart.settings, settings);
    return ensure(source, settings, retry, regenerate && !joined, refresh && !refreshed);
  }
  const start = (async () => {
    let saved = unsavedRecords.get(key) ?? await getTranscription(key);
    if (saved?.status === "running" && saved.refreshingCache && saved.cues?.length) {
      saved = { ...saved, status: "ready", refreshingCache: false, message: "已使用缓存字幕" };
      refresh = true;
    }
    const cached = saved?.status === "ready" && !regenerate ? saved : undefined;
    if (cached && (!refresh || !settings.url || cached.endpoint !== settings.url || cached.protocol === "openai")) return cached;
    if (!regenerate && saved?.status === "error" && saved.cues?.length && !retry) return saved;
    if (!settings.url) return { key, status: "disabled" as const, updatedAt: Date.now(), message: regenerate ? "请先配置转写服务，再重新生成字幕。" : "未找到网页字幕。可配置转写服务，或导入字幕文件。" };
    if (saved?.status === "error" && !retry && !regenerate) return saved;
    const sameJobSettings = saved?.endpoint === settings.url && transcriptionModel(saved) === transcriptionModel(settings);
    if (saved?.status === "running" && ((!saved.remoteJobId && !saved.localJobId) || !sameJobSettings) && !retry && !regenerate) {
      const interrupted: Transcription = { ...saved, status: "error", message: "上次转写已中断或服务设置已变更。请检查服务中的任务后手动重试。" };
      await putTranscription(interrupted);
      return interrupted;
    }
    const remoteJobId = !cached && sameJobSettings && !regenerate ? saved?.remoteJobId ?? saved?.localJobId : undefined;
    const record: Transcription = { ...cached, key, status: "running", message: cached ? "正在同步 AI 校对结果…" : "正在连接转写服务…", updatedAt: Date.now(), endpoint: settings.url,
      model: cached?.model ?? transcriptionModel(settings), cues: saved?.cues, refreshingCache: !!cached,
      proofreadingAttempted: !regenerate && (cached || remoteJobId) ? saved?.proofreadingAttempted : undefined, remoteJobId };
    await putTranscription(record);
    unsavedRecords.delete(key);
    const task: Task = { record, settings: { ...settings }, controller: new AbortController(), done: Promise.resolve(), cached };
    running.set(key, task);
    task.done = run(source, task);
    return record;
  })();
  starting.set(key, { promise: start, settings: { ...settings }, regenerate, refresh });
  try { return await start; } finally { if (starting.get(key)?.promise === start) starting.delete(key); }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "transcriber" || sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (message.type === "settingsChanged") {
    for (const task of running.values()) if (!sameSettings(task.settings, message.settings)) cancel(task);
    respond({ ok: true });
    return false;
  }
  ensure(message.source, message.settings, message.retry, message.regenerate, message.refresh)
    .then(data => respond({ ok: true, data }))
    .catch(() => respond({ ok: false, error: "无法读取或保存转写缓存，请检查存储空间。" }));
  return true;
});
