import { describe, expect, it } from "vitest";
import { preferredTracks, readPreferredTracks } from "../src/lib/tracks";
import type { Cue, Track } from "../src/types";

const track = (id: string, language = id, label = language): Track => ({ id, language, label, kind: "native" });

describe("default subtitle languages", () => {
  it.each(["zh", "zh-CN", "zh-Hans", "zh-Hant", "ai-zh", "ZH_tw"])("prefers %s over the first available language", language => {
    const english = track("english", "en-US"), chinese = track("chinese", language);
    const tracks = [english, track("ja"), chinese];
    expect(preferredTracks(tracks)).toEqual({ primary: chinese, secondary: english });
    expect(tracks[0]).toBe(english);
  });
  it("recognizes Bilibili's automatic English and untagged native labels", () => {
    const chinese = track("chinese", "", "中文（自动生成）"), english = track("english", "ai-en");
    expect(preferredTracks([english, chinese])).toEqual({ primary: chinese, secondary: english });
    const untagged = track("untagged", "", "English");
    expect(preferredTracks([untagged, chinese]).secondary).toBe(untagged);
  });
  it("keeps the first main track when Chinese is unavailable without duplicating English", () => {
    const japanese = track("ja"), english = track("en");
    expect(preferredTracks([japanese, english])).toEqual({ primary: japanese, secondary: english });
    expect(preferredTracks([english, japanese, track("en-GB")])).toEqual({ primary: english, secondary: undefined });
  });
  it("leaves the optional track empty when English is unavailable", () => {
    const chinese = track("zh");
    expect(preferredTracks([track("ja"), chinese])).toEqual({ primary: chinese, secondary: undefined });
    expect(preferredTracks([chinese])).toEqual({ primary: chinese, secondary: undefined });
    expect(preferredTracks([])).toEqual({ primary: undefined, secondary: undefined });
  });
  it("loads both defaults so enabling bilingual does not need another fetch", async () => {
    const chinese = [{ start: 0, end: 2, text: "中文" }], english = [{ start: 0, end: 2, text: "English" }];
    const result = await readPreferredTracks([track("en"), track("zh")], async t => t.id === "zh" ? chinese : english);
    expect(result).toMatchObject({ cues: chinese, trackId: "zh", translationId: "en" });
    expect(await result.translation).toEqual({ cues: english, error: "" });
  });
  it("keeps Chinese captions when the optional English request fails", async () => {
    const chinese = [{ start: 0, end: 2, text: "中文" }];
    const result = await readPreferredTracks([track("en"), track("zh")], async t => {
      if (t.id === "en") throw new Error("unavailable");
      return chinese;
    });
    expect(result.cues).toEqual(chinese);
    expect(await result.translation).toEqual({ cues: [], error: "unavailable" });
  });
  it("returns the main captions while the English request is still pending", async () => {
    let release!: (cues: Cue[]) => void;
    const pending = new Promise<Cue[]>(resolve => { release = resolve; });
    const chinese = [{ start: 0, end: 2, text: "中文" }];
    const result = await readPreferredTracks([track("en"), track("zh")], t =>
      t.id === "en" ? pending : Promise.resolve(chinese));
    expect(result.cues).toEqual(chinese);
    expect(result.translationId).toBe("en");
    release([{ start: 0, end: 2, text: "English" }]);
    expect((await result.translation).cues[0].text).toBe("English");
  }, 1000);
  it("settles a delayed English failure independently of main captions", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<Cue[]>((_, fail) => { reject = fail; });
    const result = await readPreferredTracks([track("zh"), track("en")], t =>
      t.id === "en" ? pending : Promise.resolve([{ start: 0, end: 2, text: "中文" }]));
    reject(new Error("slow failure"));
    expect(await result.translation).toEqual({ cues: [], error: "slow failure" });
    expect(result.cues[0].text).toBe("中文");
  }, 1000);
  it("reports the first failure only after all tracks are unreadable", async () => {
    await expect(readPreferredTracks([track("zh"), track("en")], async t => { throw new Error(t.id + " unavailable"); })).rejects.toThrow("zh unavailable");
  });
  it("uses readable English when the preferred Chinese track fails without fetching English twice", async () => {
    const calls: string[] = [];
    const english = [{ start: 0, end: 2, text: "Readable English" }];
    const result = await readPreferredTracks([track("en"), track("zh"), track("ja")], async t => {
      calls.push(t.id);
      if (t.id === "zh") throw new Error("Chinese unavailable");
      return english;
    });
    expect(result).toMatchObject({ cues: english, trackId: "en", translationId: "" });
    expect(await result.translation).toEqual({ cues: [], error: "" });
    expect(calls).toEqual(["zh", "en"]);
  });
  it("tries remaining tracks after both defaults fail and ignores empty tracks", async () => {
    const calls: string[] = [];
    const japanese = [{ start: 0, end: 2, text: "日本語" }];
    const result = await readPreferredTracks([track("zh"), track("en"), track("fr"), track("ja")], async t => {
      calls.push(t.id);
      if (["zh", "en"].includes(t.id)) throw new Error(t.id + " unavailable");
      return t.id === "fr" ? [] : japanese;
    });
    expect(result).toMatchObject({ cues: japanese, trackId: "ja", translationId: "en" });
    expect(await result.translation).toEqual({ cues: [], error: "en unavailable" });
    expect(calls).toEqual(["zh", "en", "fr", "ja"]);
  });
  it("preserves Chinese preference when another Chinese track is readable", async () => {
    const calls: string[] = [];
    const result = await readPreferredTracks([track("en"), track("zh-broken", "zh"), track("zh-readable", "zh-CN")], async t => {
      calls.push(t.id);
      if (t.id === "zh-broken") throw new Error("unavailable");
      return [{ start: 0, end: 2, text: t.id }];
    });
    expect(result.trackId).toBe("zh-readable");
    expect(result.translationId).toBe("en");
    expect((await result.translation).cues[0].text).toBe("en");
    expect(calls).toEqual(["zh-broken", "en", "zh-readable"]);
  });
  it("handles synchronous failure before promoting the readable secondary", async () => {
    const result = await readPreferredTracks([track("zh"), track("en")], t => {
      if (t.id === "zh") throw new Error("sync failure");
      return Promise.resolve([{ start: 0, end: 2, text: "English" }]);
    });
    expect(result.trackId).toBe("en");
  });
});
