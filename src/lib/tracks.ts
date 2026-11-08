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
  const main = primary ? read(primary) : Promise.resolve([]);
  // Start both requests, but expose the main track as soon as it is ready.
  // Handle secondary failures immediately, even if the primary request fails.
  const translation = secondary ? read(secondary).then(cues => ({ cues, error: "" })).catch((error: unknown) => ({
    cues: [], error: error instanceof Error ? error.message || "无法读取英文字幕" : String(error),
  })) : Promise.resolve({ cues: [], error: "" });
  return { cues: await main, trackId: primary?.id ?? "",
    translationId: secondary?.id ?? "", translation };
}
