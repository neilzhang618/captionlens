import { afterEach, describe, expect, it, vi } from "vitest";
import { listTranscribeModels, normalizeSettings, serviceFetch, serviceKind, serviceOrigin, testTranscribeService, transcriptionCues, transcriptionKey, transcriptionModel } from "../src/lib/transcribe";
import type { VideoSource } from "../src/types";
const source: VideoSource = { pageUrl: "https://www.bilibili.com/video/BVtest/?p=2&vd_source=first", tabId: 1, frameId: 0, index: 0, title: "test", duration: 5, tracks: [] };
afterEach(() => vi.unstubAllGlobals());

describe("转写配置和缓存标识", () => {
  it("接受本地、远程和路径前缀，兼容 /v1 与完整 endpoint", () => {
    expect(normalizeSettings({ url: " http://127.0.0.1:43187/ ", apiKey: " key " })).toEqual({ url: "http://127.0.0.1:43187", apiKey: "key", model: "", apiKeyRequired: true });
    expect(normalizeSettings({ url: "https://service.test/proxy/v1/audio/transcriptions", apiKey: "" }).url).toBe("https://service.test/proxy");
    expect(normalizeSettings({ url: "https://service.test/v1/", apiKey: "" }).url).toBe("https://service.test");
    expect(serviceOrigin("https://service.test:8443/proxy")).toBe("https://service.test/*");
  });
  it.each(["file:///tmp/service", "ftp://service.test", "https://key@service.test", "https://service.test/?key=secret", "https://service.test/#key", "bad"])("拒绝不安全或无效地址 %s", url => {
    expect(() => normalizeSettings({ url, apiKey: "" })).toThrow();
  });
  it("空地址关闭转写并清除密钥和模型", () => expect(normalizeSettings({ url: " ", apiKey: "old", model: "large-v3" })).toEqual({ url: "", apiKey: "", model: "" }));
  it("规范化保存后清空密钥仍需显式确认无需鉴权", () => {
    const saved = normalizeSettings(normalizeSettings({ url: "https://service.test", apiKey: " key ", model: "large-v3" }));
    expect(saved).toEqual({ url: "https://service.test", apiKey: "key", model: "large-v3", apiKeyRequired: true });
    const cleared = { ...saved, apiKey: " " };
    expect(() => normalizeSettings(cleared)).toThrow("请重新填写 API key，或明确确认服务无需鉴权。");
    const confirmed = normalizeSettings({ ...cleared, apiKeyRequired: false });
    expect(confirmed).toEqual({ url: "https://service.test", apiKey: "", model: "large-v3", apiKeyRequired: false });
    expect(normalizeSettings(confirmed)).toEqual(confirmed);
    expect(normalizeSettings({ ...cleared, url: " " })).toEqual({ url: "", apiKey: "", model: "" });
  });
  it("旧配置与空模型保留默认行为，显式模型去掉首尾空格", () => {
    expect(transcriptionModel(normalizeSettings({ url: "https://service.test", apiKey: "" }))).toBe("whisper-1");
    expect(transcriptionModel({ model: " " })).toBe("whisper-1");
    expect(normalizeSettings({ url: "https://service.test", apiKey: "", model: " large-v3 " }).model).toBe("large-v3");
    expect(() => normalizeSettings({ url: "https://service.test", apiKey: "", model: "large\nv3" })).toThrow("模型 ID");
  });
  it.each(["https://*/", "http://*.example.com", "https://%2A/"])("通配主机在权限请求前被拒绝：%s", url => {
    expect(() => normalizeSettings({ url, apiKey: "" })).toThrow("通配");
    expect(() => serviceOrigin(url)).toThrow("通配");
  });
  it("刷新、换标签页、追踪参数不影响同一分 P 缓存，分 P 与视频隔离", () => {
    const key = transcriptionKey(source);
    expect(transcriptionKey({ ...source, tabId: 99, frameId: 20, pageUrl: "https://www.bilibili.com/video/BVtest?p=2&vd_source=second" })).toBe(key);
    expect(transcriptionKey({ ...source, pageUrl: "https://www.bilibili.com/video/BVtest?p=1" })).not.toBe(key);
    expect(transcriptionKey({ ...source, pageUrl: "https://www.bilibili.com/video/BVother?p=2" })).not.toBe(key);
    expect(transcriptionKey({ ...source, index: 1 })).not.toBe(key);
  });
  it("YouTube 多种链接按视频 ID 缓存", () => {
    const key = transcriptionKey({ ...source, pageUrl: "https://www.youtube.com/watch?v=one&t=30" });
    expect(transcriptionKey({ ...source, pageUrl: "https://m.youtube.com/watch?v=one" })).toBe(key);
    expect(transcriptionKey({ ...source, pageUrl: "https://www.youtube.com/shorts/one" })).toBe(key);
  });
});

describe("媒体缓存隔离", () => {
  it("同页媒体切换与相同 URL 的双 iframe 不串缓存，同媒体跨标签仍复用", () => {
    const a = { ...source, pageUrl: "https://player.test/embed", mediaIdentity: "media:https://player.test/a.mp4" };
    const b = { ...a, mediaIdentity: "media:https://player.test/b.mp4" };
    expect(transcriptionKey(a)).not.toBe(transcriptionKey(b));
    expect(transcriptionKey({ ...a, frameId: 1 })).not.toBe(transcriptionKey({ ...b, frameId: 2 }));
    expect(transcriptionKey({ ...a, tabId: 99, frameId: 41 })).toBe(transcriptionKey(a));
  });
  it("Bilibili 按 BV/CID 区分真实媒体，AV/BV 入口与分享参数不影响同媒体缓存", () => {
    const a = { ...source, mediaIdentity: "bilibili:BVtest:100" };
    expect(transcriptionKey(a)).toBe(transcriptionKey({ ...a, pageUrl: "https://www.bilibili.com/video/av123" }));
    expect(transcriptionKey(a)).not.toBe(transcriptionKey({ ...a, mediaIdentity: "bilibili:BVtest:200" }));
  });
});

describe("转写模型发现与手动配置", () => {
  const settings = { url: "https://service.test/proxy", apiKey: "key", model: "custom-transcriber" };
  it("Local Transcribe 从配置读取可选模型和默认值，读取不受当前手填模型影响", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok" }))
      .mockResolvedValueOnce(Response.json({ models: ["base", "large-v3", "base", null, ""], default_model: "base" }));
    vi.stubGlobal("fetch", fetch);
    expect(await listTranscribeModels(settings)).toEqual({ kind: "local", models: ["base", "large-v3"], defaultModel: "base" });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([settings.url + "/health", settings.url + "/api/config"]);
  });
  it("兼容服务列表不推断模型能力，保留任意模型 ID 并过滤无效项", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "custom-transcriber" }, null, { id: 4 }, { id: "" }, { id: "chat-model" }, { id: "custom-transcriber" }] })));
    expect(await listTranscribeModels(settings)).toEqual({ kind: "openai", models: ["custom-transcriber", "chat-model"] });
  });
  it.each([404, 405, 403, 501])("模型列表 HTTP %s 不影响手填模型测试，上传探测携带所填模型", async status => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/health")) return new Response("", { status: 404 });
      if (url.endsWith("/v1/models")) return new Response("", { status });
      expect(url).toBe(settings.url + "/v1/audio/transcriptions");
      const body = init.body as FormData;
      expect(body.get("model")).toBe("custom-transcriber");
      expect(body.get("response_format")).toBe("verbose_json");
      expect(body.has("file")).toBe(false);
      return Response.json({ error: { message: "file is required" } }, { status: 400 });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(listTranscribeModels(settings)).rejects.toThrow();
    await expect(testTranscribeService(settings)).resolves.toBe("openai");
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/v1/models"))).toHaveLength(1);
  });
  it("Local Transcribe 测试使用所选模型，并在上传前拒绝已知不支持的模型", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/health")) return Response.json({ service: "local-transcribe", status: "ok" });
      if (url.endsWith("/api/config")) return Response.json({ models: ["base", "large-v3"], default_model: "base" });
      expect(url).toBe(settings.url + "/api/jobs");
      expect((init.body as FormData).get("model")).toBe("large-v3");
      expect((init.body as FormData).has("file")).toBe(false);
      return Response.json({ detail: [{ type: "missing", loc: ["body", "file"] }] }, { status: 422 });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(testTranscribeService({ ...settings, model: "large-v3" })).resolves.toBe("local");
    await expect(testTranscribeService(settings)).rejects.toThrow("不支持所填模型");
    expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });
});

describe("转写服务协议", () => {
  it.each(["local", "openai"])("%s 服务发现或模型列表的无效 JSON 不暴露响应片段", async kind => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/health")) return kind === "local" ? Response.json({ service: "local-transcribe", status: "ok" }) : new Response("", { status: 404 });
      return new Response("SYNTHETIC_PRIVATE_RESPONSE is malformed JSON");
    });
    vi.stubGlobal("fetch", fetch);
    const settings = { url: "https://service.test", apiKey: "" };
    const expected = { message: "转写服务未返回有效 JSON，请检查服务状态后重试。" };
    await expect(listTranscribeModels(settings)).rejects.toMatchObject(expected);
    if (kind === "local") await expect(serviceKind(settings)).rejects.toMatchObject(expected);
    expect(fetch.mock.calls.some(([url]) => url.endsWith(kind === "local" ? "/api/config" : "/v1/models"))).toBe(true);
  });
  it("可取消的服务检测仍有网络超时，不会永久停在连接中", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })).mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok" }));
      vi.stubGlobal("fetch", fetch);
      const outcome = expect(serviceKind({ url: "https://service.test", apiKey: "" }, new AbortController().signal))
        .rejects.toThrow("无法连接");
      await vi.advanceTimersByTimeAsync(24001);
      await outcome;
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it("配置取消时服务检测立即结束，不再尝试兼容协议", async () => {
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const outcome = expect(serviceKind({ url: "https://service.test", apiKey: "" }, controller.signal)).rejects.toThrow();
    controller.abort();
    await outcome;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("仅向配置服务发 Bearer，不带站点 cookie，不跟随重定向", async () => {
    const fetch = vi.fn(async () => new Response("{}")); vi.stubGlobal("fetch", fetch);
    await serviceFetch({ url: "https://service.test/proxy", apiKey: "secret" }, "/v1/models");
    expect(fetch.mock.calls[0]).toEqual(["https://service.test/proxy/v1/models", expect.objectContaining({ credentials: "omit", redirect: "error" })]);
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toEqual(new Headers({ Authorization: "Bearer secret" }));
  });
  it("无 key 时不发送 Authorization", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => { expect(new Headers(init.headers).has("Authorization")).toBe(false); return new Response("{}"); });
    vi.stubGlobal("fetch", fetch);
    await serviceFetch({ url: "http://localhost:43187", apiKey: "" }, "/health");
  });
  it("检测 local-transcribe 时验证受保护接口", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok" })).mockResolvedValueOnce(Response.json({ models: ["base"] }));
    vi.stubGlobal("fetch", fetch);
    expect(await serviceKind({ url: "http://localhost:43187", apiKey: "" })).toBe("local");
    expect(fetch.mock.calls[1][0]).toBe("http://localhost:43187/api/config");
  });
  it("兼容协议不依赖模型列表或 whisper-1 被列出，不触发转写", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    expect(await serviceKind({ url: "https://service.test", apiKey: "key" })).toBe("openai");
    expect(fetch.mock.calls).toHaveLength(1);
  });
  it("鉴权错误不暴露服务器正文中的 key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("secret", { status: 401 })));
    await expect(serviceFetch({ url: "https://service.test", apiKey: "secret" }, "/v1/models")).rejects.toThrow("请检查 API key");
  });
  it("403 Origin 拒绝不误报 API key，输出当前扩展的明确授权参数", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "testid", getURL: () => "chrome-extension://testid/" } });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ detail: "Origin is not allowed. Configure --allow-origin." }, { status: 403 })));
    await expect(serviceFetch({ url: "http://localhost:43187", apiKey: "" }, "/api/jobs", { method: "POST" }))
      .rejects.toThrow("--allow-origin chrome-extension://testid");
  });
  it("普通 403 不归因于 key，也不展示可能含凭据的响应正文", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("secret", { status: 403 })));
    await expect(serviceFetch({ url: "https://service.test", apiKey: "secret" }, "/api/jobs"))
      .rejects.toThrow("转写服务拒绝了此请求（HTTP 403），请检查服务的来源白名单或访问策略。");
  });
  it("GET 成功但上传 Origin 被拒绝时，测试连接必须失败", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok" }))
      .mockResolvedValueOnce(Response.json({ default_model: "base" }))
      .mockResolvedValueOnce(Response.json({ detail: "Origin is not allowed. Configure --allow-origin." }, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    await expect(testTranscribeService({ url: "http://localhost:43187", apiKey: "" })).rejects.toThrow("Origin");
    expect(fetch.mock.calls[2][0]).toBe("http://localhost:43187/api/jobs");
    expect(fetch.mock.calls[2][1].method).toBe("POST");
    expect(Array.from(fetch.mock.calls[2][1].body.entries())).toEqual([["model", "whisper-1"]]);
  });
  it("无 key 服务通过无文件 POST 验证，不创建音频任务", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok", auth_required: false }))
      .mockResolvedValueOnce(Response.json({ default_model: "base" }))
      .mockResolvedValueOnce(Response.json({ detail: [{ type: "missing", loc: ["body", "file"] }] }, { status: 422 }));
    vi.stubGlobal("fetch", fetch);
    expect(await testTranscribeService({ url: "http://localhost:43187", apiKey: "" })).toBe("local");
    expect(fetch.mock.calls.every(([, init]) => !new Headers(init.headers).has("Authorization"))).toBe(true);
  });
  it("识别 Local Transcribe 后，其鉴权错误不会被协议回退覆盖", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok" }))
      .mockResolvedValueOnce(Response.json({ detail: "API key required or invalid." }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(serviceKind({ url: "http://localhost:43187", apiKey: "" })).rejects.toThrow("401");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("兼容服务测试上传接口，并识别缺少 file 的有效验证响应", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: { message: "file is required" } }, { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    expect(await testTranscribeService({ url: "https://service.test", apiKey: "key" })).toBe("openai");
    expect(fetch.mock.calls[1][0]).toBe("https://service.test/v1/audio/transcriptions");
    expect(fetch.mock.calls[1][1].body.get("model")).toBe("whisper-1");
    expect(fetch.mock.calls[1][1].body.get("response_format")).toBe("verbose_json");
    expect(fetch.mock.calls[1][1].body.has("file")).toBe(false);
  });
  it("无关的 422 不能伪装为上传检查成功", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ service: "local-transcribe", status: "ok" }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ detail: [{ type: "missing", loc: ["body", "model"] }] }, { status: 422 }));
    vi.stubGlobal("fetch", fetch);
    await expect(testTranscribeService({ url: "http://localhost:43187", apiKey: "" })).rejects.toThrow("未能验证音频上传接口");
  });
  it.each(["model", "response_format"])("缺少 file 的同时 %s 校验失败时不误报连接成功", async field => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ detail: [
        { type: "missing", loc: ["body", "file"] },
        { type: "literal_error", loc: ["body", field], msg: "unsupported value" },
      ] }, { status: 422 })));
    await expect(testTranscribeService({ url: "https://service.test", apiKey: "", model: "custom-model" })).rejects.toThrow("未能验证音频上传接口");
  });
  it("只接受有效时间戳，不把纯文本伪装成完整字幕", () => {
    expect(transcriptionCues({ segments: [{ start: 2, end: 4, text: "第二句" }, { start: 0, end: 1, text: "第一句" }, { start: -1, end: 3, text: "bad" }] })).toEqual([{ start: 0, end: 1, text: "第一句" }, { start: 2, end: 4, text: "第二句" }]);
    expect(() => transcriptionCues({ text: "没有时间戳" })).toThrow("时间戳");
    expect(() => transcriptionCues({ segments: [] })).toThrow("未识别");
  });
});
