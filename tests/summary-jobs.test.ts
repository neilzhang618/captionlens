import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSummaryJobs } from "../src/lib/summary-jobs";
import { summaryKey, summaryMessages, type SummaryInput, type SummaryRecord } from "../src/lib/summary";

const input: SummaryInput = { document: "video-a", title: "A", cues: [{ start: 2.5, end: 5, text: "point" }] };
const answer = { markdown: "# 概览\n\n## 主题\n\n细节 [00:02](#t=2.5)" };
const response = () => Response.json({ choices: [{ message: { content: answer.markdown } }] });
let records: Map<string, SummaryRecord>;
let settings: { url: string; apiKey: string; model: string };
let jobs: ReturnType<typeof createSummaryJobs>;
let fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
let release: () => void;

beforeEach(() => {
  records = new Map();
  settings = { url: "https://ai.test/v1", apiKey: "fixture-key", model: "fixture-model" };
  jobs = createSummaryJobs({
    get: async key => structuredClone(records.get(key)),
    put: async record => { records.set(record.key, structuredClone(record)); },
    settings: async () => ({ ...settings }),
  });
  fetch = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
async function settled(key: string) {
  await vi.waitFor(() => expect(records.get(key)?.status).not.toBe("running"));
  return jobs.read(key);
}
function hold() {
  fetch.mockImplementationOnce((_url, init) => new Promise((resolve, reject) => {
    release = () => resolve(response());
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
}

describe("summary tasks", () => {
  it("deduplicates concurrent panels and reuses a complete cached summary", async () => {
    hold();
    const [one, two] = await Promise.all([jobs.start(input), jobs.start(input)]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(one.key).toBe(two.key);
    release();
    expect((await settled(one.key))?.summary).toEqual(answer);
    await jobs.start(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    await jobs.start(input, true);
    await settled(one.key);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    { overview: "旧总结", points: [{ cueIndex: 0, title: "主题", detail: "旧模型已经完成的总结" }] },
    { markdown: "# 缓存总结\n\n正文 [00:00](#t=0)" },
  ])("reads an existing cache above the new prompt budget and keeps it if regeneration fails (%j)", async summary => {
    const large: SummaryInput = { document: "youtube:fixture", title: "长视频",
      videoUrl: "https://www.youtube.com/watch?v=fixture",
      cues: Array.from({ length: 2000 }, (_, i) => ({ start: i * 2, end: i * 2 + 2, text: "a".repeat(26) })) };
    // Older cache keys predate videoUrl and the Markdown prompt.
    const key = await summaryKey({ ...large, videoUrl: undefined });
    const saved: SummaryRecord = { key, status: "ready", message: "已完成", model: "old-model", updatedAt: 1, summary };
    records.set(key, saved);
    expect(() => summaryMessages(large)).toThrow("提示词过长");
    expect(await jobs.start(large)).toEqual(saved);
    expect(fetch).not.toHaveBeenCalled();
    await jobs.start(large, true);
    expect(await settled(key)).toMatchObject({ status: "error", message: expect.stringContaining("提示词过长"),
      summary, summaryModel: "old-model" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("cancels a request and permits an explicit retry", async () => {
    hold();
    const record = await jobs.start(input);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect((await jobs.cancel(record.key))?.message).toContain("停止");
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await jobs.start(input, true);
    expect((await settled(record.key))?.status).toBe("ready");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("stops old requests when connection/model changes and does not publish their response", async () => {
    hold();
    const record = await jobs.start(input);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    settings = { ...settings, model: "new-model" };
    jobs.settingsChanged(settings);
    expect((await settled(record.key))?.message).toContain("更改");
    release();
    expect((await jobs.read(record.key))?.summary).toBeUndefined();
    await jobs.start(input, true);
    expect((await settled(record.key))?.model).toBe("new-model");
  });
  it("rechecks settings even if a change notification was missed", async () => {
    hold();
    const record = await jobs.start(input);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    settings = { ...settings, url: "https://new.test/v1" };
    release();
    const done = await settled(record.key);
    expect(done?.status).toBe("error");
    expect(done?.summary).toBeUndefined();
  });
  it("marks an interrupted persistent task as retryable instead of submitting it again", async () => {
    const key = await summaryKey(input);
    records.set(key, { key, status: "running", message: "old task", model: "old", updatedAt: 0 });
    expect((await jobs.read(key))?.message).toContain("中断");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps previous summary and model when regeneration fails", async () => {
    const record = await jobs.start(input);
    await settled(record.key);
    settings.model = "new-model";
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "{}" } }] }));
    await jobs.start(input, true);
    const failed = await settled(record.key);
    expect(failed?.status).toBe("error");
    expect(failed?.summary).toEqual(answer);
    expect(failed?.summaryModel).toBe("fixture-model");
  });
  it("does not reuse or overwrite a summary for a different subtitle revision", async () => {
    hold();
    const old = await jobs.start(input);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const next = await jobs.start({ ...input, cues: [{ start: 18, end: 20, text: "new subtitles" }] });
    expect(next.key).not.toBe(old.key);
    await settled(next.key);
    release();
    await settled(old.key);
    expect(records.size).toBe(2);
  });
  it("fails promptly when no connection is configured", async () => {
    settings.url = "";
    await expect(jobs.start(input)).rejects.toThrow("配置");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("times out stalled requests", async () => {
    vi.useFakeTimers();
    hold();
    const record = await jobs.start(input);
    await vi.advanceTimersByTimeAsync(180001);
    expect((await jobs.read(record.key))?.message).toContain("超时");
  });
});
