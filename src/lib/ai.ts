import { requireSecureServiceUrl, serviceRequestUrl } from "./service-security";

export type AISettings = { url: string; apiKey: string; model: string; apiKeyRequired?: boolean };
export const aiSettingsKey = "aiSettings:v1";
export const emptyAISettings: AISettings = { url: "", apiKey: "", model: "" };

export function normalizeAISettings(value: AISettings): AISettings {
  if (!value.url.trim()) return { ...emptyAISettings };
  if (value.apiKeyRequired && !value.apiKey.trim()) throw new Error("请重新填写 API key，或明确确认服务无需鉴权。");
  let url: URL;
  try { url = new URL(value.url.trim()); } catch { throw new Error("请输入完整的 HTTP / HTTPS AI 服务地址。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    decodeURIComponent(url.hostname).includes("*"))
    throw new Error("AI 服务地址不可包含账号、查询参数、片段或通配符。");
  requireSecureServiceUrl(url);
  const rawPath = url.pathname.replace(/\/+$/, "");
  let path = rawPath.replace(/\/chat\/completions$/, "");
  if (!path && !rawPath) path = "/v1";
  // Keep a root endpoint explicit, otherwise saving and normalizing again
  // would confuse it with a bare domain (which defaults to /v1).
  url.pathname = path || "/chat/completions";
  const apiKey = value.apiKey.trim();
  const model = value.model.trim();
  if (/[\r\n]/.test(apiKey) || /[\r\n]/.test(model)) throw new Error("API key 和模型名称不可包含换行。");
  return { url: url.href.replace(/\/$/, ""), apiKey, model, apiKeyRequired: !!apiKey };
}

export function aiServiceOrigin(url: string) {
  const parsed = new URL(normalizeAISettings({ url, apiKey: "", model: "" }).url);
  return parsed.protocol + "//" + parsed.hostname + "/*";
}

export function requireAISettings(settings: AISettings) {
  if (!settings.url || !settings.model) throw new Error("请先在扩展选项中配置 AI 服务地址和模型。");
}

export function sameAISettings(a: AISettings, b: AISettings) {
  return a.url === b.url && a.apiKey === b.apiKey && a.model === b.model;
}

export async function aiFetch(settings: AISettings, path: string, init: RequestInit = {}) {
  settings = normalizeAISettings(settings);
  if (!settings.url) throw new Error("请先填写 AI 服务地址。");
  const target = serviceRequestUrl(settings.url.replace(/\/chat\/completions$/, ""), path);
  const headers = new Headers(init.headers);
  if (settings.apiKey) headers.set("Authorization", "Bearer " + settings.apiKey);
  let response: Response;
  try {
    response = await fetch(target, { ...init, headers, credentials: "omit", redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(12000) });
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    throw new Error("无法连接 AI 服务，请检查地址、网络和访问权限。");
  }
  if (!response.ok) {
    if (response.status === 401) throw new Error("AI 服务鉴权失败，请检查 API key（HTTP 401）。");
    if (response.status === 403) throw new Error("AI 服务拒绝访问，请检查权限或来源白名单（HTTP 403）。");
    if (response.status === 429) throw new Error("AI 服务额度不足或请求过于频繁，请稍后重试（HTTP 429）。");
    if ([400, 413].includes(response.status)) throw new Error("AI 请求被拒绝，请检查模型、接口兼容性或字幕是否超出模型上下文（HTTP " + response.status + "）。");
    throw new Error("AI 请求失败（HTTP " + response.status + "），请检查服务地址和模型。");
  }
  // Never surface remote error bodies: they may contain credentials or prompts.
  try { return await response.json(); } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    throw new Error("AI 服务未返回有效 JSON，请检查兼容接口地址。");
  }
}

export async function listAIModels(settings: AISettings): Promise<string[]> {
  const data = await aiFetch(settings, "/models");
  if (!Array.isArray(data?.data)) throw new Error("服务未返回模型列表，可手动填写模型 ID。");
  return [...new Set<string>(data.data.flatMap((item: { id?: unknown } | null) =>
    typeof item?.id === "string" && item.id.trim() ? [item.id] : []))].sort();
}

export type AIMessage = { role: "system" | "user"; content: string };
export async function chatCompletion(settings: AISettings, messages: AIMessage[], signal: AbortSignal): Promise<string> {
  requireAISettings(settings);
  const data = await aiFetch(settings, "/chat/completions", {
    method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: settings.model, messages, stream: false }),
  });
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("模型输出被截断，请使用输出容量更大的模型后重试。");
  if (typeof choice?.message?.content !== "string" || !choice.message.content.trim())
    throw new Error("模型未返回文本，请检查模型是否支持 Chat Completions。");
  return choice.message.content;
}
