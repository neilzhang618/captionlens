export const isExtension =
  typeof chrome !== "undefined" && !!chrome.runtime?.id;
export async function send<T>(message: unknown): Promise<T> {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok)
    throw new Error(reply?.error || "扩展连接失败，请重新打开侧栏。");
  return reply.data as T;
}
export async function readLocal<T>(key: string, fallback: T): Promise<T> {
  if (isExtension && (key === "transcribeSettings:v1" || key === "aiSettings:v1"))
    return send<T>({ type: "readConnection", key });
  if (isExtension)
    return (await chrome.storage.local.get(key))[key] ?? fallback;
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export async function writeLocal(key: string, value: unknown): Promise<void> {
  if (isExtension && (key === "transcribeSettings:v1" || key === "aiSettings:v1")) {
    await send({ type: "saveConnection", key, settings: value });
    return;
  }
  if (isExtension) await chrome.storage.local.set({ [key]: value });
  else localStorage.setItem(key, JSON.stringify(value));
}
export function download(text: string, name: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/plain;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
