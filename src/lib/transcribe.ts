import type { Cue, VideoSource } from "../types";
import { documentKey } from "./bookmarks";
import { normalizeCues, parseCaptions } from "./captions";

export type TranscribeSettings = { url: string; apiKey: string };
export const settingsKey = "transcribeSettings:v1";
export const emptySettings: TranscribeSettings = { url: "", apiKey: "" };
export type Transcription = {
  key: string;
  status: "disabled" | "running" | "ready" | "error";
  message: string;
  cues?: Cue[];
  updatedAt: number;
  endpoint?: string;
  remoteJobId?: string;
};

export function normalizeSettings(value: TranscribeSettings): TranscribeSettings {
  const raw = value.url.trim();
  if (!raw) return { ...emptySettings };
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("请输入完整的 http:// 或 https:// 服务地址。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("服务地址只支持 HTTP / HTTPS，不可包含用户名、密码、查询参数或片段。");
  // Chromium serializes '*' as '%2A', unlike Node's URL implementation.
  if (decodeURIComponent(url.hostname).includes("*")) throw new Error("请填写具体的服务主机，不支持通配地址。");
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1\/audio\/transcriptions$/, "").replace(/\/v1$/, "");
  const apiKey = value.apiKey.trim();
  if (/[\r\n]/.test(apiKey)) throw new Error("API key 不可包含换行。");
  return { url: url.href.replace(/\/$/, ""), apiKey };
}

// Match patterns omit ports by Chrome's specification. Only this hostname is requested.
export function serviceOrigin(url: string) {
  const u = new URL(normalizeSettings({ url, apiKey: "" }).url);
  return u.protocol + "//" + u.hostname + "/*";
}
export function transcriptionKey(source: VideoSource) {
  if (source.mediaIdentity) return "transcript:v2:" + JSON.stringify([
    source.mediaIdentity, source.mediaIdentity.startsWith("media:") ? source.pageUrl : "",
  ]);
  return "transcript:v1:" + documentKey({ ...source, frameId: 0 });
}
export function transcriptionCues(value: unknown): Cue[] {
  if (typeof value === "string") return parseCaptions(value);
  const data = value as { segments?: unknown[] } | null;
  if (!Array.isArray(data?.segments)) throw new Error("服务未返回带时间戳的 segments 字幕。");
  const cues = normalizeCues(data.segments.flatMap(item => {
    const row = item as Partial<Cue> | null;
    return row && typeof row.start === "number" && typeof row.end === "number" && typeof row.text === "string"
      ? [{ start: row.start, end: row.end, text: row.text }] : [];
  }));
  if (!cues.length) throw new Error("未识别出带时间戳的语音字幕。可导入字幕，或手动重试。");
  return cues;
}

export class ServiceRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "ServiceRequestError"; }
}

export async function serviceFetch(settings: TranscribeSettings, path: string, init: RequestInit = {}, expectedStatuses: number[] = []) {
  const headers = new Headers(init.headers);
  if (settings.apiKey) headers.set("Authorization", "Bearer " + settings.apiKey);
  let response: Response;
  try {
    response = await fetch(settings.url + path, { ...init, headers, credentials: "omit", redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(12000) });
  } catch {
    throw new Error("无法连接转写服务，请检查地址、网络、访问权限和服务是否运行。");
  }
  if (!response.ok && !expectedStatuses.includes(response.status)) {
    if (response.status === 401) throw new ServiceRequestError("转写服务要求身份验证，请检查 API key（HTTP 401）。", response.status);
    if (response.status === 403) {
      // Classify known policy errors, but never echo response bodies / credentials.
      const body = await response.json().catch(() => null);
      if (typeof body?.detail === "string" && /origin.*not allowed/i.test(body.detail)) {
        const origin = typeof chrome !== "undefined" && chrome.runtime?.id ? chrome.runtime.getURL("").replace(/\/$/, "") : "当前扩展来源";
        throw new ServiceRequestError("转写服务未允许扩展来源（Origin），并非 API key 错误。请在服务启动参数中添加 --allow-origin " + origin + " 后重试。", response.status);
      }
      throw new ServiceRequestError("转写服务拒绝了此请求（HTTP 403），请检查服务的来源白名单或访问策略。", response.status);
    }
    if (response.status === 413) throw new ServiceRequestError("音频超过转写服务的上传大小限制。", response.status);
    throw new ServiceRequestError("转写服务请求失败（HTTP " + response.status + "）。", response.status);
  }
  return response;
}

export async function serviceKind(settings: TranscribeSettings, signal?: AbortSignal): Promise<"local" | "openai"> {
  const read = async (path: string) => {
    signal?.throwIfAborted();
    const request = new AbortController();
    const cancel = () => request.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, 12000);
    try { return await serviceFetch(settings, path, { signal: request.signal }).then(r => r.json()); }
    finally { clearTimeout(timeout); signal?.removeEventListener("abort", cancel); }
  };
  // Only a positively identified Local Transcribe instance gets the jobs protocol.
  const health = await read("/health").catch(error => {
    if (signal?.aborted) throw error;
    return null;
  });
  if (signal?.aborted) throw new Error("转写已取消。");
  if (health?.service === "local-transcribe" && health.status === "ok") {
    await read("/api/config");
    return "local";
  }
  const models = await read("/v1/models");
  if (!Array.isArray(models?.data)) throw new Error("地址未返回兼容的模型列表，请填写转写 API 的服务地址。");
  if (!models.data.some((model: { id?: string } | null) => model?.id === "whisper-1"))
    throw new Error("服务未提供 whisper-1 模型。请使用 Local Transcribe 或兼容 Whisper 的转写服务。");
  return "openai";
}

export async function testTranscribeService(settings: TranscribeSettings) {
  const kind = await serviceKind(settings);
  const probe = new FormData();
  probe.set("model", "whisper-1");
  if (kind === "openai") {
    probe.set("response_format", "verbose_json");
    probe.append("timestamp_granularities[]", "segment");
  }
  // GET can omit Origin in an extension while POST includes it. Probe the actual
  // upload route with a deliberately missing required file: no audio/job is sent.
  const response = await serviceFetch(settings, kind === "local" ? "/api/jobs" : "/v1/audio/transcriptions",
    { method: "POST", body: probe }, [400, 422]);
  const body = await response.json().catch(() => null);
  const missingFile = Array.isArray(body?.detail) && body.detail.some((error: { type?: string; loc?: unknown[] } | null) =>
    error?.type === "missing" && Array.isArray(error.loc) && error.loc.includes("file"));
  const compatibleMissingFile = response.status === 400 && typeof body?.error?.message === "string" &&
    /\bfile\b/i.test(body.error.message) && /required|missing|provide/i.test(body.error.message);
  if (!([400, 422].includes(response.status) && (missingFile || compatibleMissingFile)))
    throw new Error("服务可连接，但未能验证音频上传接口。请检查 API 兼容性与服务日志。");
  return kind;
}
