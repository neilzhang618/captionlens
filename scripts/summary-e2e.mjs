import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const temporary = await mkdtemp(resolve(tmpdir(), "captionlens-summary-"));
const extension = resolve(temporary, "extension");
await cp(resolve(root, "dist"), extension, { recursive: true });
const manifest = JSON.parse(await readFile(resolve(extension, "manifest.json"), "utf8"));
assert(!manifest.host_permissions.some(origin => origin.includes("://*")));
// Only this temporary test extension pre-grants fixture hosts. No user profile
// or production permission is changed to bypass native permission dialogs.
manifest.host_permissions.push("http://127.0.0.1/*", "http://captionlens.test/*");
await writeFile(resolve(extension, "manifest.json"), JSON.stringify(manifest));

const requests = [];
let mode = "normal", held;
const server = createServer(async (req, res) => {
  const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== "Bearer fixture-key") return json({}, 401);
  if (req.url === "/v1/models") return json({ data: [{ id: "fixture-text" }, { id: "fixture-new" }] });
  if (req.url !== "/v1/chat/completions") return json({}, 404);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (body.messages[0]?.content === "Reply with exactly OK.") return json({ choices: [{ message: { content: "OK" } }] });
  requests.push(body);
  const subtitles = JSON.parse(body.messages[1].content).subtitles;
  const first = subtitles[0], second = subtitles[Math.min(1, subtitles.length - 1)];
  const content = mode === "invalid" ? "{}" : "# 视频总结\n\n这是一份基于字幕的中文概览（" + body.model + "）。\n\n## 开场与方法\n\n" +
    "开场观点 " + first.timestamp + "(" + first.link + ") 与后面的关键方法 " + second.timestamp + "(" + second.link + ") 相互呼应。\n\n" +
    "## 小结\n\n- **理解**视频的主要内容。\n- 从对应片段回看细节。";
  const finish = () => json({ choices: [{ message: { content } }] });
  if (mode === "hold") held = finish;
  else finish();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = "http://127.0.0.1:" + server.address().port;
let context;
const results = [];
async function until(fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 70)); }
  throw new Error("Summary condition timed out");
}
async function test(name, fn) { await fn(); results.push(name); console.log("PASS " + name); }
try {
  context = await chromium.launchPersistentContext(resolve(temporary, "profile"), {
    channel: "chromium", headless: true, viewport: { width: 1200, height: 900 },
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  const errors = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const options = await context.newPage();
  await options.goto("chrome-extension://" + id + "/options.html");
  const ai = options.locator("#ai-settings");
  const call = (type, fields = {}) => options.evaluate(async ({ type, fields }) => {
    const reply = await chrome.runtime.sendMessage({ type, ...fields });
    if (!reply?.ok) throw new Error(reply?.error || "no reply");
    return reply.data;
  }, { type, fields });
  const media = await readFile(resolve(root, "dist/demo.mp4"));
  await context.route("http://captionlens.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/video.mp4") {
      const range = route.request().headers().range?.match(/bytes=(\d+)-(\d*)/);
      const start = Number(range?.[1] ?? 0), end = range?.[2] ? Math.min(+range[2], media.length - 1) : media.length - 1;
      return route.fulfill({ status: range ? 206 : 200, contentType: "video/mp4", body: media.subarray(start, end + 1),
        headers: { "accept-ranges": "bytes", ...(range ? { "content-range": "bytes " + start + "-" + end + "/" + media.length } : {}) } });
    }
    if (path === "/subtitles.vtt") return route.fulfill({ contentType: "text/vtt", body:
      "WEBVTT\n\n00:00.000 --> 00:04.000\nOpening thought\n\n00:12.500 --> 00:16.000\nA useful method\n\n00:35.000 --> 00:40.000\nConclusion\n" });
    return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><title>Summary fixture</title><video src="/video.mp4" controls style="width:500px"><track kind="subtitles" label="English" srclang="en" src="/subtitles.vtt" default></video>' });
  });
  async function video(path = "/watch") {
    const page = await context.newPage();
    await page.goto("http://captionlens.test" + path);
    const tabId = await worker.evaluate(url => chrome.tabs.query({}).then(tabs => tabs.filter(tab => tab.url === url).sort((a, b) => b.id - a.id)[0]?.id), page.url());
    await call("openEmbedded", { tabId });
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 3);
    return { page, host: page.locator("#captionlens-embedded"), tabId };
  }
  const first = await video();

  await test("opening the AI tab waits for a click; missing configuration is actionable", async () => {
    assert.equal(requests.length, 0);
    const tab = first.host.getByRole("button", { name: "AI总结", exact: true });
    await tab.evaluate(button => button.click());
    assert.equal(await tab.getAttribute("aria-pressed"), "false", "Host-page synthetic events must not activate AI");
    await first.host.getByRole("button", { name: "AI总结", exact: true }).click();
    await first.host.getByRole("button", { name: "生成总结", exact: true }).waitFor();
    await first.page.waitForTimeout(1700);
    assert.equal(requests.length, 0);
    assert.equal(await first.host.getByRole("alert").count(), 0);
    await first.host.getByRole("button", { name: "生成总结", exact: true }).click();
    await first.host.getByRole("alert").filter({ hasText: "配置 AI" }).waitFor();
    await new Promise(resolve => setTimeout(resolve, 1700));
    assert.equal(requests.length, 0);
    assert(await first.host.getByRole("alert").filter({ hasText: "配置 AI" }).isVisible());
  });
  await test("AI rejects remote HTTP before permission or persistence and discloses the complete payload", async () => {
    const before = await worker.evaluate(() => chrome.permissions.getAll());
    await ai.getByLabel("AI API key", { exact: false }).fill("fixture-private-key");
    await ai.getByLabel("总结模型", { exact: true }).fill("fixture-text");
    for (const [index, action] of ["读取模型", "测试 AI 连接", "保存 AI 设置"].entries()) {
      await ai.getByLabel("AI 服务地址", { exact: true }).fill("http://private" + index + ".example.com/v1");
      await ai.getByRole("alert").waitFor({ state: "hidden" });
      await ai.getByRole("button", { name: action, exact: true }).click();
      const alert = ai.getByRole("alert").filter({ hasText: "HTTPS" });
      await alert.waitFor();
      assert(!(await alert.innerText()).includes("fixture-private-key"));
      assert.deepEqual(await worker.evaluate(() => chrome.permissions.getAll()), before);
      assert.equal(await worker.evaluate(() => chrome.storage.local.get("aiSettings:v1").then(value => value["aiSettings:v1"])), undefined);
    }
    assert(await ai.locator(".intro").isVisible());
    const disclosure = await ai.locator(".intro").innerText();
    for (const field of ["视频标题", "视频地址", "时间戳", "时间链接", "Local Transcribe"]) assert(disclosure.includes(field));
    assert(await ai.locator("#ai-key-help").isVisible());
    const keyDisclosure = await ai.locator("#ai-key-help").innerText();
    for (const field of ["AES-GCM", "chrome.storage.local", "不可导出的 CryptoKey", "扩展 IndexedDB", "跨重启自动解密", "不使用 Chrome 同步存储", "解密失败时暂停连接", "不是系统钥匙串保障"]) assert(keyDisclosure.includes(field));
    assert.equal(requests.length, 0);
  });
  await test("options configure a private connection, list/test the model and persist independently", async () => {
    await ai.getByLabel("AI 服务地址", { exact: true }).fill(endpoint + "/v1/chat/completions");
    await ai.getByLabel("AI API key", { exact: false }).fill("fixture-key");
    await ai.getByRole("button", { name: "读取模型", exact: true }).click();
    await ai.getByRole("status").filter({ hasText: "2 个模型" }).waitFor();
    await ai.getByLabel("总结模型", { exact: true }).fill("fixture-text");
    await ai.getByRole("button", { name: "测试 AI 连接", exact: true }).click();
    await ai.getByRole("status").filter({ hasText: "连接成功" }).waitFor();
    await ai.getByRole("button", { name: "保存 AI 设置", exact: true }).click();
    await ai.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await options.reload();
    await until(async () => await ai.getByLabel("总结模型", { exact: true }).inputValue() === "fixture-text");
    assert.equal(await ai.getByLabel("AI 服务地址", { exact: true }).inputValue(), endpoint + "/v1");
    assert.equal(await ai.getByLabel("AI API key", { exact: false }).inputValue(), "fixture-key");
    const persisted = await worker.evaluate(() => chrome.storage.local.get(null));
    assert(!JSON.stringify(persisted).includes("fixture-key"));
    assert.equal(await options.getByLabel("转写服务地址", { exact: true }).inputValue(), "");
    const forbidden = await options.evaluate(() => chrome.runtime.sendMessage({ type: "aiSettings" }));
    assert.equal(forbidden.ok, false);
    assert(!JSON.stringify(forbidden).includes("fixture-key"));
    const audit = await new AxeBuilder({ page: options }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    assert.deepEqual(audit.violations.map(v => v.id), []);
  });
  await test("only an explicit generate click starts AI and key points seek and play exact cue times", async () => {
    await first.page.reload();
    await call("openEmbedded", { tabId: first.tabId });
    await first.host.locator(".cue").first().waitFor();
    assert.equal(requests.length, 0);
    await first.host.getByRole("button", { name: "AI总结", exact: true }).click();
    const generate = first.host.getByRole("button", { name: "生成总结", exact: true });
    await generate.waitFor();
    await first.page.waitForTimeout(1700);
    assert.equal(requests.length, 0);
    await generate.evaluate(button => button.click());
    assert.equal(requests.length, 0, "Host-page synthetic events must not start generation");
    await generate.click();
    await first.host.locator(".summary-time-link").nth(1).waitFor();
    assert.equal(await first.host.locator(".summary-markdown h2").count(), 2);
    assert.equal(await first.host.locator(".summary-markdown p").filter({ hasText: "相互呼应" }).locator("a").count(), 2);
    assert.equal(await first.host.locator(".summary-point").count(), 0);
    assert(await first.host.getByRole("button", { name: "复制", exact: true }).isVisible());
    assert.equal(requests.length, 1);
    await first.host.getByRole("button", { name: "重新生成", exact: true }).evaluate(button => button.click());
    assert.equal(await first.host.getByRole("button", { name: "停止生成", exact: true }).count(), 0);
    assert.equal(requests[0].model, "fixture-text");
    assert(!JSON.stringify(requests[0]).includes("fixture-key"));
    assert.equal(JSON.parse(requests[0].messages[1].content).subtitles[1].timestamp, "[00:12]");
    await first.host.locator(".summary-time-link").nth(1).focus();
    await first.page.keyboard.press("Enter");
    await until(() => first.page.locator("video").evaluate(v => !v.paused && v.currentTime >= 12.5 && v.currentTime < 16));
    await first.page.locator("video").evaluate(v => v.pause());
    assert.equal(await first.host.getByRole("button", { name: /查看总结：自动跟随字幕已暂停/ }).isDisabled(), true);
    const audit = await new AxeBuilder({ page: first.page }).include("#captionlens-embedded").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    assert.deepEqual(audit.violations.map(v => v.id), []);
  });
  await test("tab revisits, a second panel, and background recreation reuse cached summaries", async () => {
    await first.host.getByRole("button", { name: "笔记", exact: true }).click();
    await first.host.getByRole("button", { name: "AI总结", exact: true }).click();
    await first.host.locator(".summary-time-link").first().waitFor();
    const other = await video();
    await other.host.getByRole("button", { name: "AI总结", exact: true }).click();
    await other.host.locator(".summary-time-link").first().waitFor();
    assert.equal(requests.length, 1);
    await other.page.close();
    await first.host.getByRole("button", { name: "笔记", exact: true }).click();
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await first.host.getByRole("button", { name: "AI总结", exact: true }).click();
    await first.host.locator(".summary-time-link").first().waitFor();
    assert.equal(requests.length, 1);
  });
  await test("changing model stops a running request and regeneration uses the new model", async () => {
    mode = "hold";
    await first.host.getByRole("button", { name: "重新生成", exact: true }).click();
    await until(() => requests.length === 2);
    await ai.getByLabel("总结模型", { exact: true }).fill("fixture-new");
    await ai.getByRole("button", { name: "保存 AI 设置", exact: true }).click();
    await first.host.getByRole("alert").filter({ hasText: "更改" }).waitFor();
    held?.();
    mode = "normal";
    await first.host.getByRole("button", { name: "重新生成", exact: true }).click();
    await until(() => requests.length === 3);
    const regenerate = first.host.getByRole("button", { name: "重新生成", exact: true });
    await regenerate.waitFor();
    await until(() => regenerate.isEnabled());
    assert.equal(await first.host.getByRole("alert").count(), 0, "Regeneration must complete without errors");
    assert.match(await first.host.locator(".summary-markdown").textContent(), /中文概览（fixture-new）/, "The rendered summary must come from the new model");
    assert.equal(requests.length, 3);
    assert.equal(requests.at(-1).model, "fixture-new");
  });
  await test("new subtitle content uses a separate cache and still waits for manual generation", async () => {
    await first.host.getByLabel("导入字幕文件", { exact: true }).setInputFiles({ name: "new.srt", mimeType: "text/plain",
      buffer: Buffer.from("1\n00:00:23,750 --> 00:00:28,000\nChanged transcript\n") });
    await first.host.getByRole("button", { name: "生成总结", exact: true }).waitFor();
    await first.page.waitForTimeout(1700);
    assert.equal(requests.length, 3);
    await first.host.getByRole("button", { name: "生成总结", exact: true }).click();
    await until(() => requests.length === 4);
    await first.host.locator(".summary-time-link").first().waitFor();
    assert.match(await first.host.locator(".summary-time-link").first().getAttribute("title"), /00:23/);
    await first.host.locator(".summary-time-link").first().click();
    try { await until(() => first.page.locator("video").evaluate(v => !v.paused && v.currentTime >= 23.75 && v.currentTime < 27)); }
    catch (error) {
      console.log("Imported subtitle playback state", await first.page.locator("video").evaluate(v => ({ time: v.currentTime, paused: v.paused, ready: v.readyState, duration: v.duration })));
      console.log("Panel alerts", await first.host.getByRole("alert").allTextContents());
      throw error;
    }
    await first.page.locator("video").evaluate(v => v.pause());
  });
  await test("narrow sidebar retains readable tabs, points and keyboard controls", async () => {
    const panel = await context.newPage();
    await panel.setViewportSize({ width: 320, height: 760 });
    await panel.goto("chrome-extension://" + id + "/sidepanel.html?tabId=" + first.tabId);
    await panel.locator(".cue").first().waitFor();
    await panel.getByRole("button", { name: "AI总结", exact: true }).click();
    await panel.locator(".summary-time-link").first().waitFor();
    assert(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const audit = await new AxeBuilder({ page: panel }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    assert.deepEqual(audit.violations.map(v => v.id), []);
    await panel.close();
  });
  await test("stopping initial generation permits manual retry; stopping regeneration keeps the previous summary", async () => {
    const other = await video("/cancel");
    const before = requests.length;
    await other.host.getByRole("button", { name: "AI总结", exact: true }).click();
    mode = "hold";
    await other.host.getByRole("button", { name: "生成总结", exact: true }).click();
    await until(() => requests.length === before + 1);
    await other.host.getByRole("button", { name: "停止生成", exact: true }).click();
    await other.host.getByRole("alert").filter({ hasText: "已停止生成" }).waitFor();
    assert.equal(await other.host.locator(".summary-markdown").count(), 0);
    await other.host.getByRole("button", { name: "笔记", exact: true }).click();
    await other.host.getByRole("button", { name: "AI总结", exact: true }).click();
    await other.host.getByRole("button", { name: "重试生成", exact: true }).waitFor();
    await other.page.waitForTimeout(1700);
    assert.equal(requests.length, before + 1, "Reopening a stopped task must not restart it");
    held?.();
    mode = "normal";
    await other.host.getByRole("button", { name: "重试生成", exact: true }).click();
    await other.host.locator(".summary-time-link").first().waitFor();
    assert.equal(requests.length, before + 2);
    const previous = await other.host.locator(".summary-markdown").textContent();
    mode = "hold";
    await other.host.getByRole("button", { name: "重新生成", exact: true }).click();
    await until(() => requests.length === before + 3);
    await other.host.getByRole("button", { name: "停止生成", exact: true }).click();
    await other.host.getByRole("alert").filter({ hasText: "已停止生成" }).waitFor();
    assert.equal(await other.host.locator(".summary-markdown").textContent(), previous);
    held?.();
    mode = "normal";
    const regenerate = other.host.getByRole("button", { name: "重新生成", exact: true });
    await regenerate.click();
    await until(() => requests.length === before + 4);
    await regenerate.waitFor();
    await until(() => regenerate.isEnabled());
    assert.equal(await other.host.getByRole("alert").count(), 0);
    await other.page.close();
  });
  await first.page.close();
  await test("persistent cache evicts the least recently visited of 20, not the most recently polled", async () => {
    const inputs = Array.from({ length: 21 }, (_, index) => ({ document: "lru-" + index, title: "Cache " + index,
      cues: [{ start: 0, end: 3, text: "LRU fixture " + index }] }));
    const keys = [];
    for (const input of inputs.slice(0, 20)) {
      const record = await call("summaryStart", { input });
      keys.push(record.key);
      await until(async () => (await call("summaryRead", { key: record.key }))?.status === "ready");
    }
    // Visiting key 0 makes key 1 the LRU. Polling key 1 must not refresh recency.
    await call("summaryPrepare", { input: inputs[0] });
    await call("summaryRead", { key: keys[1] });
    const last = await call("summaryStart", { input: inputs[20] });
    await until(async () => (await call("summaryRead", { key: last.key }))?.status === "ready");
    assert.equal((await call("summaryRead", { key: keys[0] }))?.status, "ready");
    assert.equal(await call("summaryRead", { key: keys[1] }), undefined);
    const count = await options.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("captionlens-summaries", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const count = await new Promise(resolve => {
        const request = db.transaction("summaries").objectStore("summaries").count();
        request.onsuccess = () => resolve(request.result);
      });
      db.close();
      return count;
    });
    assert.equal(count, 20);
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    assert.equal((await call("summaryRead", { key: keys[0] }))?.status, "ready");
    assert.equal(await call("summaryRead", { key: keys[1] }), undefined);
  });
  await test("restarting the background recovers all orphaned tasks and applies the LRU limit", async () => {
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    const lastKey = await options.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("captionlens-summaries", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      let key;
      await new Promise((resolve, reject) => {
        const tx = db.transaction("summaries", "readwrite");
        const store = tx.objectStore("summaries");
        for (let i = 0; i < 25; i++) {
          key = "summary:v1:" + i.toString(16).padStart(64, "0");
          store.put({ key, status: "running", message: "interrupted", model: "fixture-text", updatedAt: 0, accessedAt: Date.now() + i });
        }
        tx.oncomplete = resolve;
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
      db.close();
      return key;
    });
    const before = requests.length;
    assert.match((await call("summaryRead", { key: lastKey })).message, /中断/);
    const states = await options.evaluate(async () => {
      const db = await new Promise(resolve => {
        const request = indexedDB.open("captionlens-summaries", 1);
        request.onsuccess = () => resolve(request.result);
      });
      const rows = await new Promise(resolve => {
        const request = db.transaction("summaries").objectStore("summaries").getAll();
        request.onsuccess = () => resolve(request.result);
      });
      db.close();
      return rows.map(row => row.status);
    });
    assert.equal(states.length, 20);
    assert(states.every(state => state !== "running"));
    assert.equal(requests.length, before, "Interrupted tasks must not be automatically resubmitted");
  });
  await test("clearing credentials immediately disables each saved connection and survives reload", async () => {
    const before = requests.length;
    const transcriptionBefore = await worker.evaluate(() => chrome.storage.local.get("transcribeSettings:v1"));
    const clearAI = ai.getByRole("button", { name: "清除 AI 密钥并停用连接", exact: true });
    assert.equal(await clearAI.isEnabled(), true);
    await ai.getByLabel("AI 服务地址", { exact: true }).fill("invalid URL");
    await ai.getByLabel("总结模型", { exact: true }).fill("");
    await clearAI.click();
    await ai.getByRole("status").filter({ hasText: "已清除保存的 AI 密钥并停用连接" }).waitFor();
    assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get("transcribeSettings:v1")), transcriptionBefore);
    await options.reload();
    await until(async () => await clearAI.isEnabled());
    for (const label of ["AI 服务地址", "总结模型"]) assert.equal(await ai.getByLabel(label, { exact: true }).inputValue(), "");
    assert.equal(await ai.getByLabel("AI API key", { exact: false }).inputValue(), "");
    const savedAI = await worker.evaluate(() => chrome.storage.local.get("aiSettings:v1"));
    assert.equal(savedAI["aiSettings:v1"].url, "");
    assert(!JSON.stringify(savedAI).includes("fixture-key"));
    await options.getByLabel("转写服务地址", { exact: true }).fill(endpoint);
    await options.getByLabel("API key", { exact: false }).first().fill("fixture-transcribe-key");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存。" }).waitFor();
    await options.getByRole("button", { name: "清除转写密钥并停用连接", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已清除保存的转写密钥并停用连接" }).waitFor();
    assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get("aiSettings:v1")), savedAI);
    await options.reload();
    await until(async () => await options.getByRole("button", { name: "清除转写密钥并停用连接", exact: true }).isEnabled());
    assert.equal(await options.getByLabel("转写服务地址", { exact: true }).inputValue(), "");
    assert.equal(await options.locator("#service-key").inputValue(), "");
    assert.equal((await worker.evaluate(() => chrome.storage.local.get("transcribeSettings:v1")))["transcribeSettings:v1"].url, "");
    assert.equal(requests.length, before);
  });
  assert.deepEqual(errors, []);
  console.log("All " + results.length + " summary E2E scenarios passed.");
} finally {
  await context?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}
