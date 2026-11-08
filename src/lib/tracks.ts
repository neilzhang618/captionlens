import type { Cue, Track } from "../types";

function language(track: Track) {
  const code = track.language?.trim().toLowerCase().replace(/_/g, "-").replace(/^ai-/, "") ?? "";
  if (code) return code.split("-")[0];
  // Native tracks sometimes provide a label without a language code.
  if (/^(中文|简体中文|繁体中文|chinese\b)/i.test(track.label?.trim() ?? "")) return "zh";
  if (/^(英文|英语|english\b)/i.test(track.label?.trim() ?? "")) return "en";
  return "";
}

export function preferredTracks(tracks: Track[]) {
  const primary = tracks.find(track => language(track) === "zh") ?? tracks[0];
  const secondary = primary && language(primary) === "en" ? undefined :
    tracks.find(track => track.id !== primary?.id && language(track) === "en");
  return { primary, secondary };
}

export async function readPreferredTracks(tracks: Track[], read: (track: Track) => Promise<Cue[]>) {
  const { primary, secondary } = preferredTracks(tracks);
  type Reading = { cues: Cue[]; error: string };
  const empty = (): Reading => ({ cues: [], error: "" });
  if (!primary) return { cues: [], trackId: "", translationId: "", translation: Promise.resolve(empty()) };
  const reads = new Map<string, Promise<Reading>>();
  const readOnce = (track: Track) => {
    let task = reads.get(track.id);
    if (!task) {
      // Capture synchronous throws too, and handle speculative secondary errors
      // immediately so a failed main track cannot leave unhandled rejections.
      task = Promise.resolve().then(() => read(track)).then(cues => {
        if (!cues.length) throw new Error("该轨道暂无可读字幕。");
        return { cues, error: "" };
      }).catch((error: unknown) => ({ cues: [], error: error instanceof Error ? error.message || "无法读取字幕" : String(error) }));
      reads.set(track.id, task);
    }
    return task;
  };
  const main = readOnce(primary);
  if (secondary) void readOnce(secondary);
  let chosen = primary;
  let result = await main;
  const firstError = result.error;
  // Exhaust existing tracks before uploading audio for transcription. Reuse an
  // already-started English request when it becomes the fallback main track.
  if (!result.cues.length) {
    const remaining = [...tracks.filter(track => language(track) === "zh"),
      ...tracks.filter(track => language(track) !== "zh")];
    for (const candidate of remaining) {
      if (candidate.id === primary.id) continue;
      const alternative = await readOnce(candidate);
      if (alternative.cues.length) { chosen = candidate; result = alternative; break; }
    }
  }
  if (!result.cues.length) throw new Error(firstError || "没有可读取的字幕轨道。");
  const translated = language(chosen) === "en" ? undefined :
    tracks.find(track => track.id !== chosen.id && language(track) === "en");
  return { cues: result.cues, trackId: chosen.id, translationId: translated?.id ?? "",
    translation: translated ? readOnce(translated) : Promise.resolve(empty()) };
}
