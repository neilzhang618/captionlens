import { chromium } from "playwright";
import { createServer } from "node:http";
import { mkdtemp, rm, readFile, mkdir, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import AxeBuilder from "@axe-core/playwright";

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const profile = await mkdtemp(resolve(tmpdir(), "captionlens-transcribe-"));
// Chrome's native optional-host dialog has no headless automation API. Grant
// only the fixture origin in an isolated extension copy; production keeps it optional.
const extension = resolve(profile, "extension");
await cp(dist, extension, { recursive: true });
const manifest = JSON.parse(await readFile(resolve(extension, "manifest.json"), "utf8"));
assert(!manifest.host_permissions.some(origin => origin.includes("*://") || origin.includes("://*")));
manifest.host_permissions.push("http://127.0.0.1/*");
await writeFile(resolve(extension, "manifest.json"), JSON.stringify(manifest));
const results = [];
let submissions = 0, polls = 0, finish = false, remote = false, fail = false;
let requiresKey = true, rejectOrigin = false;
const uploadOrigins = [];
const audio = Buffer.alloc(1024 * 1024 + 19, 42);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  if (requiresKey && req.headers.authorization !== "Bearer test-key") return json({}, 401);
  if (url.pathname === "/health") return json(remote ? {} : { service: "local-transcribe", status: "ok" }, remote ? 404 : 200);
  if (url.pathname === "/api/config") return json({ default_model: "base" });
  if (url.pathname === "/v1/models") return json({ data: [{ id: "whisper-1" }] });
  if (req.method === "POST") {
    uploadOrigins.push(req.headers.origin);
    if (rejectOrigin && req.headers.origin) return json({ detail: "Origin is not allowed. Configure --allow-origin." }, 403);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (!body.includes('name="model"')) return json({ detail: [{ type: "missing", loc: ["body", "model"] }] }, 422);
    if (!body.includes('filename="')) return json({ detail: [{ type: "missing", loc: ["body", "file"] }] }, 422);
    submissions++;
    assert(body.includes(audio), "Upload must contain the entire audio, including the final chunk");
    assert(!body.includes("test-key"), "API keys never go into multipart file content");
    if (url.pathname === "/api/jobs") return json({ id: "job-" + submissions }, 202);
    if (url.pathname === "/v1/audio/transcriptions") {
      assert(body.includes("verbose_json") && body.includes("timestamp_granularities[]"));
      return json({ segments: [{ start: 0, end: 2, text: "远程转写字幕" }] });
    }
  }
  if (url.pathname.startsWith("/api/jobs/")) {
    polls++;
    return json({ status: fail ? "failed" : finish ? "completed" : "transcribing", progress: 35,
      result: finish ? { segments: [{ start: 0, end: 2, text: "自动转写第一句" }, { start: 3, end: 5, text: "自动转写第二句" }] } : null });
  }
  json({}, 404);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = "http://127.0.0.1:" + server.address().port;
let context;
async function until(fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error("Condition timed out");
}
async function test(name, fn) { await fn(); results.push(name); console.log("PASS " + name); }
try {
  context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension, "--enable-unsafe-extension-debugging"] });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const options = await context.newPage();
  await options.goto("chrome-extension://" + id + "/options.html");
  await test("选项页测试连接、可选 key、保存与重新打开", async () => {
    // Chromium percent-encodes '*' in URL.hostname; Node's URL does not.
    for (const url of ["https://*/", "https://%2A/", "http://*.example.com"]) {
      await options.getByLabel("转写服务地址", { exact: true }).fill(url);
      await options.getByRole("button", { name: "测试连接" }).click();
      await options.getByRole("alert").filter({ hasText: "通配" }).waitFor();
    }
    const before = await worker.evaluate(() => chrome.permissions.getAll());
    assert(!before.origins.includes("https://*/*"));
    await options.getByLabel("转写服务地址", { exact: true }).fill(endpoint);
    await options.getByLabel("API key", { exact: false }).fill("wrong");
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("alert").filter({ hasText: "API key" }).waitFor();
    await options.getByLabel("API key", { exact: false }).fill("test-key");
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("status").filter({ hasText: "连接成功" }).waitFor();
    assert.equal(submissions, 0, "Test must not start transcription");
    await options.getByRole("button", { name: "保存设置" }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await options.reload();
    await until(async () => await options.getByLabel("转写服务地址", { exact: true }).inputValue() === endpoint);
    assert.equal(await options.getByLabel("API key", { exact: false }).inputValue(), "test-key");
    const permissions = await worker.evaluate(() => chrome.permissions.getAll());
    assert(permissions.origins.includes("http://127.0.0.1/*"));
    assert(!permissions.origins.includes("http://*/*") && !permissions.origins.includes("https://*/*"));
  });
  await test("无 key 服务的真实 POST Origin 被拒绝时测试失败，授权后无 key 上传检查成功", async () => {
    requiresKey = false;
    rejectOrigin = true;
    await options.getByLabel("API key", { exact: false }).fill("");
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("alert").filter({ hasText: "Origin" }).waitFor();
    assert((await options.getByRole("alert").innerText()).includes("--allow-origin chrome-extension://" + id));
    assert(!await options.locator('[role="status"]').textContent());
    assert.equal(submissions, 0);
    assert.equal(uploadOrigins.at(-1), "chrome-extension://" + id);
    rejectOrigin = false;
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("status").filter({ hasText: "音频上传权限已验证" }).waitFor();
    await options.getByRole("button", { name: "保存设置" }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    assert.equal(submissions, 0);
  });
  async function video(bvid, part = 1) {
    const page = await context.newPage();
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      const cors = { "access-control-allow-origin": "https://www.bilibili.com", "access-control-allow-credentials": "true" };
      if (url.hostname === "www.bilibili.com") return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><title>转写测试</title><style>body{display:flex}video{width:640px}aside{width:350px}</style><video></video><aside class="right-container-inner"><div id="danmukuBox"></div></aside><script>window.__INITIAL_STATE__={videoData:{bvid:"' + bvid + '",pages:[{page:1,cid:10},{page:2,cid:20}]}}</script>' });
      if (url.hostname === "api.bilibili.com") {
        if (url.pathname.includes("playurl")) return route.fulfill({ headers: cors, json: { code: 0, data: { dash: { audio: [{ bandwidth: 10, baseUrl: "https://test.bilivideo.com/audio.mp4" }] } } } });
        return route.fulfill({ headers: cors, json: { code: 0, data: { bvid, cid: Number(url.searchParams.get("cid")), subtitle: { subtitles: [] } } } });
      }
      if (url.hostname === "test.bilivideo.com") {
        assert(!route.request().headers().authorization, "Service key must not reach CDN");
        return route.fulfill({ contentType: "audio/mp4", headers: { "access-control-allow-origin": "*" }, body: audio });
      }
      return route.fulfill({ status: 404, body: "" });
    });
    await page.goto("https://www.bilibili.com/video/" + bvid + "?p=" + part);
    return page;
  }
  let page;
  await test("自动提取音频、跨块上传并显示转写进度", async () => {
    page = await video("BVtranscribe");
    await until(() => submissions === 1 && polls > 0);
    await page.getByText("正在转写音频… 35%", { exact: true }).last().waitFor();
  });
  await test("转写中刷新与多个面板共享同一任务", async () => {
    await page.reload();
    const second = await video("BVtranscribe");
    await second.getByText("正在转写音频… 35%", { exact: true }).last().waitFor();
    assert.equal(submissions, 1);
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await page.reload();
    await page.getByText("正在转写音频… 35%", { exact: true }).last().waitFor();
    assert.equal(submissions, 1, "A restarted offscreen document resumes the existing remote job");
    finish = true;
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 2);
    await until(async () => await second.locator("#captionlens-embedded .cue").count() === 2);
    await second.close();
  });
  await test("完成后刷新命中持久缓存，offscreen 重建也不重新转写", async () => {
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await page.reload();
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 2);
    assert.equal(submissions, 1);
  });
  await test("不同分 P 单独缓存，失败不自动重复提交，手动重试恢复", async () => {
    fail = true;
    const part = await video("BVtranscribe", 2);
    await part.getByRole("button", { name: "重试转写" }).waitFor();
    assert.equal(submissions, 2);
    await part.reload();
    await part.getByRole("button", { name: "重试转写" }).waitFor();
    assert.equal(submissions, 2);
    fail = false;
    await part.getByRole("button", { name: "重试转写" }).click();
    await until(async () => await part.locator("#captionlens-embedded .cue").count() === 2);
    assert.equal(submissions, 3);
    await part.close();
  });
  await test("兼容服务使用 verbose_json 并缓存带时间戳结果", async () => {
    remote = true;
    const other = await video("BVremote");
    await until(async () => await other.locator("#captionlens-embedded .cue").count() === 1);
    await other.getByRole("button", { name: "远程转写字幕", exact: true }).waitFor();
    await other.reload();
    await until(async () => await other.locator("#captionlens-embedded .cue").count() === 1);
    assert.equal(submissions, 4);
    await other.close();
  });
  await test("清空地址关闭新转写，已缓存字幕仍然可读", async () => {
    await options.getByLabel("转写服务地址", { exact: true }).fill("");
    await options.getByRole("button", { name: "保存设置" }).click();
    await options.getByRole("status").filter({ hasText: "已关闭" }).waitFor();
    await page.reload();
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 2);
    const unconfigured = await video("BVdisabled");
    await unconfigured.getByRole("button", { name: "配置转写服务" }).waitFor();
    assert.equal(submissions, 4);
    await unconfigured.setViewportSize({ width: 1100, height: 800 });
    const paragraph = unconfigured.locator("#captionlens-embedded .empty p");
    assert.equal(await paragraph.locator(".file-formats").evaluate(el => getComputedStyle(el).whiteSpace), "nowrap");
    assert.equal(await paragraph.evaluate(el => getComputedStyle(el).maxWidth), "100%");
    await unconfigured.close();
  });
  await test("设置页桌面与窄屏通过 WCAG A/AA 检查且无横向溢出", async () => {
    for (const width of [1000, 350]) {
      await options.setViewportSize({ width, height: 900 });
      assert(await options.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const audit = await new AxeBuilder({ page: options }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      assert.deepEqual(audit.violations, []);
    }
  });
  await mkdir(resolve(root, "test-results"), { recursive: true });
  await writeFile(resolve(root, "test-results/transcribe-e2e.json"), JSON.stringify({ results, submissions }, null, 2));
  console.log("All " + results.length + " transcription browser checks passed.");
} catch (error) {
  if (context) for (const page of context.pages()) console.log("STATE", page.url(), (await page.locator("body").innerText().catch(() => "")).slice(-2500));
  throw error;
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
