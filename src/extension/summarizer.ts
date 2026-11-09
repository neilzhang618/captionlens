import { chatCompletion } from "../lib/ai";
import { createSummaryJobs } from "../lib/summary-jobs";
import { getSummary, putSummary, recoverInterruptedSummaries } from "../lib/summary-db";
import { summaryKey } from "../lib/summary";

let recovered: Promise<void> | undefined;
const initialize = () => recovered ??= recoverInterruptedSummaries().catch(error => {
  recovered = undefined;
  throw error;
});
const jobs = createSummaryJobs({
  get: async (key, touch) => { await initialize(); return getSummary(key, touch); },
  put: async record => { await initialize(); await putSummary(record); },
  settings: async () => {
    const reply = await chrome.runtime.sendMessage({ type: "aiSettings" });
    if (!reply?.ok) throw new Error(reply?.error || "无法读取 AI 设置，请重新保存设置。");
    return reply.data;
  },
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "summarizer" || sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (message.type === "settingsChanged") {
    jobs.settingsChanged(message.settings);
    respond({ ok: true });
    return false;
  }
  const handle = async () => {
    if (message.type === "summaryPrepare") {
      const key = await summaryKey(message.input);
      return { key, record: await jobs.read(key, true) };
    }
    if (message.type === "summaryStart") return jobs.start(message.input, message.regenerate);
    if (message.type === "summaryRead") return jobs.read(message.key);
    if (message.type === "summaryCancel") return jobs.cancel(message.key);
    if (message.type === "testAI") {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error("AI 连接测试超时，请检查模型和服务。")), 60000);
      try {
        await chatCompletion(message.settings, [{ role: "user", content: "Reply with exactly OK." }], controller.signal);
        return true;
      } finally { clearTimeout(timeout); }
    }
    throw new Error("不支持的 AI 操作。");
  };
  void handle().then(data => respond({ ok: true, data })).catch(error => respond({
    ok: false, error: error instanceof Error ? error.message : "AI 操作失败，请重试。",
  }));
  return true;
});
