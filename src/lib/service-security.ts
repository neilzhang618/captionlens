export function requireSecureServiceUrl(url: URL) {
  if (url.username || url.password || url.search || url.hash || decodeURIComponent(url.hostname).includes("*"))
    throw new Error("服务地址不可包含账号、查询参数、片段或通配符。");
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error("远程服务必须使用 HTTPS，以保护 API key、音频和字幕；HTTP 仅允许 localhost、127.0.0.0/8 或 [::1] 回环地址。");
}

export function serviceRequestUrl(base: string, path: string): string {
  const invalidPath = () => new Error("服务请求路径无效，必须使用指定服务内的绝对路径。");
  if (!path.startsWith("/") || path.startsWith("//") || /[\\?#\s\u0000-\u001f\u007f]/.test(path))
    throw invalidPath();
  for (const segment of path.split("/")) {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { throw invalidPath(); }
    if (decoded === "." || decoded === ".." || /[\\/\u0000-\u001f\u007f]/.test(decoded))
      throw invalidPath();
  }
  const service = new URL(base);
  requireSecureServiceUrl(service);
  const target = new URL(base + path);
  requireSecureServiceUrl(target);
  const prefix = service.pathname.replace(/\/+$/, "") + "/";
  if (target.origin !== service.origin || !target.pathname.startsWith(prefix)) throw invalidPath();
  return target.href;
}
