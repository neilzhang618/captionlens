import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectPage, readTrack } from "../src/extension/page";
import { parseCaptions } from "../src/lib/captions";
import { preferredTracks } from "../src/lib/tracks";
import type { Track } from "../src/types";

const videoId = "8plhvvIrCaM";
const pageUrl = "https://www.youtube.com/watch?v=" + videoId;
const baseUrl = "https://www.youtube.com/api/timedtext?v=" + videoId + "&lang=en&kind=asr&signature=english";
const proofUrl = baseUrl + "&pot=player-proof&potc=1&c=WEB&cver=fixture&fmt=srv3&xorb=2";
const payload = JSON.stringify({ events: [{ tStartMs: 1200, dDurationMs: 2000, segs: [{ utf8: "Caption fixture" }] }] });
const track: Track = { id: "youtube-20", kind: "youtube", language: "en", label: "English", url: baseUrl };
let entries: { name: string }[];
let button: EventTarget & { pressed: string; isConnected: boolean; click: ReturnType<typeof vi.fn>; getAttribute: () => string };
let requestUrl: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  entries = [];
  requestUrl = proofUrl;
  button = Object.assign(new EventTarget(), {
    pressed: "false",
    isConnected: true,
    getAttribute: () => button.pressed,
    click: vi.fn(() => {
      button.pressed = button.pressed === "true" ? "false" : "true";
      if (button.pressed === "true" && requestUrl) setTimeout(() => entries.push({ name: requestUrl! }), 200);
    }),
  });
  vi.stubGlobal("location", { href: pageUrl, hostname: "www.youtube.com" });
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    title: "Page title - YouTube",
    querySelector: (selector: string) => selector === ".ytp-subtitles-button" ? button : null,
    querySelectorAll: () => [{ duration: 930, textTracks: [] }],
  }));
  vi.stubGlobal("performance", { getEntriesByType: () => entries });
  vi.stubGlobal("PerformanceObserver", undefined);
  vi.stubGlobal("fetch", vi.fn(async (value: string) => ({
    ok: true,
    text: async () => new URL(value).searchParams.has("pot") ? payload : "",
  })));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const read = (selected = track) => readTrack(0, selected, pageUrl);

describe("YouTube player caption requests", () => {
  it("reuses the current track's full player request without touching CC", async () => {
    entries.push({ name: proofUrl });
    const text = await read();
    expect(parseCaptions(text as string)).toEqual([{ start: 1.2, end: 3.2, text: "Caption fixture" }]);
    const sent = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
    expect(sent.searchParams.get("fmt")).toBe("json3");
    expect(sent.searchParams.get("xorb")).toBe("2");
    expect(button.click).not.toHaveBeenCalled();
  });

  it("preserves another language's signature and identity when sharing player proof", async () => {
    entries.push({ name: proofUrl });
    const chinese = { ...track, language: "zh", url: baseUrl.replace("lang=en", "lang=zh").replace("english", "chinese") };
    await read(chinese);
    const sent = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
    expect(Object.fromEntries(sent.searchParams)).toMatchObject({ lang: "zh", signature: "chinese", pot: "player-proof", potc: "1", c: "WEB" });
    expect(sent.searchParams.has("xorb")).toBe(false);
  });

  it("does not replace the requested original track with a translated one", async () => {
    entries.push({ name: proofUrl + "&tlang=ja" });
    await read();
    const sent = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
    expect(sent.searchParams.has("tlang")).toBe(false);
  });

  it("recovers an empty HTTP 200 response and restores disabled CC", async () => {
    const task = read();
    await vi.advanceTimersByTimeAsync(300);
    expect(await task).toBe(payload);
    expect(button.click).toHaveBeenCalledTimes(2);
    expect(button.pressed).toBe("false");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("leaves already enabled CC enabled after refreshing the player request", async () => {
    button.pressed = "true";
    const task = read();
    await vi.advanceTimersByTimeAsync(300);
    expect(await task).toBe(payload);
    expect(button.pressed).toBe("true");
    expect(button.click).toHaveBeenCalledTimes(2);
  });

  it("shares one player activation between simultaneous language reads", async () => {
    const task = Promise.all([read(), read({ ...track, url: baseUrl.replace("lang=en", "lang=zh") })]);
    await vi.advanceTimersByTimeAsync(300);
    expect(await task).toEqual([payload, payload]);
    expect(button.click).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("reuses proof for staggered reads when the player is cached (resource buffer cleared: %s)", async clearBuffer => {
    let activated = false;
    button.click.mockImplementation(() => {
      button.pressed = button.pressed === "true" ? "false" : "true";
      if (button.pressed === "true" && !activated) {
        activated = true;
        setTimeout(() => entries.push({ name: proofUrl }), 20);
      }
    });
    vi.stubGlobal("fetch", vi.fn(async (value: string) => {
      const request = new URL(value);
      const valid = request.searchParams.has("pot");
      if (!valid && request.searchParams.get("lang") === "zh")
        await new Promise(resolve => setTimeout(resolve, 300));
      return { ok: true, text: async () => valid ? payload : "" };
    }));
    const task = Promise.allSettled([read(), read({ ...track, url: baseUrl.replace("lang=en", "lang=zh") })]);
    if (clearBuffer) setTimeout(() => { entries = []; }, 150);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await task).toEqual([{ status: "fulfilled", value: payload }, { status: "fulfilled", value: payload }]);
    expect(button.click).toHaveBeenCalledTimes(2);
    expect(button.pressed).toBe("false");
  });

  it.each([false, true])("does not let failed resources hide fresh proof (multiple old proofs: %s)", async multipleOldProofs => {
    if (multipleOldProofs) entries.push(
      { name: proofUrl.replace("lang=en", "lang=zh").replace("player-proof", "older-proof") },
      { name: proofUrl.replace("lang=en", "lang=zh").replace("player-proof", "old-proof") },
    );
    entries.push({ name: proofUrl.replace("player-proof", "old-proof") });
    let activated = false;
    button.click.mockImplementation(() => {
      button.pressed = button.pressed === "true" ? "false" : "true";
      if (button.pressed === "true" && !activated) {
        activated = true;
        setTimeout(() => entries.push({ name: proofUrl }), 20);
      }
    });
    vi.stubGlobal("fetch", vi.fn(async (value: string) => {
      const request = new URL(value);
      const valid = request.searchParams.get("pot") === "player-proof";
      if (!valid && request.searchParams.get("lang") === "zh")
        await new Promise(resolve => setTimeout(resolve, 300));
      // Real fetch records completed requests even when their bodies are empty.
      entries.push({ name: value });
      return { ok: true, text: async () => valid ? payload : "" };
    }));
    const task = Promise.allSettled([read(), read({ ...track, url: baseUrl.replace("lang=en", "lang=zh") })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await task).toEqual([{ status: "fulfilled", value: payload }, { status: "fulfilled", value: payload }]);
    expect(button.click).toHaveBeenCalledTimes(2);
    const sent = vi.mocked(fetch).mock.calls.map(([value]) => new URL(value as string));
    expect(sent.filter(request => request.searchParams.get("pot") === "player-proof")).toHaveLength(2);
    expect(sent.length).toBeLessThanOrEqual(6);
    expect(button.pressed).toBe("false");
  });

  it.each([false, true])("waits for the player instead of capturing another reader's failed fetch (observer: %s)", async useObserver => {
    let observeEntries: ((list: { getEntries: () => { name: string }[] }) => void) | undefined;
    if (useObserver) vi.stubGlobal("PerformanceObserver", class {
      constructor(callback: typeof observeEntries) { observeEntries = callback; }
      observe() {}
      disconnect() { observeEntries = undefined; }
    });
    const record = (name: string) => {
      const entry = { name };
      entries.push(entry);
      observeEntries?.({ getEntries: () => [entry] });
    };
    entries.push({ name: proofUrl.replace("player-proof", "old-proof") });
    let activated = false;
    button.click.mockImplementation(() => {
      button.pressed = button.pressed === "true" ? "false" : "true";
      if (button.pressed === "true" && !activated) {
        activated = true;
        setTimeout(() => record(proofUrl), 400);
      }
    });
    vi.stubGlobal("fetch", vi.fn(async (value: string) => {
      const request = new URL(value);
      const valid = request.searchParams.get("pot") === "player-proof";
      if (!valid && request.searchParams.get("lang") === "zh")
        await new Promise(resolve => setTimeout(resolve, 80));
      record(value);
      return { ok: true, text: async () => valid ? payload : "" };
    }));
    let settled = false;
    const task = Promise.allSettled([read(), read({ ...track, url: baseUrl.replace("lang=en", "lang=zh") })]);
    void task.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(false);
    expect(button.pressed).toBe("true");
    await vi.advanceTimersByTimeAsync(400);
    expect(await task).toEqual([{ status: "fulfilled", value: payload }, { status: "fulfilled", value: payload }]);
    expect(button.click).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(button.pressed).toBe("false");
  });

  it("ignores other videos, expired proofs and lookalike domains", async () => {
    entries.push(
      { name: proofUrl.replace(videoId, "previous-video") },
      { name: proofUrl + "&expire=1" },
      { name: proofUrl.replace("www.youtube.com", "www.youtube.com.example.org") },
      { name: "not a URL" },
    );
    const task = read();
    await vi.advanceTimersByTimeAsync(300);
    await task;
    expect(new URL(vi.mocked(fetch).mock.calls[0][0] as string).searchParams.has("pot")).toBe(false);
    expect(button.click).toHaveBeenCalledTimes(2);
  });

  it("rejects a stale track before issuing any network request", async () => {
    await expect(read({ ...track, url: baseUrl.replace(videoId, "previous-video") })).rejects.toThrow("不匹配");
    expect(fetch).not.toHaveBeenCalled();
    expect(button.click).not.toHaveBeenCalled();
  });

  it("bounds waiting and restores CC when the player produces no usable request", async () => {
    requestUrl = undefined;
    const task = expect(read()).rejects.toThrow("空字幕");
    await vi.advanceTimersByTimeAsync(4600);
    await task;
    expect(button.pressed).toBe("false");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not keep replaying a rejected proof after refresh also fails", async () => {
    entries.push({ name: proofUrl + "&old=1" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 403 })));
    const task = expect(read()).rejects.toThrow("403");
    await vi.advanceTimersByTimeAsync(300);
    await task;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(button.pressed).toBe("false");
  });

  it("discards capture results after navigation without toggling the new video's CC", async () => {
    const task = expect(read()).rejects.toThrow("页面已变化");
    await vi.advanceTimersByTimeAsync(50);
    location.href = pageUrl + "-next";
    await vi.advanceTimersByTimeAsync(100);
    await task;
    expect(button.click).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not override a user's CC change while capturing", async () => {
    let clickListener: EventListener | undefined;
    vi.spyOn(button, "addEventListener").mockImplementation((type, listener) => {
      if (type === "click") clickListener = listener as EventListener;
    });
    const task = read();
    await vi.advanceTimersByTimeAsync(50);
    clickListener?.({ isTrusted: true } as Event);
    await vi.advanceTimersByTimeAsync(250);
    await task;
    expect(button.click).toHaveBeenCalledTimes(1);
    expect(button.pressed).toBe("true");
  });

  it.each([
    { key: "ArrowRight" },
    { key: " " },
    { key: "c", ctrlKey: true },
    { key: "c", metaKey: true },
    { key: "c", altKey: true },
    { key: "c", target: { tagName: "INPUT" } },
    { key: "c", target: { tagName: "TEXTAREA" } },
    { key: "c", target: { isContentEditable: true } },
    { key: "c", target: { getAttribute: () => "textbox" } },
  ])("restores CC after unrelated or editable keyboard input: %j", async input => {
    let keyListener: EventListener | undefined;
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener) => {
      if (type === "keydown") keyListener = listener as EventListener;
    });
    const task = read();
    await vi.advanceTimersByTimeAsync(50);
    keyListener?.({ ...input, isTrusted: true, composedPath: () => ["target" in input ? input.target : document] } as unknown as Event);
    await vi.advanceTimersByTimeAsync(250);
    await task;
    expect(button.click).toHaveBeenCalledTimes(2);
    expect(button.pressed).toBe("false");
  });

  it("preserves the user's CC shortcut choice while capturing", async () => {
    let keyListener: EventListener | undefined;
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener) => {
      if (type === "keydown") keyListener = listener as EventListener;
    });
    const task = read();
    await vi.advanceTimersByTimeAsync(50);
    keyListener?.({ key: "c", isTrusted: true, composedPath: () => [document] } as unknown as Event);
    await vi.advanceTimersByTimeAsync(250);
    await task;
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  it("keeps directly readable captions working without a CC button", async () => {
    vi.spyOn(document, "querySelector").mockReturnValue(null);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => payload })));
    expect(await read()).toBe(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["live", "shorts", "embed"])("reads captions on /%s/ routes and rejects another video's track", async route => {
    const href = "https://www.youtube.com/" + route + "/" + videoId;
    location.href = href;
    entries.push({ name: proofUrl });
    expect(await readTrack(0, track, href)).toBe(payload);
    await expect(readTrack(0, { ...track, url: baseUrl.replace(videoId, "previous") }, href)).rejects.toThrow("不匹配");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("YouTube caption metadata", () => {
  const data = {
    videoDetails: { videoId, title: "Actual video title" },
    captions: { playerCaptionsTracklistRenderer: {
      defaultAudioTrackIndex: 1,
      audioTracks: [{ defaultCaptionTrackIndex: 0 }, { defaultCaptionTrackIndex: 2 }],
      captionTracks: ["ar", "de", "en"].map(languageCode => ({ languageCode, baseUrl, name: { simpleText: languageCode } })),
    } },
  };

  it("prioritizes the player's default caption language over alphabetical dubbed tracks", async () => {
    vi.stubGlobal("window", { ytInitialPlayerResponse: data });
    const source = (await inspectPage())[0];
    expect(source.title).toBe("Actual video title");
    expect(source.mediaIdentity).toBe("youtube:" + videoId);
    expect(source.tracks.map(t => t.id)).toEqual(["youtube-2", "youtube-0", "youtube-1"]);
    expect(preferredTracks(source.tracks).primary?.language).toBe("en");
  });

  it("does not reuse metadata from the previous SPA video", async () => {
    vi.stubGlobal("window", { ytInitialPlayerResponse: { ...data, videoDetails: { videoId: "previous", title: "Previous title" } } });
    expect((await inspectPage())[0]).toMatchObject({ pending: true, tracks: [], title: "Page title - YouTube" });
  });

  it("identifies live replays and waits for matching player metadata", async () => {
    location.href = "https://www.youtube.com/live/" + videoId;
    vi.stubGlobal("window", { ytInitialPlayerResponse: data });
    expect((await inspectPage())[0].mediaIdentity).toBe("youtube:" + videoId);
    location.href = "https://www.youtube.com/live/next-video";
    expect((await inspectPage())[0]).toMatchObject({ pending: true, tracks: [] });
  });
});
