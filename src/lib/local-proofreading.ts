import type { Cue } from "../types";
import { ServiceRequestError, transcriptionCues, type Transcription } from "./transcribe";

export type LocalJob = {
  id?: string;
  status?: string;
  result?: unknown;
  proofreading?: { status?: string; progress?: number; result?: unknown };
};
type Request = (path: string, init?: RequestInit) => Promise<any>;
const jobPath = (id: string) => "/api/jobs/" + encodeURIComponent(id);
const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,128}$/.test(id);
const sameCues = (a: Cue[], b: Cue[]) => a.length === b.length && a.every((cue, i) =>
  cue.start === b[i].start && cue.end === b[i].end && cue.text === b[i].text);

export function originalMatches(record: Transcription, job: LocalJob) {
  try { return sameCues(record.originalCues ?? record.cues ?? [], transcriptionCues(job.result)); }
  catch { return false; }
}

// Old caches discarded their job ID. Recover only an unambiguous exact match;
// never infer media identity from the generic uploaded filename or job order.
export async function findCachedLocalJob(record: Transcription, request: Request): Promise<{ id: string; job: LocalJob } | undefined> {
  if (record.localJobId) {
    const job = await request(jobPath(record.localJobId)) as LocalJob;
    return job.status === "completed" && originalMatches(record, job) ? { id: record.localJobId, job } : undefined;
  }
  if (record.protocol === "openai") return;
  const health = await request("/health");
  if (health?.service !== "local-transcribe" || health.status !== "ok") return;
  const listing = await request("/api/jobs");
  if (!Array.isArray(listing?.jobs)) return;
  const candidates = listing.jobs.filter((job: LocalJob) => job?.status === "completed" && validId(job.id));
  // Keep migration bounded; refusing to guess leaves the existing cache intact.
  if (candidates.length > 100) return;
  const deadline = Date.now() + 15000;
  let match: { id: string; job: LocalJob } | undefined;
  for (const candidate of candidates) {
    if (Date.now() >= deadline) return;
    let job: LocalJob;
    try { job = await request(jobPath(candidate.id)); }
    catch (error) {
      if (error instanceof ServiceRequestError && [404, 410].includes(error.status)) continue;
      throw error;
    }
    if (job.status !== "completed" || !originalMatches(record, job)) continue;
    if (match) return;
    match = { id: candidate.id, job };
  }
  return match;
}

export async function proofreadLocalJob(id: string, initial: LocalJob, record: Transcription, options: {
  request: Request;
  update: (message: string) => Promise<void>;
  verify: () => Promise<void>;
  wait: () => Promise<void>;
  signal: AbortSignal;
}) {
  const { request, update, verify, wait, signal } = options;
  let job = initial;
  if (!job.proofreading?.status && !job.proofreading?.result) {
    const config = await request("/api/proofreading/settings");
    if (!config?.configured) throw new Error("Local Transcribe 尚未配置 AI 校对，当前显示原始转写。请在转写服务中保存校对设置后重新打开字幕栏。");
    if (record.proofreadingAttempted) throw new Error("上次校对请求未确认，请在 Local Transcribe 中检查或重试校对，再重新打开字幕栏同步结果。");
    await verify();
    signal.throwIfAborted();
    // Persist before POST so a lost response or offscreen restart cannot submit twice.
    record.proofreadingAttempted = true;
    await update("转写完成，正在启动 AI 校对…");
    try { job = await request(jobPath(id) + "/proofread", { method: "POST" }); }
    catch (error) {
      if (!(error instanceof ServiceRequestError) || error.status !== 409) throw error;
      job = await request(jobPath(id));
    }
  }
  const deadline = Date.now() + 31 * 60 * 1000;
  while (["queued", "running"].includes(job.proofreading?.status ?? "")) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("AI 校对等待超时，已保留原始转写。稍后重新打开字幕栏可同步结果。");
    const progress = job.proofreading?.progress;
    await update(job.proofreading?.status === "queued" ? "AI 校对排队中…" :
      "正在 AI 校对并转换简体中文…" + (typeof progress === "number" && Number.isFinite(progress) ? " " + Math.min(100, Math.max(0, Math.round(progress))) + "%" : ""));
    await wait();
    job = await request(jobPath(id));
  }
  signal.throwIfAborted();
  const proof = job.proofreading;
  if (!proof?.result) throw new Error("AI 校对未完成，已保留原始转写。请在 Local Transcribe 中检查或重试校对，再重新打开字幕栏同步结果。");
  const cues = transcriptionCues(proof.result);
  const original = record.originalCues ?? transcriptionCues(initial.result);
  if (cues.length !== original.length || cues.some((cue, i) => cue.start !== original[i].start || cue.end !== original[i].end))
    throw new Error("AI 校对结果的字幕片段或时间戳不匹配，已保留原始转写。");
  await verify();
  signal.throwIfAborted();
  record.cues = cues;
  record.version = "proofread";
  record.proofreadingError = proof.status === "failed" ? "最近一次校对失败，当前显示上次成功的校对结果。" : undefined;
}
