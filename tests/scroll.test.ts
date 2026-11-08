import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scrollTranscript } from "../src/lib/scroll";

let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
let container: HTMLElement;
function tick(time: number) {
  const pending = [...frames.values()];
  frames.clear();
  pending.forEach(callback => callback(time));
}
beforeEach(() => {
  frames = new Map();
  nextFrame = 0;
  vi.spyOn(performance, "now").mockReturnValue(0);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  container = {
    scrollTop: 0, scrollHeight: 2000, clientHeight: 500,
    scrollTo: ({ top }: ScrollToOptions) => { container.scrollTop = top!; },
  } as HTMLElement;
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("字幕滚动", () => {
  it("逐句跟随经过中间位置，120ms 内到达目标", () => {
    scrollTranscript(container, 300, true);
    tick(16);
    expect(container.scrollTop).toBeGreaterThan(0);
    expect(container.scrollTop).toBeLessThan(300);
    tick(120);
    expect(container.scrollTop).toBe(300);
    expect(frames.size).toBe(0);
  });
  it("布局变化和长距离跳转立即定位并限制在可滚动范围", () => {
    scrollTranscript(container, 3000, false);
    expect(container.scrollTop).toBe(1500);
    scrollTranscript(container, -100, false);
    expect(container.scrollTop).toBe(0);
    expect(frames.size).toBe(0);
  });
  it("手动滚动或切换界面取消动画后不会被旧帧拉回", () => {
    const cancel = scrollTranscript(container, 300, true);
    tick(16);
    const stale = [...frames.values()][0];
    cancel();
    container.scrollTop = 42;
    stale(120);
    tick(200);
    expect(container.scrollTop).toBe(42);
    expect(frames.size).toBe(0);
  });
});
