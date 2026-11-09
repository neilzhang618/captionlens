import { chatCompletion, requireAISettings, sameAISettings, type AISettings } from "./ai";
import { parseSummary, summaryKey, summaryMessages, type SummaryInput, type SummaryRecord } from "./summary";

type Task = { record: SummaryRecord; settings: AISettings; controller: AbortController; done: Promise<void> };
type Store = {
  get: (key: string, touch?: boolean) => Promise<SummaryRecord | undefined>;
  put: (record: SummaryRecord) => Promise<void>;
  settings: () => Promise<AISettings>;
};
const changedMessage = "AI 连接或模型已更改，旧任务已停止，请重新生成。";

export function createSummaryJobs(store: Store) {
  const running = new Map<string, Task>();
  const starting = new Map<string, Promise<SummaryRecord>>();

  async function run(input: SummaryInput, task: Task) {
    const { record, settings, controller } = task;
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(new Error("AI 总结等待超时，请重试或更换模型。")), 180000);
    try {
      // Recheck after asynchronous startup and before publishing the response.
      if (!sameAISettings(settings, await store.settings())) throw new Error(changedMessage);
      signal.throwIfAborted();
      const text = await chatCompletion(settings, summaryMessages(input), signal);
      signal.throwIfAborted();
      const summary = parseSummary(text, input.cues);
      if (!sameAISettings(settings, await store.settings())) throw new Error(changedMessage);
      signal.throwIfAborted();
      record.summary = summary;
      record.summaryModel = settings.model;
      record.status = "ready";
      record.message = "总结已生成";
    } catch (error) {
      record.status = "error";
      record.message = error instanceof Error ? error.message : "AI 总结失败，请重试。";
    } finally {
      clearTimeout(timeout);
      record.updatedAt = Date.now();
      try {
        await store.put(record);
        if (running.get(record.key) === task) running.delete(record.key);
      } catch {
        record.status = "error";
        record.message = "总结缓存保存失败，请检查磁盘空间后重试。";
      }
      // Keep failed writes in memory so polling never reports an endless task.
    }
  }

  async function read(key: string, touch = false): Promise<SummaryRecord | undefined> {
    const start = starting.get(key);
    if (start) await start;
    const active = running.get(key);
    if (active) return active.record;
    const saved = await store.get(key, touch);
    if (saved?.status === "running") {
      const interrupted: SummaryRecord = { ...saved, status: "error", updatedAt: Date.now(),
        message: "上次总结已中断，请手动重新生成。" };
      await store.put(interrupted);
      return interrupted;
    }
    return saved;
  }

  async function start(input: SummaryInput, regenerate = false): Promise<SummaryRecord> {
    const key = await summaryKey(input);
    const pending = starting.get(key);
    if (pending) return pending;
    const active = running.get(key);
    if (active?.record.status === "running") return active.record;
    const operation = (async () => {
      if (active) await active.done;
      const saved = active?.record ?? await store.get(key, true);
      if (saved?.status === "ready" && !regenerate) return saved;
      const settings = await store.settings();
      requireAISettings(settings);
      const record: SummaryRecord = { key, status: "running", message: "正在生成 AI 总结…", model: settings.model,
        updatedAt: Date.now(), summary: saved?.summary, summaryModel: saved?.summaryModel ?? saved?.model };
      await store.put(record);
      const task: Task = { record, settings, controller: new AbortController(), done: Promise.resolve() };
      running.set(key, task);
      task.done = run(input, task);
      return record;
    })();
    starting.set(key, operation);
    try { return await operation; } finally { starting.delete(key); }
  }

  async function cancel(key: string) {
    if (starting.has(key)) await starting.get(key);
    const task = running.get(key);
    if (task?.record.status === "running") {
      task.controller.abort(new Error("已停止生成，可重新尝试。"));
      await task.done;
    }
    return read(key);
  }

  function settingsChanged(settings: AISettings) {
    for (const task of running.values()) {
      if (task.record.status === "running" && !sameAISettings(task.settings, settings))
        task.controller.abort(new Error(changedMessage));
    }
  }
  return { start, read, cancel, settingsChanged };
}
