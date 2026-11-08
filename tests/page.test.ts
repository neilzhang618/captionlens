import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectPage, readTrack } from "../src/extension/page";

const bvid = "BV1f6gY6nE86";
const cid = 40251100362;
const aid = 116973853873814;
const subtitle = { id_str: "2070406002973001472", lan: "ai-zh", lan_doc: "中文", subtitle_url: "//aisubtitle.hdslb.com/current.json" };
const response = (subtitles = [subtitle]) => ({ code: 0, data: { bvid, cid, subtitle: { subtitles } } });
const location = { href: "https://www.bilibili.com/video/" + bvid + "/", hostname: "www.bilibili.com" };

beforeEach(() => {
  vi.stubGlobal("location", { ...location });
  vi.stubGlobal("document", { title: "Current video", querySelector: () => null, querySelectorAll: () => [{ duration: 1770, textTracks: [] }] });
  vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { aid, bvid, cid, pages: [{ page: 1, cid }, { page: 2, cid: 20 }] } } });
  vi.stubGlobal("performance", { getEntriesByType: () => [] });
});
afterEach(() => vi.unstubAllGlobals());

describe("Bilibili 字幕来源", () => {
  it("捕获 BV/CID 身份，AV 路由等待匹配的 aid 元数据", async () => {
    vi.stubGlobal("location", { ...location, href: "https://www.bilibili.com/video/av" + aid });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => response() })));
    expect((await inspectPage())[0].mediaIdentity).toBe("bilibili:" + bvid + ":" + cid);
    vi.stubGlobal("location", { ...location, href: "https://www.bilibili.com/video/av999" });
    vi.mocked(fetch).mockClear();
    expect((await inspectPage())[0]).toMatchObject({ pending: true, mediaIdentity: undefined, tracks: [] });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("普通页面从实际媒体地址区分同 URL 的视频", async () => {
    vi.stubGlobal("location", { href: "https://player.test/embed", hostname: "player.test" });
    const video = { duration: 10, textTracks: [], currentSrc: "https://player.test/a.mp4" };
    vi.stubGlobal("document", { title: "video", querySelectorAll: () => [video] });
    expect((await inspectPage())[0].mediaIdentity).toBe("media:https://player.test/a.mp4");
    video.currentSrc = "https://player.test/b.mp4";
    expect((await inspectPage())[0].mediaIdentity).toBe("media:https://player.test/b.mp4");
  });
  it("使用当前视频的原始标题，保留标题里的下划线，不带网页 SEO 后缀", async () => {
    document.title = "示例_标题_游戏热门视频_哔哩哔哩_bilibili";
    vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { aid, bvid, cid, title: "示例_标题" } } });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => response() })));
    expect((await inspectPage())[0].title).toBe("示例_标题");
    expect(document.title).toBe("示例_标题_游戏热门视频_哔哩哔哩_bilibili");
  });
  it("元数据没有标题时使用视频标题元素", async () => {
    vi.spyOn(document, "querySelector").mockReturnValue({ textContent: "  页面视频标题  " } as HTMLHeadingElement);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => response() })));
    expect((await inspectPage())[0].title).toBe("页面视频标题");
  });
  it("暂时失败可重试，成功但确实没有字幕则结束等待", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: true, json: async () => response([]) }));
    expect((await inspectPage())[0].pending).toBe(true);
    expect((await inspectPage())[0].pending).toBe(false);
  });
  it("不再请求会返回其他视频字幕的旧接口", async () => {
    const fetch = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      return { ok: true, json: async () => response(path === "/x/player/wbi/v2" ? [subtitle] : [{ ...subtitle, id_str: "wrong-iphone-track" }]) };
    });
    vi.stubGlobal("fetch", fetch);
    const sources = await inspectPage();
    expect(sources[0].tracks[0].id).toBe("bilibili-2070406002973001472");
    expect(new URL(fetch.mock.calls[0][0]).pathname).toBe("/x/player/wbi/v2");
  });
  it("只复用同视频同分 P 的播放器请求", async () => {
    const matching = `https://api.bilibili.com/x/player/wbi/v2?aid=${aid}&cid=${cid}&w_rid=fixture`;
    vi.stubGlobal("performance", { getEntriesByType: () => [
      { name: matching },
      { name: `https://api.bilibili.com/x/player/wbi/v2?aid=${aid}&cid=20&w_rid=other` },
      { name: `https://api.bilibili.com/x/player/wbi/v2?aid=999&cid=${cid}` },
    ] });
    const fetch = vi.fn(async () => ({ ok: true, json: async () => response() }));
    vi.stubGlobal("fetch", fetch);
    await inspectPage();
    expect(fetch).toHaveBeenCalledWith(matching, expect.anything());
  });
  it.each([
    { code: -403, data: response().data },
    { code: 0, data: { ...response().data, cid: 20 } },
    { code: 0, data: { ...response().data, bvid: "BVother" } },
  ])("拒绝错误或身份不匹配的响应 %#", async (json) => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => json })));
    expect((await inspectPage())[0].tracks).toEqual([]);
  });
  it("忽略空字幕地址，避免将页面 HTML 作为字幕下载", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => response([{ ...subtitle, subtitle_url: "" }]) })));
    expect((await inspectPage())[0].tracks).toEqual([]);
  });
  it("页面 URL 已更新时不使用上一条视频的初始状态", async () => {
    vi.stubGlobal("location", { ...location, href: "https://www.bilibili.com/video/BVother/" });
    vi.stubGlobal("window", { __INITIAL_STATE__: { videoData: { aid, bvid, cid, title: "上一条视频" } } });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect((await inspectPage())[0].tracks).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect((await inspectPage())[0].pending).toBe(true);
    expect((await inspectPage())[0].title).toBe("Current video");
  });
  it("切换分 P 后按分 P 请求且保留字符串字幕 ID", async () => {
    vi.stubGlobal("location", { ...location, href: location.href + "?p=2" });
    const fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => ({ code: 0, data: { ...response().data, cid: Number(new URL(url).searchParams.get("cid")) } }) }));
    vi.stubGlobal("fetch", fetch);
    const sources = await inspectPage();
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("cid")).toBe("20");
    expect(sources[0].tracks[0]).toMatchObject({ url: "https://aisubtitle.hdslb.com/current.json" });
  });
  it("轨道请求期间切换页面则丢弃旧结果", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      vi.stubGlobal("location", { ...location, href: location.href + "?p=2" });
      return { ok: true, json: async () => response() };
    }));
    await expect(inspectPage()).rejects.toThrow("页面已变化");
  });
  it("字幕下载期间切换页面则丢弃旧字幕", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => {
      vi.stubGlobal("location", { ...location, href: location.href + "?p=2" });
      return '{"body":[{"from":0,"to":1,"content":"old"}]}';
    } })));
    await expect(readTrack(0, { id: "current", kind: "bilibili", label: "中文", language: "ai-zh", url: "https://aisubtitle.hdslb.com/current.json" }, location.href)).rejects.toThrow("页面已变化");
  });
});
