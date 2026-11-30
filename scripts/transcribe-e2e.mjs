import { chromium } from "playwright";
import { setConnectionFixture } from "./connection-fixture.mjs";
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
let modelListAvailable = true, modelListReads = 0;
let localFirstLine = "自动转写第一句";
const uploadOrigins = [];
const uploadModels = [];
const audio = Buffer.alloc(1024 * 1024 + 19, 42);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  if (requiresKey && req.headers.authorization !== "Bearer test-key") return json({}, 401);
  if (url.pathname === "/health") return json(remote ? {} : { service: "local-transcribe", status: "ok" }, remote ? 404 : 200);
  if (url.pathname === "/api/config") return json({ default_model: "base", models: ["tiny", "base", "small", "medium", "large-v3", "large-v3-turbo"] });
  if (url.pathname === "/v1/models") {
    modelListReads++;
    return modelListAvailable ? json({ data: [{ id: "custom-transcriber" }, { id: "chat-model" }] }) : json({}, 404);
  }
  if (req.method === "POST") {
    uploadOrigins.push(req.headers.origin);
    if (rejectOrigin && req.headers.origin) return json({ detail: "Origin is not allowed. Configure --allow-origin." }, 403);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (!body.includes('name="model"')) return json({ detail: [{ type: "missing", loc: ["body", "model"] }] }, 422);
    if (!body.includes('filename="')) return json({ detail: [{ type: "missing", loc: ["body", "file"] }] }, 422);
    submissions++;
    uploadModels.push(body.toString().match(/name="model"\r\n\r\n([^\r\n]+)/)?.[1]);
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
      result: finish ? { segments: [{ start: 0, end: 2, text: localFirstLine }, { start: 3, end: 5, text: "自动转写第二句" }] } : null });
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
async function confirmRefresh(page, accept) {
  const pending = page.waitForEvent("dialog");
  const click = page.getByRole("button", { name: "重新读取字幕", exact: true }).click();
  const dialog = await pending;
  assert.equal(dialog.type(), "confirm");
  assert(dialog.message().includes("当前配置的转写服务和模型"));
  assert(dialog.message().includes("重新上传音频并调用 API"));
  if (accept) await dialog.accept(); else await dialog.dismiss();
  await click;
}
try {
  context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension, "--enable-unsafe-extension-debugging"] });
  let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  let options = await context.newPage();
  await options.goto("chrome-extension://" + id + "/options.html");
  await test("远程 HTTP 在授权和保存前被拒绝，自动上传与校对告知可见", async () => {
    const before = await worker.evaluate(() => chrome.permissions.getAll());
    await options.locator("#service-key").fill("fixture-private-key");
    for (const [index, action] of ["读取转写模型", "测试连接", "保存设置"].entries()) {
      await options.getByLabel("转写服务地址", { exact: true }).fill("http://private" + index + ".example.com/v1");
      await options.getByRole("alert").waitFor({ state: "hidden" });
      await options.getByRole("button", { name: action, exact: true }).click();
      const alert = options.getByRole("alert").filter({ hasText: "HTTPS" });
      await alert.waitFor();
      assert(!(await alert.innerText()).includes("fixture-private-key"));
      assert.deepEqual(await worker.evaluate(() => chrome.permissions.getAll()), before);
      assert.equal(await worker.evaluate(() => chrome.storage.local.get("transcribeSettings:v1").then(value => value["transcribeSettings:v1"])), undefined);
    }
    const disclosure = options.locator('section[aria-labelledby="settings-title"] .intro');
    assert(await disclosure.isVisible());
    assert((await disclosure.innerText()).includes("自动"));
    assert((await disclosure.innerText()).includes("上传"));
    assert((await disclosure.innerText()).includes("校对模型服务"));
    assert(await options.locator("#key-help").isVisible());
    assert((await options.locator("#key-help").innerText()).includes("AES-GCM"));
  });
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
    await options.locator("#service-key").fill("wrong");
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("alert").filter({ hasText: "API key" }).waitFor();
    await options.locator("#service-key").fill("test-key");
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("status").filter({ hasText: "连接成功" }).waitFor();
    assert.equal(submissions, 0, "Test must not start transcription");
    await options.getByRole("button", { name: "保存设置" }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await options.reload();
    await until(async () => await options.getByLabel("转写服务地址", { exact: true }).inputValue() === endpoint);
    assert.equal(await options.locator("#service-key").inputValue(), "test-key");
    const permissions = await worker.evaluate(() => chrome.permissions.getAll());
    assert(permissions.origins.includes("http://127.0.0.1/*"));
    assert(!permissions.origins.includes("http://*/*") && !permissions.origins.includes("https://*/*"));
  });
  await test("旧设置模型留空，读取服务模型与默认值、选择 large-v3 并持久保存", async () => {
    await setConnectionFixture(worker, "transcribeSettings:v1", { url: endpoint, apiKey: "test-key" });
    await options.reload();
    await until(async () => await options.locator("#service-key").inputValue() === "test-key");
    assert.equal(await options.locator("#service-model").inputValue(), "");
    await options.getByRole("button", { name: "读取转写模型", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已读取 6 个模型" }).waitFor();
    assert.deepEqual(await options.locator("#transcribe-models option").evaluateAll(items => items.map(item => item.value)), ["tiny", "base", "small", "medium", "large-v3", "large-v3-turbo"]);
    assert((await options.locator("#model-default").innerText()).includes("默认模型：base"));
    assert.equal(await options.locator("#service-model").inputValue(), "", "Reading models must not change the selection");
    await options.locator("#service-model").fill("large-v3");
    await options.getByRole("button", { name: "测试连接", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "连接成功" }).waitFor();
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await options.reload();
    await until(async () => await options.locator("#service-model").inputValue() === "large-v3");
    assert.equal(submissions, 0);
  });
  await test("无 key 服务的真实 POST Origin 被拒绝时测试失败，授权后无 key 上传检查成功", async () => {
    requiresKey = false;
    rejectOrigin = true;
    await options.locator("#service-key").fill("");
    await options.getByRole("button", { name: "确认此服务无需 API key", exact: true }).click();
    await options.getByRole("button", { name: "测试连接" }).click();
    await options.getByRole("alert").filter({ hasText: "Origin" }).waitFor();
    assert((await options.getByRole("alert").innerText()).includes("--allow-origin chrome-extension://" + id));
    assert(!await options.locator('section[aria-labelledby="settings-title"] [role="status"]').textContent());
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
    assert.equal(uploadModels[0], "large-v3");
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
  await test("兼容服务模型列表可选：读取后可手填，列表不可用也能测试、保存并实际转写", async () => {
    remote = true;
    await options.getByRole("button", { name: "读取转写模型", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已读取 2 个模型" }).waitFor();
    assert.deepEqual(await options.locator("#transcribe-models option").evaluateAll(items => items.map(item => item.value)), ["custom-transcriber", "chat-model"]);
    modelListAvailable = false;
    await options.getByRole("button", { name: "读取转写模型", exact: true }).click();
    await options.getByRole("alert").filter({ hasText: "仍可按服务文档手动填写" }).waitFor();
    assert.equal(await options.locator("#transcribe-models option").count(), 0);
    const reads = modelListReads;
    await options.locator("#service-model").fill("custom-transcriber");
    await options.getByRole("button", { name: "测试连接", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "连接成功" }).waitFor();
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    const other = await video("BVremote");
    await until(async () => await other.locator("#captionlens-embedded .cue").count() === 1);
    await other.getByRole("button", { name: "远程转写字幕", exact: true }).waitFor();
    await other.reload();
    await until(async () => await other.locator("#captionlens-embedded .cue").count() === 1);
    assert.equal(submissions, 4);
    assert.equal(uploadModels.at(-1), "custom-transcriber");
    assert.equal(modelListReads, reads, "Transcription and its probe must not require model discovery");
    await other.close();
  });
  await test("清空地址关闭新转写，已缓存字幕仍然可读", async () => {
    await options.getByLabel("转写服务地址", { exact: true }).fill("");
    await options.getByRole("button", { name: "保存设置" }).click();
    await options.getByRole("status").filter({ hasText: "已清除保存的转写密钥并停用连接" }).waitFor();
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
  await test("取消重新转写不提交；服务关闭时确认也保留原字幕", async () => {
    const before = submissions;
    await confirmRefresh(page, false);
    assert.equal(submissions, before);
    assert.equal(await page.locator("#captionlens-embedded .cue-text").first().innerText(), "自动转写第一句");
    await confirmRefresh(page, true);
    await page.getByRole("alert").filter({ hasText: "请先配置转写服务" }).waitFor();
    assert.equal(submissions, before);
    assert.equal(await page.locator("#captionlens-embedded .cue-text").first().innerText(), "自动转写第一句");
    await page.reload();
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 2);
    assert.equal(submissions, before);
  });
  await test("页面内确认重新读取后使用当前模型重新上传，成功替换缓存", async () => {
    remote = false; finish = false;
    localFirstLine = "使用 base 重新生成的字幕";
    await options.locator("#service-url").fill(endpoint);
    await options.locator("#service-model").fill("base");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    const before = submissions;
    await confirmRefresh(page, true);
    await until(() => submissions === before + 1);
    assert.equal(uploadModels.at(-1), "base");
    await page.getByText("正在转写音频… 35%", { exact: true }).last().waitFor();
    assert.equal(await page.locator("#captionlens-embedded .cue-text").first().innerText(), "自动转写第一句");
    finish = true;
    await until(async () => await page.locator("#captionlens-embedded .cue-text").first().innerText() === localFirstLine);
    await page.reload();
    await until(async () => await page.locator("#captionlens-embedded .cue-text").first().innerText() === localFirstLine);
    assert.equal(submissions, before + 1);
  });
  let sidebar;
  await test("侧栏重新转写失败保留字幕和译文，刷新仍可读旧缓存，明确重试才再提交", async () => {
    const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)?.id, page.url());
    assert(tabId);
    sidebar = await context.newPage();
    await sidebar.goto("chrome-extension://" + id + "/sidepanel.html?tabId=" + tabId);
    await until(async () => await sidebar.locator(".cue-text").first().innerText() === localFirstLine);
    await sidebar.getByLabel("导入译文文件", { exact: true }).setInputFiles({ name: "translation.vtt", mimeType: "text/vtt",
      buffer: Buffer.from("WEBVTT\n\n00:00.000 --> 00:02.000\nSaved translation\n") });
    const before = submissions;
    fail = true;
    await confirmRefresh(sidebar, true);
    await sidebar.getByRole("alert").filter({ hasText: "已保留上次字幕" }).waitFor();
    assert.equal(submissions, before + 1);
    assert.equal(await sidebar.locator(".cue-text").first().innerText(), localFirstLine);
    assert.equal(await sidebar.locator(".translation").first().innerText(), "Saved translation");
    await sidebar.reload();
    await sidebar.getByRole("alert").filter({ hasText: "已保留上次字幕" }).waitFor();
    assert.equal(await sidebar.locator(".cue-text").first().innerText(), localFirstLine);
    assert.equal(submissions, before + 1);
    fail = false;
    localFirstLine = "重试生成的新字幕";
    await sidebar.getByRole("button", { name: "重试转写", exact: true }).click();
    await until(async () => await sidebar.locator(".cue-text").first().innerText() === localFirstLine);
    assert.equal(submissions, before + 2);
  });
  await test("侧栏确认重新读取也可调用兼容 API，取消时保留字幕", async () => {
    const before = submissions;
    await confirmRefresh(sidebar, false);
    assert.equal(submissions, before);
    remote = true;
    await options.locator("#service-model").fill("custom-transcriber");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await confirmRefresh(sidebar, true);
    await until(async () => await sidebar.locator(".cue-text").first().innerText() === "远程转写字幕");
    assert.equal(submissions, before + 1);
    assert.equal(uploadModels.at(-1), "custom-transcriber");
    await sidebar.close();
  });
  await test("密钥不以明文落入本地设置，内容脚本不能读取会话区或配置消息", async () => {
    const persisted = await worker.evaluate(() => chrome.storage.local.get(null));
    assert(!JSON.stringify(persisted).includes("test-key"));
    const content = await context.newPage();
    await content.goto(endpoint);
    const tabId = await worker.evaluate(url => chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === url)?.id), content.url());
    assert(tabId);
    const [result] = await worker.evaluate(tabId => chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED", func: async () => {
      let blocked = !chrome.storage.session;
      try { await chrome.storage.session.get(null); } catch { blocked = true; }
      const read = await chrome.runtime.sendMessage({ type: "readConnection", key: "transcribeSettings:v1" });
      const write = await chrome.runtime.sendMessage({ type: "saveConnection", key: "transcribeSettings:v1", settings: { url: "", apiKey: "" } });
      return { blocked, read, write };
    } }), tabId);
    assert.equal(result.result.blocked, true);
    assert.equal(result.result.read.ok, false);
    assert.equal(result.result.write.ok, false);
    assert(!JSON.stringify(result.result).includes("test-key"));
    await content.close();
  });
  await test("真实浏览器重启后转写与AI密钥自动解密且不依赖session", async () => {
    await options.locator("#service-key").fill("test-key");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await setConnectionFixture(worker, "aiSettings:v1", { url: endpoint, model: "fixture-chat", apiKey: "synthetic-ai-restart-key" });
    await worker.evaluate(() => chrome.storage.session.clear());
    await context.close();
    context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension, "--enable-unsafe-extension-debugging"] });
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    options = await context.newPage();
    await options.goto("chrome-extension://" + id + "/options.html");
    await until(async () => await options.locator("#service-key").inputValue() === "test-key");
    await until(async () => await options.locator("#ai-key").inputValue() === "synthetic-ai-restart-key");
    await options.getByRole("button", { name: "测试连接", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "连接成功" }).waitFor();
    assert(!JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null))).includes("synthetic-ai-restart-key"));
  });
  await test("密文损坏后不自动降级无鉴权，必须重填或显式确认", async () => {
    const before = submissions;
    await options.locator("#service-key").fill("test-key");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await worker.evaluate(async () => {
      const key = "transcribeSettings:v1";
      const stored = (await chrome.storage.local.get(key))[key];
      stored.encryptedCredential.ciphertext[0] ^= 1;
      await chrome.storage.local.set({ [key]: stored });
    });
    await options.reload();
    await options.getByRole("button", { name: "确认此服务无需 API key", exact: true }).waitFor();
    assert.equal(await options.locator("#service-key").inputValue(), "");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("alert").filter({ hasText: "请重新填写 API key" }).waitFor();
    assert.equal(submissions, before);
    await options.getByRole("button", { name: "确认此服务无需 API key", exact: true }).click();
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    assert.equal((await worker.evaluate(() => chrome.storage.local.get("transcribeSettings:v1")))["transcribeSettings:v1"].apiKeyRequired, false);
  });
  await test("同一设置页保存后再清空密钥，仍必须显式确认无鉴权", async () => {
    await options.locator("#service-key").fill("test-key");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
    await options.locator("#service-key").fill("");
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("alert").filter({ hasText: "请重新填写 API key" }).waitFor();
    await options.getByRole("button", { name: "确认此服务无需 API key", exact: true }).click();
    await options.getByRole("button", { name: "保存设置", exact: true }).click();
    await options.getByRole("status").filter({ hasText: "已保存" }).waitFor();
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
