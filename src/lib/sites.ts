export function isAutoVideoPage(href: string): boolean {
  const url = new URL(href);
  if (url.protocol !== "https:") return false;
  if (["www.bilibili.com", "bilibili.com"].includes(url.hostname))
    return /^\/video\/(BV\w+|av\d+)(?:\/|$)/.test(url.pathname);
  return ["www.youtube.com", "m.youtube.com", "youtube.com"].includes(url.hostname) &&
    url.pathname === "/watch" && !!url.searchParams.get("v");
}
