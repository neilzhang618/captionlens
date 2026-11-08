import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { controlVideo, inspectPage, readTrack } from "../src/extension/page";
class Video extends EventTarget {
  currentTime = 0;
  duration = 100;
  currentSrc = "blob:first";
  paused = true;
  play = vi.fn(async () => { this.paused = false; });
  playbackRate = 1;
  textTracks: unknown[] = [];
}
let video: Video;
let time = 0;
const first = "https://example.com/first";
const next = "https://example.com/next";
beforeEach(() => {
  video = new Video(); time = 0;
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { href: first, hostname: "example.com" });
  vi.stubGlobal("document", { title: "fixture", querySelectorAll: () => [video] });
  vi.spyOn(Date, "now").mockImplementation(() => time);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe("循环所有权与媒体身份", () => {
  it("SPA 复用 video 后旧循环失效，旧清理不会删除新循环", async () => {
    await controlVideo(0, { kind: "loop", value: 10, end: 15, owner: "A" }, first);
    location.href = next;
    video.currentTime = 16;
    video.dispatchEvent(new Event("timeupdate"));
    expect(video.currentTime).toBe(16);
    await controlVideo(0, { kind: "loop", value: 30, end: 35, owner: "B" }, next);
    const state = await controlVideo(0, { kind: "loop", owner: "A" }, first);
    expect(state.loop?.owner).toBe("B");
    video.currentTime = 36;
    video.dispatchEvent(new Event("timeupdate"));
    expect(video.currentTime).toBe(30);
  });
  it("其他面板的清理和轮询不能取消或续租当前循环", async () => {
    await controlVideo(0, { kind: "loop", value: 10, end: 15, owner: "A" }, first);
    expect((await controlVideo(0, { kind: "loop", owner: "B" }, first)).loop?.owner).toBe("A");
    time = 5000;
    await controlVideo(0, { kind: "state", owner: "B" }, first);
    time = 7000;
    expect((await controlVideo(0, { kind: "state", owner: "B" }, first)).loop).toBeNull();
    video.currentTime = 20;
    video.dispatchEvent(new Event("timeupdate"));
    expect(video.currentTime).toBe(20);
  });
  it("同一 URL 更换媒体时清除循环，显式跳转优先于循环", async () => {
    await controlVideo(0, { kind: "loop", value: 10, end: 15, owner: "A" }, first);
    video.currentSrc = "blob:second";
    expect((await controlVideo(0, { kind: "state", owner: "A" }, first)).loop).toBeNull();
    await controlVideo(0, { kind: "loop", value: 10, end: 15, owner: "A" }, first);
    const state = await controlVideo(0, { kind: "seek", value: 50, owner: "B" }, first);
    expect(state.time).toBe(50); expect(state.loop).toBeNull();
    expect(state.paused).toBe(true);
  });
  it("点击已选字幕也从句首播放，暂停时恢复、播放时重新开始并清除旧循环", async () => {
    await controlVideo(0, { kind: "loop", value: 10, end: 15, owner: "A" }, first);
    video.currentTime = 14;
    const state = await controlVideo(0, { kind: "seek", value: 10, play: true, owner: "B" }, first);
    expect(state).toMatchObject({ time: 10, paused: false, loop: null });
    video.currentTime = 13;
    expect(await controlVideo(0, { kind: "seek", value: 10, play: true }, first)).toMatchObject({ time: 10, paused: false });
    expect(video.play).toHaveBeenCalledTimes(2);
  });
  it("浏览器拒绝播放时将错误返回界面", async () => {
    video.play.mockRejectedValueOnce(new Error("Playback denied"));
    await expect(controlVideo(0, { kind: "seek", value: 10, play: true }, first)).rejects.toThrow("Playback denied");
  });
  it("章节和元数据不当作对白，过滤后保留原始索引", async () => {
    video.textTracks = [
      { kind: "chapters", label: "Chapters" }, { kind: "metadata", label: "Metadata" },
      { kind: "subtitles", language: "en", label: "English", mode: "hidden", cues: [{ startTime: 0, endTime: 2, text: "Actual dialogue" }] },
    ];
    const sources = await inspectPage();
    expect(sources[0].tracks).toEqual([{ id: "native-2", index: 2, kind: "native", language: "en", label: "English" }]);
    expect(await readTrack(0, sources[0].tracks[0], first)).toEqual([{ start: 0, end: 2, text: "Actual dialogue" }]);
  });
});
