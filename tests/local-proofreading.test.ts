import { describe, expect, it, vi } from "vitest";
import { findCachedLocalJob, proofreadLocalJob, type LocalJob } from "../src/lib/local-proofreading";
import { ServiceRequestError, type Transcription } from "../src/lib/transcribe";

const original = [{ start: 0, end: 2, text: "歡迎收聽第669期。" }, { start: 2, end: 4, text: "學習中文。" }];
const corrected = [{ start: 0, end: 2, text: "欢迎收听第669期。" }, { start: 2, end: 4, text: "学习中文。" }];
const raw: LocalJob = { id: "job-669", status: "completed", result: { segments: original } };
const complete: LocalJob = { ...raw, proofreading: { status: "completed", result: { segments: corrected } } };
const record = (): Transcription => ({ key: "video-669", status: "ready", message: "cached", updatedAt: 0, cues: structuredClone(original), originalCues: structuredClone(original) });
const options = (request = vi.fn()) => ({ request, update: vi.fn(async () => {}), verify: vi.fn(async () => {}), wait: vi.fn(async () => {}), signal: new AbortController().signal });

describe("Local Transcribe AI 校对接入", () => {
  it("转写完成后提交一次校对，等待完成后使用校对文字并保留原始时间戳和原文", async () => {
    const saved = record();
    const request = vi.fn().mockResolvedValueOnce({ configured: true })
      .mockResolvedValueOnce({ ...raw, proofreading: { status: "queued" } })
      .mockResolvedValueOnce({ ...raw, proofreading: { status: "running", progress: 50 } })
      .mockResolvedValueOnce(complete);
    const deps = options(request);
    await proofreadLocalJob("job-669", raw, saved, deps);
    expect(request.mock.calls).toEqual([["/api/proofreading/settings"], ["/api/jobs/job-669/proofread", { method: "POST" }], ["/api/jobs/job-669"], ["/api/jobs/job-669"]]);
    expect(saved.cues).toEqual(corrected);
    expect(saved.originalCues).toEqual(original);
    expect(saved.version).toBe("proofread");
    expect(saved.proofreadingAttempted).toBe(true);
    expect(deps.update.mock.calls.flat().join(" ")).toContain("50%");
  });
  it("已完成的校对直接复用，不重发请求，也不读取模型或密钥", async () => {
    const saved = record(), deps = options();
    await proofreadLocalJob("job-669", complete, saved, deps);
    expect(saved.cues).toEqual(corrected);
    expect(deps.request).not.toHaveBeenCalled();
  });
  it("浏览器重启后继续轮询已经运行的校对，不重复 POST", async () => {
    const deps = options(vi.fn().mockResolvedValue(complete));
    await proofreadLocalJob("job-669", { ...raw, proofreading: { status: "running" } }, record(), deps);
    expect(deps.request.mock.calls).toEqual([["/api/jobs/job-669"]]);
  });
  it("另一个客户端已经启动校对时接受 409 并接续查询", async () => {
    const deps = options(vi.fn().mockResolvedValueOnce({ configured: true }).mockRejectedValueOnce(new ServiceRequestError("busy", 409)).mockResolvedValueOnce(complete));
    const saved = record();
    await proofreadLocalJob("job-669", raw, saved, deps);
    expect(saved.version).toBe("proofread");
  });
  it("未配置校对时保留原文并明确提示，不另找模型或服务", async () => {
    const saved = record(), deps = options(vi.fn().mockResolvedValue({ configured: false }));
    await expect(proofreadLocalJob("job-669", raw, saved, deps)).rejects.toThrow("尚未配置");
    expect(saved.cues).toEqual(original);
    expect(deps.request).toHaveBeenCalledTimes(1);
  });
  it("失败状态不会因刷新自动重试，也不覆盖原文", async () => {
    const saved = record(), deps = options();
    await expect(proofreadLocalJob("job-669", { ...raw, proofreading: { status: "failed" } }, saved, deps)).rejects.toThrow("未完成");
    expect(saved.cues).toEqual(original);
    expect(deps.request).not.toHaveBeenCalled();
  });
  it("请求回执丢失且服务没有校对记录时不自动重复计费", async () => {
    const saved = { ...record(), proofreadingAttempted: true };
    const deps = options(vi.fn().mockResolvedValue({ configured: true }));
    await expect(proofreadLocalJob("job-669", raw, saved, deps)).rejects.toThrow("未确认");
    expect(deps.request).toHaveBeenCalledTimes(1);
  });
  it("校对失败但服务保留前次成功结果时仍可使用，并显示失败提示", async () => {
    const saved = record();
    await proofreadLocalJob("job-669", { ...complete, proofreading: { ...complete.proofreading, status: "failed" } }, saved, options());
    expect(saved.cues).toEqual(corrected);
    expect(saved.proofreadingError).toContain("上次成功");
  });
  it.each([[], [corrected[0]], [{ ...corrected[0], end: 3 }, corrected[1]]].map(segments => ({ segments })))("不接受缺失或篡改时间戳的校对片段", async ({ segments }) => {
    const saved = record();
    await expect(proofreadLocalJob("job-669", { ...raw, proofreading: { status: "completed", result: { segments } } }, saved, options())).rejects.toThrow();
    expect(saved.cues).toEqual(original);
  });
  it("核验配置期间取消不能发布返回结果", async () => {
    const saved = record(), controller = new AbortController();
    const deps = { ...options(), signal: controller.signal, verify: async () => { controller.abort(); } };
    await expect(proofreadLocalJob("job-669", complete, saved, deps)).rejects.toThrow();
    expect(saved.cues).toEqual(original);
  });
});

describe("旧字幕缓存与服务端校对同步", () => {
  it("按全部字幕内容和时间戳找回唯一任务，不依赖文件名或最新任务", async () => {
    const request = vi.fn().mockResolvedValueOnce({ service: "local-transcribe", status: "ok" })
      .mockResolvedValueOnce({ jobs: [{ id: "unrelated", status: "completed" }, raw] })
      .mockResolvedValueOnce({ ...raw, result: { segments: [{ ...original[0], text: "other" }] } })
      .mockResolvedValueOnce(complete);
    expect(await findCachedLocalJob(record(), request)).toEqual({ id: "job-669", job: complete });
    expect(request.mock.calls.every(([, init]) => !init)).toBe(true);
  });
  it("重复内容无法唯一匹配时不串用其他视频的校对", async () => {
    const request = vi.fn().mockResolvedValueOnce({ service: "local-transcribe", status: "ok" })
      .mockResolvedValueOnce({ jobs: [raw, { ...raw, id: "other" }] }).mockResolvedValue(complete);
    expect(await findCachedLocalJob(record(), request)).toBeUndefined();
  });
  it("持有 ID 时仅查询该任务，使用保存的原文验证已校对缓存", async () => {
    const request = vi.fn().mockResolvedValue(complete);
    expect(await findCachedLocalJob({ ...record(), localJobId: "job-669", cues: corrected, version: "proofread" }, request)).toEqual({ id: "job-669", job: complete });
    expect(request.mock.calls).toEqual([["/api/jobs/job-669"]]);
  });
  it("即使 ID 一致，原文不匹配也不替换缓存", async () => {
    const request = vi.fn().mockResolvedValue({ ...raw, result: { segments: corrected } });
    expect(await findCachedLocalJob({ ...record(), localJobId: "job-669" }, request)).toBeUndefined();
  });
  it("通用转写 API 缓存不调用 Local Transcribe 专用接口", async () => {
    const request = vi.fn();
    expect(await findCachedLocalJob({ ...record(), protocol: "openai" }, request)).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
});
