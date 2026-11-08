import type { Cue } from "../types";
export function plainText(value: string): string {
  return value
    .replace(/<[^>]*>/g, "")
    .replace(
      /&(?:amp|lt|gt|quot|apos|nbsp);|&#(?:x[0-9a-f]+|[0-9]+);/gi,
      (token) => {
        const entities: Record<string, string> = {
          "&amp;": "&",
          "&lt;": "<",
          "&gt;": ">",
          "&quot;": '"',
          "&apos;": "'",
          "&nbsp;": " ",
        };
        if (entities[token.toLowerCase()]) return entities[token.toLowerCase()];
        const hex = token[2].toLowerCase() === "x";
        const n = parseInt(token.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
        return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : token;
      },
    )
    .trim();
}
export function normalizeCues(values: Cue[]): Cue[] {
  const seen = new Set<string>();
  return values
    .filter(
      (c) =>
        Number.isFinite(c.start) &&
        Number.isFinite(c.end) &&
        c.start >= 0 &&
        c.end > c.start &&
        typeof c.text === "string",
    )
    .map((c) => ({ ...c, text: plainText(c.text) }))
    .filter((c) => {
      const key = c.start + "|" + c.end + "|" + c.text;
      if (!c.text || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
}
function parseTime(value: string): number {
  const parts = value.replace(",", ".").split(":").map(Number);
  if (
    parts.length < 2 ||
    parts.length > 3 ||
    parts.some((p) => !Number.isFinite(p) || p < 0) ||
    parts.at(-1)! >= 60 ||
    (parts.length === 3 && parts[1] >= 60)
  )
    return NaN;
  return parts.reduce((total, part) => total * 60 + part, 0);
}
export function parseCaptions(input: string): Cue[] {
  if (input.length > 10_000_000)
    throw new Error("字幕文件过大，请选择 10 MB 以内的文件。");
  const text = input
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  let cues: Cue[] = [];
  if (/^[\[{]/.test(text)) {
    const data = JSON.parse(text);
    const rows = Array.isArray(data)
      ? data
      : (data.body ?? data.events ?? data.cues);
    if (!Array.isArray(rows)) throw new Error("不支持的 JSON 字幕格式。");
    cues = rows.map((row) => ({
      start: Number(row.start ?? row.from ?? row.tStartMs / 1000),
      end: Number(row.end ?? row.to ?? (row.tStartMs + row.dDurationMs) / 1000),
      text:
        row.text ??
        row.content ??
        row.segs?.map((s: { utf8: string }) => s.utf8 ?? "").join("") ??
        "",
    }));
  } else {
    for (const block of text.split(/\n\s*\n/)) {
      if (/^(WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
      const lines = block.split("\n");
      const i = lines.findIndex((line) => line.includes("-->"));
      if (i < 0) continue;
      const match = lines[i].match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!match) continue;
      cues.push({
        start: parseTime(match[1]),
        end: parseTime(match[2]),
        text: lines.slice(i + 1).join("\n"),
      });
    }
  }
  const result = normalizeCues(cues);
  if (!result.length)
    throw new Error("未找到有效字幕。支持 SRT、WebVTT 和字幕 JSON。");
  return result;
}
export function clock(time: number): string {
  const seconds = Math.max(0, Math.floor(Number.isFinite(time) ? time : 0));
  const m = Math.floor(seconds / 60) % 60,
    h = Math.floor(seconds / 3600);
  return (
    (h ? h + ":" : "") +
    String(m).padStart(2, "0") +
    ":" +
    String(seconds % 60).padStart(2, "0")
  );
}
function timestamp(time: number, separator: string): string {
  const ms = Math.max(0, Math.round(time * 1000));
  return (
    String(Math.floor(ms / 3600000)).padStart(2, "0") +
    ":" +
    String(Math.floor(ms / 60000) % 60).padStart(2, "0") +
    ":" +
    String(Math.floor(ms / 1000) % 60).padStart(2, "0") +
    separator +
    String(ms % 1000).padStart(3, "0")
  );
}
export function exportCaptions(
  cues: Cue[],
  format: "srt" | "vtt" | "txt",
): string {
  if (format === "txt") return cues.map((c) => c.text).join("\n");
  return (
    (format === "vtt" ? "WEBVTT\n\n" : "") +
    cues
      .map(
        (c, i) =>
          (format === "srt" ? i + 1 + "\n" : "") +
          timestamp(c.start, format === "srt" ? "," : ".") +
          " --> " +
          timestamp(c.end, format === "srt" ? "," : ".") +
          "\n" +
          c.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") +
          "\n",
      )
      .join("\n")
  );
}
export function activeCue(cues: Cue[], time: number): number {
  let low = 0,
    high = cues.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cues[mid].start <= time) low = mid + 1;
    else high = mid;
  }
  for (let i = low - 1; i >= 0; i--) if (time < cues[i].end) return i;
  return -1;
}
export function translationFor(cue: Cue, translation: Cue[]): string {
  return translation
    .filter(
      (t) =>
        Math.min(t.end, cue.end) - Math.max(t.start, cue.start) >
        Math.min(t.end - t.start, cue.end - cue.start) * 0.3,
    )
    .map((t) => t.text)
    .join(" ");
}
// For selection and scrolling, retain the last started caption until the next
// one begins, even if it ended or overlaps an earlier, longer caption.
export function nearbyCue(cues: Cue[], time: number): number {
  if (!cues.length) return -1;
  let low = 0, high = cues.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cues[mid].start <= time) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}
