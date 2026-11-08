import { describe, it, expect } from "vitest";
import { isAutoVideoPage } from "../src/lib/sites";
describe("自动字幕栏范围", () => {
  it.each([
    "https://www.bilibili.com/video/BV1f6gY6nE86/?p=2",
    "https://bilibili.com/video/av1234",
    "https://www.youtube.com/watch?v=fixture",
    "https://m.youtube.com/watch?v=fixture",
  ])("视频页自动展开：%s", (url) => expect(isAutoVideoPage(url)).toBe(true));
  it.each([
    "https://www.bilibili.com/", "https://www.youtube.com/",
    "https://www.youtube.com/watch", "https://example.com/video/BVtest",
    "https://www.bilibili.com.evil.example/video/BVtest",
    "http://www.bilibili.com/video/BVtest",
  ])("首页及未授权站点不自动展开：%s", (url) => expect(isAutoVideoPage(url)).toBe(false));
});
