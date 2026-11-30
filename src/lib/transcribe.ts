import type { Cue, VideoSource } from "../types";
import { documentKey } from "./bookmarks";
import { normalizeCues, parseCaptions } from "./captions";
import { requireSecureServiceUrl, serviceRequestUrl } from "./service-security";

// Older saved settings have no model; an empty model preserves that default.
export type TranscribeSettings = { url: string; apiKey: string; model?: string; apiKeyRequired?: boolean };
export const settingsKey = "transcribeSettings:v1";
export const emptySettings: TranscribeSettings = { url: "", apiKey: "", model: "" };
export type TranscribeModels = { kind: "local" | "openai"; models: string[]; defaultModel?: string };
export const transcriptionModel = (settings: Pick<TranscribeSettings, "model">) => settings.model?.trim() || "whisper-1";
export type Transcription = {
  key: string;
  status: "disabled" | "running" | "ready" | "error";
  message: string;
  cues?: Cue[];
  updatedAt: number;
  endpoint?: string;
  model?: string;
  remoteJobId?: string;
  localJobId?: string;
  protocol?: "local" | "openai";
  originalCues?: Cue[];
  version?: "original" | "proofread";
  proofreadingAttempted?: boolean;
  proofreadingError?: string;
  refreshingCache?: boolean;
};

export function normalizeSettings(value: TranscribeSettings): TranscribeSettings {
  const raw = value.url.trim();
  if (!raw) return { ...emptySettings };
  if (value.apiKeyRequired && !value.apiKey.trim()) throw new Error("请重新填写 API key，或明确确认服务无需鉴权。");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("请输入完整的 http:// 或 https:// 服务地址。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("服务地址只支持 HTTP / HTTPS，不可包含用户名、密码、查询参数或片段。");
  // Chromium serializes '*' as '%2A', unlike Node's URL implementation.
  if (decodeURIComponent(url.hostname).includes("*")) throw new Error("请填写具体的服务主机，不支持通配地址。");
  requireSecureServiceUrl(url);
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1\/audio\/transcriptions$/, "").replace(/\/v1$/, "");
  const apiKey = value.apiKey.trim();
  if (/[\r\n]/.test(apiKey)) throw new Error("API key 不可包含换行。");
  const model = value.model?.trim() ?? "";
  if (/[\r\n]/.test(model)) throw new Error("模型 ID 不可包含换行。");
  return { url: url.href.replace(/\/$/, ""), apiKey, model, apiKeyRequired: !!apiKey };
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
  if (typeof value === "string") {
    try { return parseCaptions(value); }
    catch {
      // Parsers may embed private response fragments in their exception messages.
      throw new Error("服务返回的字幕格式无效，请检查带时间戳的字幕数据。");
    }
  }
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
  settings = normalizeSettings(settings);
  if (!settings.url) throw new Error("请先填写转写服务地址。");
  const target = serviceRequestUrl(settings.url, path);
  const headers = new Headers(init.headers);
  if (settings.apiKey) headers.set("Authorization", "Bearer " + settings.apiKey);
  let response: Response;
  try {
    response = await fetch(target, { ...init, headers, credentials: "omit", redirect: "error",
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

export async function readServiceJson(response: Response, signal?: AbortSignal, requestSignal?: AbortSignal) {
  try { return await response.json(); }
  catch {
    signal?.throwIfAborted();
    if (requestSignal?.aborted) throw new Error("读取转写服务响应超时，请稍后重试。");
    // Both service discovery and job responses can contain private text.
    throw new Error("转写服务未返回有效 JSON，请检查服务状态后重试。");
  }
}

async function serviceJson(settings: TranscribeSettings, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const request = new AbortController();
  const cancel = () => request.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 12000);
  try {
    const response = await serviceFetch(settings, path, { signal: request.signal });
    return await readServiceJson(response, signal, request.signal);
  }
  finally { clearTimeout(timeout); signal?.removeEventListener("abort", cancel); }
}

function modelIds(values: unknown): string[] {
  return Array.isArray(values) ? [...new Set(values.filter((id): id is string => typeof id === "string" && !!id.trim()).map(id => id.trim()))] : [];
}

async function inspectService(settings: TranscribeSettings, signal?: AbortSignal): Promise<TranscribeModels> {
  // Only a positively identified Local Transcribe instance gets the jobs protocol.
  const health = await serviceJson(settings, "/health", signal).catch(error => {
    if (signal?.aborted) throw error;
    return null;
  });
  if (signal?.aborted) throw new Error("转写已取消。");
  if (health?.service === "local-transcribe" && health.status === "ok") {
    const config = await serviceJson(settings, "/api/config", signal);
    return { kind: "local", models: modelIds(config?.models), defaultModel: typeof config?.default_model === "string" ? config.default_model : undefined };
  }
  // Model discovery is optional: transcription endpoints can work without a
  // model-list route or permission to access it. The upload probe tests the API.
  return { kind: "openai", models: [] };
}

export async function listTranscribeModels(settings: TranscribeSettings): Promise<TranscribeModels> {
  const info = await inspectService(settings);
  if (info.kind === "local") return info;
  const response = await serviceJson(settings, "/v1/models");
  return { ...info, models: modelIds(Array.isArray(response?.data) ? response.data.map((model: { id?: unknown } | null) => model?.id) : []) };
}

export async function serviceKind(settings: TranscribeSettings, signal?: AbortSignal): Promise<"local" | "openai"> {
  const info = await inspectService(settings, signal);
  const model = transcriptionModel(settings);
  if (info.kind === "local" && info.models.length && model !== "whisper-1" && !info.models.includes(model))
    throw new Error("此 Local Transcribe 服务不支持所填模型，请读取模型列表后重新选择。");
  return info.kind;
}

export async function testTranscribeService(settings: TranscribeSettings) {
  const kind = await serviceKind(settings);
  const probe = new FormData();
  probe.set("model", transcriptionModel(settings));
  if (kind === "openai") {
    probe.set("response_format", "verbose_json");
    probe.append("timestamp_granularities[]", "segment");
  }
  // GET can omit Origin in an extension while POST includes it. Probe the actual
  // upload route with a deliberately missing required file: no audio/job is sent.
  const response = await serviceFetch(settings, kind === "local" ? "/api/jobs" : "/v1/audio/transcriptions",
    { method: "POST", body: probe }, [400, 422]);
  const body = await response.json().catch(() => null);
  const missingFile = Array.isArray(body?.detail) && body.detail.length > 0 && body.detail.every((error: { type?: string; loc?: unknown[] } | null) =>
    error?.type === "missing" && Array.isArray(error.loc) && error.loc.includes("file"));
  const compatibleMissingFile = response.status === 400 && typeof body?.error?.message === "string" &&
    /\bfile\b/i.test(body.error.message) && /required|missing|provide/i.test(body.error.message);
  if (!([400, 422].includes(response.status) && (missingFile || compatibleMissingFile)))
    throw new Error("服务可连接，但未能验证音频上传接口。请检查模型 ID、时间戳格式与 API 兼容性。");
  return kind;
}
