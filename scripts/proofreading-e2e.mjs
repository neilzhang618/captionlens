import { chromium } from "playwright";
import { setConnectionFixture } from "./connection-fixture.mjs";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const profile = await mkdtemp(resolve(tmpdir(), "captionlens-proofreading-"));
const extension = resolve(profile, "extension");
await cp(resolve(root, "dist"), extension, { recursive: true });
const manifest = JSON.parse(await readFile(resolve(extension, "manifest.json"), "utf8"));
manifest.host_permissions.push("http://127.0.0.1/*");
await writeFile(resolve(extension, "manifest.json"), JSON.stringify(manifest));
const original = [{ start: 0, end: 2, text: "歡迎收聽第669期。" }, { start: 2, end: 4, text: "學習中文。" }];
const corrected = [{ start: 0, end: 2, text: "欢迎收听第669期。" }, { start: 2, end: 4, text: "学习中文。" }];
let uploads = 0, proofreading = 0, finish = false, fail = false;
const job = () => ({ id: "job-669", status: "completed", result: { segments: original }, proofreading: proofreading ? {
  status: fail ? "failed" : finish ? "completed" : "running", progress: 50,
  result: finish && !fail ? { segments: corrected } : undefined,
} : undefined });
const server = createServer(async (req, res) => {
  const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/health") return json({ service: "local-transcribe", status: "ok" });
  if (req.url === "/api/config") return json({ models: ["base"], default_model: "base" });
  if (req.url === "/api/proofreading/settings") return json({ configured: true });
  if (req.url === "/api/jobs" && req.method === "POST") {
    for await (const _chunk of req) { /* Consume the isolated audio fixture. */ }
    uploads++;
    return json({ id: "job-669" }, 202);
  }
  if (req.url === "/api/jobs") return json({ jobs: [{ id: "job-669", status: "completed" }] });
  if (req.url === "/api/jobs/job-669/proofread" && req.method === "POST") { proofreading++; return json(job(), 202); }
  if (req.url === "/api/jobs/job-669") return json(job());
  json({}, 404);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = "http://127.0.0.1:" + server.address().port;
let context;
async function until(predicate, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Proofreading condition timed out");
}
try {
  context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension, "--enable-unsafe-extension-debugging"] });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await setConnectionFixture(worker, "transcribeSettings:v1", { url: endpoint, apiKey: "", model: "base" });
  const page = await context.newPage();
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const cors = { "access-control-allow-origin": "https://www.bilibili.com", "access-control-allow-credentials": "true" };
    if (url.hostname === "www.bilibili.com") return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><title>AI 校对回归测试</title><style>body{display:flex}video{width:640px}aside{width:350px}</style><video></video><aside class="right-container-inner"><div id="danmukuBox"></div></aside><script>window.__INITIAL_STATE__={videoData:{bvid:"BVproofread",pages:[{page:1,cid:669}]}}</script>' });
    if (url.hostname === "api.bilibili.com") return route.fulfill({ headers: cors, json: { code: 0, data: url.pathname.includes("playurl") ?
      { dash: { audio: [{ bandwidth: 10, baseUrl: "https://test.bilivideo.com/audio.mp4" }] } } :
      { bvid: "BVproofread", cid: 669, subtitle: { subtitles: [] } } } });
    if (url.hostname === "test.bilivideo.com") return route.fulfill({ contentType: "audio/mp4", headers: { "access-control-allow-origin": "*" }, body: Buffer.alloc(20, 42) });
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto("https://www.bilibili.com/video/BVproofread");
  await until(() => proofreading === 1);
  await page.getByText(/正在 AI 校对…/).last().waitFor();
  assert.equal(uploads, 1);
  await worker.evaluate(() => chrome.offscreen.closeDocument());
  await page.reload();
  await page.getByText(/正在 AI 校对…/).last().waitFor();
  assert.equal(proofreading, 1);
  finish = true;
  await page.getByRole("button", { name: corrected[0].text, exact: true }).waitFor();
  assert.equal(await page.locator("#captionlens-embedded .cue").count(), 2);
  console.log("PASS 自动校对、简体字幕、进度及后台中断恢复，无重复音频上传和校对请求");

  const mutateCache = async mode => worker.evaluate(async ({ original, mode }) => {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open("captionlens-transcripts", 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    await new Promise((resolve, reject) => {
      const tx = db.transaction("transcripts", "readwrite"), store = tx.objectStore("transcripts");
      const r = store.getAll();
      r.onsuccess = () => {
        for (const record of r.result) {
          record.cues = original; record.status = "ready"; record.version = "original";
          if (mode === "legacy") {
            delete record.localJobId; delete record.originalCues; delete record.protocol;
            delete record.proofreadingAttempted; delete record.version;
          }
          store.put(record);
        }
      };
      tx.oncomplete = resolve; tx.onabort = tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { original, mode });
  await mutateCache("legacy");
  await page.reload();
  await page.getByRole("button", { name: corrected[0].text, exact: true }).waitFor();
  assert.equal(uploads, 1); assert.equal(proofreading, 1);
  console.log("PASS 旧繁体缓存精确匹配服务任务，直接同步已有校对结果");

  await mutateCache("original");
  fail = true;
  await page.reload();
  await page.getByRole("button", { name: original[0].text, exact: true }).waitFor();
  await page.getByText(/AI 校对未完成/).waitFor();
  assert.equal(uploads, 1); assert.equal(proofreading, 1);
  console.log("PASS 校对失败保留原始字幕并显示原因，刷新不自动重试");

  fail = false;
  await page.reload();
  await page.getByRole("button", { name: corrected[0].text, exact: true }).waitFor();
  assert.equal(uploads, 1); assert.equal(proofreading, 1);
  console.log("PASS 服务端恢复后刷新同步成功，继续使用原任务");
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
