// Canonicalize only known video identities; arbitrary sites retain their query
// parameters and non-time fragments so links cannot target a different video.
export function summaryVideoUrl(value?: string): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
  if (["www.youtube.com", "m.youtube.com", "youtube.com", "youtu.be"].includes(url.hostname)) {
    const id = url.hostname === "youtu.be" ? url.pathname.slice(1) :
      url.searchParams.get("v") ?? url.pathname.match(/^\/(?:embed|shorts)\/([^/]+)/)?.[1];
    if (id && /^[\w-]+$/.test(id)) return "https://www.youtube.com/watch?v=" + id;
  }
  if (["www.bilibili.com", "bilibili.com"].includes(url.hostname)) {
    const id = url.pathname.match(/^\/video\/(BV\w+|av\d+)(?:\/|$)/)?.[1];
    if (id) {
      const part = Number(url.searchParams.get("p")) || 1;
      if (!Number.isInteger(part) || part < 1) return undefined;
      return "https://www.bilibili.com/video/" + id + "/" + (part > 1 ? "?p=" + part : "");
    }
  }
  for (const key of ["t", "start", "time_continue"]) url.searchParams.delete(key);
  if (url.hash.startsWith("#t=")) url.hash = "";
  url.searchParams.sort();
  // Markdown link destinations cannot contain unbalanced literal parentheses.
  // Canonicalize them here too so generated links still match the source URL.
  return url.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

export function summaryTimeLink(time: number, videoUrl?: string): string {
  const base = summaryVideoUrl(videoUrl);
  if (!base) return "#t=" + time;
  const url = new URL(base);
  url.searchParams.set("t", String(time) + (url.hostname === "www.youtube.com" ? "s" : ""));
  return url.href;
}

function seconds(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?s?$/.test(value)) return Number(value.replace(/s$/, ""));
  const units = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/);
  if (units && units.slice(1).some(Boolean)) return Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0);
  if (/^\d+:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(value)) {
    const parts = value.split(":").map(Number);
    if (parts.slice(1).some(part => part >= 60)) return undefined;
    return parts.reduce((total, part) => total * 60 + part, 0);
  }
  return undefined;
}

export type SummaryLink = { kind: "video"; time: number } | { kind: "external"; href: string } | { kind: "invalid" };
export function resolveSummaryLink(href: string | undefined, videoUrl: string | undefined, maxTime: number): SummaryLink {
  if (!href) return { kind: "invalid" };
  let time: number | undefined;
  if (href.startsWith("#t=")) time = seconds(href.slice(3));
  else {
    let url: URL;
    try { url = new URL(href); } catch { return { kind: "invalid" }; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return { kind: "invalid" };
    const current = summaryVideoUrl(videoUrl);
    if (!current || summaryVideoUrl(href) !== current) return { kind: "external", href: url.href };
    time = seconds(url.searchParams.get("t") ?? url.searchParams.get("start") ?? url.searchParams.get("time_continue") ??
      (url.hash.startsWith("#t=") ? url.hash.slice(3) : null));
    if (time === undefined && !url.searchParams.has("t") && !url.searchParams.has("start") && !url.searchParams.has("time_continue") && !url.hash.startsWith("#t="))
      return { kind: "external", href: url.href };
  }
  return time !== undefined && Number.isFinite(time) && time >= 0 && time <= maxTime
    ? { kind: "video", time } : { kind: "invalid" };
}
