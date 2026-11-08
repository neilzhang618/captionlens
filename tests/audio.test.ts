import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pageAudio } from "../src/extension/audio";
import type { VideoSource } from "../src/types";
const source: VideoSource = { pageUrl: "https://www.bilibili.com/video/BVtest?p=2", tabId: 1, frameId: 0, index: 0, title: "", duration: 3, tracks: [] };
beforeEach(() => {
  vi.stubGlobal("location", { href: source.pageUrl });
  vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { bvid: "BVtest", cid: 10, pages: [{ page: 1, cid: 10 }, { page: 2, cid: 20 }] } } });
  vi.stubGlobal("document", { querySelectorAll: () => [{ currentSrc: "blob:video" }] });
  vi.stubGlobal("performance", { getEntriesByType: () => [] });
});
afterEach(() => {
  const state = window as unknown as { __captionLensAudio?: Map<string, { timer: ReturnType<typeof setTimeout> }>; __captionLensAudioDownloads?: Map<string, AbortController> };
  for (const file of state.__captionLensAudio?.values() ?? []) clearTimeout(file.timer);
  for (const controller of state.__captionLensAudioDownloads?.values() ?? []) controller.abort();
  vi.unstubAllGlobals();
});

function genericVideo() {
  const current = { ...source, pageUrl: "https://example.test/watch", mediaIdentity: "media:https://example.test/media.mp4" };
  const video = { currentSrc: "https://example.test/media.mp4" };
  vi.stubGlobal("location", { href: current.pageUrl });
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { querySelectorAll: () => [video] });
  return { current, video };
}
function audioState() {
  return window as unknown as { __captionLensAudio: Map<string, unknown>; __captionLensAudioDownloads: Map<string, AbortController> };
}

it("B 站选择当前分 P 的最低带宽音轨，分块传输后释放", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, data: { dash: { audio: [
    { baseUrl: "https://cdn.bilivideo.com/high", bandwidth: 100 },
    { base_url: "https://cdn.bilivideo.com/low", bandwidth: 50 },
  ] } } })).mockResolvedValueOnce(new Response(new Uint8Array([0, 1, 2, 255])));
  vi.stubGlobal("fetch", fetch);
  try {
    expect(await pageAudio(source, { action: "prepare", token: "one" })).toEqual({ size: 4, type: "audio/mp4" });
    expect(fetch.mock.calls[0][0]).toContain("cid=20");
    expect(String(fetch.mock.calls[1][0])).toBe("https://cdn.bilivideo.com/low");
    expect(fetch.mock.calls[1][1].credentials).toBe("omit");
    expect((await pageAudio(source, { action: "read", token: "one" })).data).toBe("AAEC/w==");
  } finally { await pageAudio(source, { action: "release", token: "one" }); }
  expect((await pageAudio(source, { action: "read", token: "one" })).error).toContain("已失效");
});
it("不会复用旧视频或旧分 P 的签名播放请求", async () => {
  vi.stubGlobal("performance", { getEntriesByType: () => [{ name: "https://api.bilibili.com/x/player/wbi/playurl?bvid=BVtest&cid=10&w_rid=old" }] });
  const fetch = vi.fn(async (_url: string) => Response.json({ code: 0, data: { dash: { audio: [] } } }));
  vi.stubGlobal("fetch", fetch);
  expect((await pageAudio(source, { action: "prepare", token: "two" })).error).toContain("没有可读取的音频");
  expect(fetch.mock.calls[0][0]).not.toContain("old");
});
it("页面变化和不匹配的元数据在下载前拒绝", async () => {
  vi.stubGlobal("fetch", vi.fn());
  expect((await pageAudio({ ...source, pageUrl: source.pageUrl + "x" }, { action: "prepare", token: "three" })).error).toContain("页面已变化");
  vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { bvid: "BVother", cid: 20 } } });
  expect((await pageAudio(source, { action: "prepare", token: "three" })).error).toContain("尚未加载");
  expect(fetch).not.toHaveBeenCalled();
});
it("受保护的 YouTube 音频不提交 blob 或签名密文给服务", async () => {
  const yt = { ...source, pageUrl: "https://www.youtube.com/watch?v=one" };
  vi.stubGlobal("location", { href: yt.pageUrl });
  vi.stubGlobal("document", { querySelector: () => null, querySelectorAll: () => [{ currentSrc: "blob:one" }] });
  vi.stubGlobal("window", { ytInitialPlayerResponse: { videoDetails: { videoId: "one" }, streamingData: { adaptiveFormats: [{ mimeType: "audio/mp4", signatureCipher: "encrypted" }] } } });
  expect((await pageAudio(yt, { action: "prepare", token: "four" })).error).toContain("签名或受保护流");
});

it("普通网站保留同源登录凭据，已登录媒体可下载", async () => {
  const { current } = genericVideo();
  const fetch = vi.fn(async (_url: URL | string, init?: RequestInit) => init?.credentials === "same-origin"
    ? new Response(new Uint8Array([1, 2, 3])) : new Response("", { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  expect(await pageAudio(current, { action: "prepare", token: "cookies" })).toEqual({ size: 3, type: "video/mp4" });
  expect(fetch.mock.calls[0][1]?.credentials).toBe("same-origin");
  expect(audioState().__captionLensAudioDownloads.size).toBe(0);
});

it.each([undefined, "bytes 0-2/30", "bytes 5-7/30", "bytes 0-9/10"])("不把无法验证的 206 音频片段缓存成完整文件（%s）", async range => {
  const { current } = genericVideo();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
    status: 206, headers: range ? { "Content-Range": range } : {},
  })));
  expect((await pageAudio(current, { action: "prepare", token: "partial" })).error).toContain("部分音频");
  expect(audioState().__captionLensAudio.size).toBe(0);
  expect(audioState().__captionLensAudioDownloads.size).toBe(0);
});

it("206 只在范围覆盖全部实际字节时接受", async () => {
  const { current } = genericVideo();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: { "Content-Range": "bytes 0-2/3" } })));
  expect(await pageAudio(current, { action: "prepare", token: "full" })).toEqual({ size: 3, type: "video/mp4" });
});

it("主音频地址返回分段内容时尝试完整备用地址", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, data: { dash: { audio: [{
    baseUrl: "https://cdn.bilivideo.com/partial", backupUrl: ["https://cdn.bilivideo.com/full"], bandwidth: 50,
  }] } } }))
    .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 206 }))
    .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", fetch);
  expect(await pageAudio(source, { action: "prepare", token: "backup" })).toEqual({ size: 3, type: "audio/mp4" });
  expect(String(fetch.mock.calls[2][0])).toBe("https://cdn.bilivideo.com/full");
});

it("B 站 AV 路由按 aid 校验，并复用当前 AV/CID 的签名请求", async () => {
  const current = { ...source, pageUrl: "https://www.bilibili.com/video/av123/", mediaIdentity: "bilibili:BVtest:10" };
  vi.stubGlobal("location", { href: current.pageUrl });
  vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { aid: 123, bvid: "BVtest", cid: 10 } } });
  const endpoint = "https://api.bilibili.com/x/player/wbi/playurl?avid=123&cid=10&w_rid=fixture";
  vi.stubGlobal("performance", { getEntriesByType: () => [{ name: endpoint }] });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, data: { dash: { audio: [{ baseUrl: "https://cdn.bilivideo.com/audio", bandwidth: 50 }] } } }))
    .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", fetch);
  expect(await pageAudio(current, { action: "prepare", token: "av" })).toEqual({ size: 3, type: "audio/mp4" });
  expect(fetch.mock.calls[0][0]).toBe(endpoint);
});

it("AV 页面不复用不匹配的旧 aid 元数据", async () => {
  const current = { ...source, pageUrl: "https://www.bilibili.com/video/av123/" };
  vi.stubGlobal("location", { href: current.pageUrl });
  vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { aid: 999, bvid: "BVtest", cid: 10 } } });
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  expect((await pageAudio(current, { action: "prepare", token: "old-av" })).error).toContain("尚未加载");
  expect(fetch).not.toHaveBeenCalled();
  expect(audioState().__captionLensAudioDownloads.size).toBe(0);
});

it("release 中止尚未完成的 fetch，迟到响应不能重新留下 blob", async () => {
  const { current } = genericVideo();
  let resolve!: (response: Response) => void;
  let signal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn((_url: URL | string, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Promise<Response>(done => { resolve = done; });
  }));
  const pending = pageAudio(current, { action: "prepare", token: "cancel-fetch" });
  expect(audioState().__captionLensAudioDownloads.has("cancel-fetch")).toBe(true);
  await pageAudio(current, { action: "release", token: "cancel-fetch" });
  expect(signal?.aborted).toBe(true);
  expect(audioState().__captionLensAudioDownloads.size).toBe(0);
  resolve(new Response(new Uint8Array([1, 2, 3])));
  expect((await pending).error).toContain("已取消");
  expect(audioState().__captionLensAudio.size).toBe(0);
  expect((await pageAudio(current, { action: "read", token: "cancel-fetch" })).error).toContain("已失效");
});

it("release 中止正在等待下一块数据的流并清理下载记录", async () => {
  const { current } = genericVideo();
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const cancel = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ pull() { reading(); }, cancel }))));
  const pending = pageAudio(current, { action: "prepare", token: "cancel-stream" });
  await started;
  await pageAudio(current, { action: "release", token: "cancel-stream" });
  expect((await pending).error).toContain("已取消");
  expect(cancel).toHaveBeenCalledOnce();
  expect(audioState().__captionLensAudio.size).toBe(0);
  expect(audioState().__captionLensAudioDownloads.size).toBe(0);
});

it("旧 prepare 的迟到完成不会删除同 token 的新文件", async () => {
  const { current } = genericVideo();
  let resolve!: (response: Response) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }))
    .mockResolvedValueOnce(new Response(new Uint8Array([9, 8, 7])));
  vi.stubGlobal("fetch", fetch);
  const old = pageAudio(current, { action: "prepare", token: "replace" });
  expect((await pageAudio(current, { action: "prepare", token: "replace" })).size).toBe(3);
  resolve(new Response(new Uint8Array([1])));
  expect((await old).error).toContain("已取消");
  expect((await pageAudio(current, { action: "read", token: "replace" })).data).toBe("CQgH");
});

it("同 URL 换媒体后拒绝旧身份，下载中变化不会写入 blob", async () => {
  const { current, video } = genericVideo();
  let resolve!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
  vi.stubGlobal("fetch", fetch);
  const pending = pageAudio(current, { action: "prepare", token: "switch" });
  video.currentSrc = "https://example.test/next.mp4";
  resolve(new Response(new Uint8Array([1, 2, 3])));
  expect((await pending).error).toContain("视频内容已变化");
  expect(audioState().__captionLensAudio.size).toBe(0);
  expect(audioState().__captionLensAudioDownloads.size).toBe(0);
  expect((await pageAudio(current, { action: "prepare", token: "old-identity" })).error).toContain("视频内容已变化");
  expect(fetch).toHaveBeenCalledOnce();
});

it("下载完成后的分块读取也拒绝已切换的媒体", async () => {
  const { current, video } = genericVideo();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
  expect((await pageAudio(current, { action: "prepare", token: "switch-read" })).size).toBe(3);
  video.currentSrc = "https://example.test/next.mp4";
  expect((await pageAudio(current, { action: "read", token: "switch-read" })).error).toContain("视频内容已变化");
  await pageAudio(current, { action: "release", token: "switch-read" });
  expect(audioState().__captionLensAudio.size).toBe(0);
});
