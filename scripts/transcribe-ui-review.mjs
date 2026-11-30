import { chromium } from "playwright";
import { setConnectionFixture } from "./connection-fixture.mjs";
import { build } from "esbuild";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const temporary = await mkdtemp(resolve(tmpdir(), "captionlens-transcribe-ui-"));
const extension = resolve(temporary, "extension");
await cp(resolve(root, "dist"), extension, { recursive: true });
// Review the current source without replacing another test/build's dist output.
const manifest = JSON.parse(await readFile(resolve(extension, "manifest.json"), "utf8"));
manifest.host_permissions.push("http://127.0.0.1/*");
await writeFile(resolve(extension, "manifest.json"), JSON.stringify(manifest));
const css = await Promise.all((await readdir(resolve(extension, "assets")))
  .filter(name => name.endsWith(".css") && !name.startsWith("options-"))
  .map(name => readFile(resolve(extension, "assets", name), "utf8")));
await build({ entryPoints: [resolve(root, "src/extension/embedded.tsx")], bundle: true, format: "iife", target: "chrome116",
  outfile: resolve(extension, "embedded.js"), define: { "process.env.NODE_ENV": '"production"', __CAPTIONLENS_CSS__: JSON.stringify(css.join("\n")) } });
await build({ entryPoints: [resolve(root, "src/extension/background.ts")], bundle: true, format: "esm", target: "chrome116", outfile: resolve(extension, "background.js") });
await build({ entryPoints: [resolve(root, "src/extension/transcriber.ts")], bundle: true, format: "esm", target: "chrome116", outfile: resolve(extension, "review-transcriber.js") });
await writeFile(resolve(extension, "offscreen.html"), '<!doctype html><html><head><meta charset="utf-8"><title>Review transcriber</title></head><body><script type="module" src="review-transcriber.js"></script></body></html>');
const appFixture = await build({ stdin: { contents: 'import React from "react"; import {createRoot} from "react-dom/client"; import App from "./src/App"; createRoot(document.getElementById("root")).render(<App embedded={true}/>);',
  resolveDir: root, sourcefile: "review.tsx", loader: "tsx" }, bundle: true, write: false, format: "iife", target: "chrome116",
  define: { "process.env.NODE_ENV": '"production"' } });

let submissions = 0, rejectUpload = true;
const server = createServer(async (req, res) => {
  const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/health") return json({ service: "local-transcribe", status: "ok", auth_required: false });
  if (req.url === "/api/config") return json({ default_model: "base" });
  if (req.url === "/api/jobs" && req.method === "POST") {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (!Buffer.concat(chunks).includes('filename="')) return json({ detail: [{ type: "missing", loc: ["body", "file"] }] }, 422);
    submissions++;
    return rejectUpload ? json({}, 503) : json({ id: "review-job" }, 202);
  }
  if (req.url === "/api/jobs/review-job") {
    const result = { segments: [{ start: 0, end: 3, text: "重试后的转写字幕" }] };
    return json({ status: "completed", result, proofreading: { status: "completed", result } });
  }
  return json({}, 404);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = "http://127.0.0.1:" + server.address().port;
const results = [];
let context;
async function until(fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 80)); }
  throw new Error("Review condition timed out");
}
async function test(name, fn) { await fn(); results.push(name); console.log("PASS " + name); }
try {
  context = await chromium.launchPersistentContext(resolve(temporary, "profile"), { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await setConnectionFixture(worker, "transcribeSettings:v1", { url: endpoint, apiKey: "" });
  const trackRequests = [];
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    const cors = { "access-control-allow-origin": "https://www.bilibili.com", "access-control-allow-credentials": "true" };
    if (url.hostname === "www.bilibili.com") {
      const bvid = url.pathname.split("/")[2];
      return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><title>' + bvid + '</title><video></video><aside class="right-container-inner"><div id="danmukuBox"></div></aside><script>window.__INITIAL_STATE__={videoData:{bvid:"' + bvid + '",cid:10}}</script>' });
    }
    if (url.hostname === "api.bilibili.com") {
      const bvid = url.searchParams.get("bvid");
      if (url.pathname.includes("playurl")) return route.fulfill({ headers: cors, json: { code: 0, data: { dash: { audio: [{ bandwidth: 1, baseUrl: "https://review.bilivideo.com/audio.mp4" }] } } } });
      return route.fulfill({ headers: cors, json: { code: 0, data: { bvid, cid: 10, subtitle: { subtitles: bvid === "BVretry" ? [] : [
        { id_str: "zh", lan: "zh", lan_doc: "中文", subtitle_url: "//i0.hdslb.com/" + bvid + "-zh.json" },
        { id_str: "en", lan: "en", lan_doc: "English", subtitle_url: "//i0.hdslb.com/" + bvid + "-en.json" },
      ] } } } });
    }
    if (url.hostname === "i0.hdslb.com") {
      trackRequests.push(url.pathname);
      if (url.pathname === "/BValternatives-zh.json") return route.fulfill({ headers: cors, status: 503, body: "Unavailable" });
      return route.fulfill({ headers: cors, json: { body: [{ from: 0, to: 3, content: url.pathname.endsWith("-en.json") ? "Readable English" : "网页原字幕" }] } });
    }
    if (url.hostname === "review.bilivideo.com") return route.fulfill({ headers: { "access-control-allow-origin": "*" }, contentType: "audio/mp4", body: Buffer.alloc(20, 42) });
    return route.continue();
  });
  const open = async bvid => {
    const page = await context.newPage();
    await page.goto("https://www.bilibili.com/video/" + bvid + "/");
    return page;
  };
  const importManual = async page => {
    await page.getByLabel("导入字幕文件", { exact: true }).setInputFiles({ name: "manual.srt", mimeType: "text/plain",
      buffer: Buffer.from("1\n00:00:00,000 --> 00:00:03,000\n手工导入字幕\n") });
    await until(async () => await page.locator("#captionlens-embedded .cue-text").first().innerText() === "手工导入字幕");
  };
  await test("首选中文失败时复用可读英文，不上传音频或重复读取英文", async () => {
    const page = await open("BValternatives");
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 1);
    assert.equal(await page.locator("#captionlens-embedded .cue-text").first().innerText(), "Readable English");
    assert.equal(trackRequests.filter(path => path === "/BValternatives-en.json").length, 1);
    assert.equal(submissions, 0);
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.close();
  });
  await test("保存转写设置保留导入字幕、译文与收藏，不触发其他面板重新读取", async () => {
    const page = await open("BVimport");
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 1);
    await importManual(page);
    await page.getByLabel("导入译文文件", { exact: true }).setInputFiles({ name: "translation.vtt", mimeType: "text/vtt",
      buffer: Buffer.from("WEBVTT\n\n00:00.000 --> 00:03.000\nImported translation\n") });
    const row = page.locator("#captionlens-embedded .cue").first();
    await row.hover();
    await row.getByRole("button", { name: "收藏第 1 句", exact: true }).click();
    await row.getByRole("button", { name: "取消收藏第 1 句", exact: true }).waitFor();
    const before = trackRequests.length;
    await setConnectionFixture(worker, "transcribeSettings:v1", { url: endpoint, apiKey: "changed-key" });
    // Negative assertion: allow the cross-context storage notification to arrive.
    await page.waitForTimeout(300);
    assert.equal(trackRequests.length, before);
    assert.equal(await page.locator("#captionlens-embedded .cue-text").first().innerText(), "手工导入字幕");
    assert.equal(await page.locator("#captionlens-embedded .translation").first().innerText(), "Imported translation");
    assert.equal(await row.getByRole("button", { name: "取消收藏第 1 句", exact: true }).getAttribute("aria-pressed"), "true");
    await page.close();
  });
  await test("已有保留字幕时转写失败仍能重试，点击后恢复字幕", async () => {
    const page = await open("BVretry");
    await page.getByRole("button", { name: "重试转写", exact: true }).waitFor();
    assert.equal(submissions, 1);
    await importManual(page);
    await page.getByRole("button", { name: "重新读取字幕", exact: true }).click();
    await page.getByRole("button", { name: "重试转写", exact: true }).waitFor();
    assert.equal(await page.locator("#captionlens-embedded .cue-text").first().innerText(), "手工导入字幕");
    assert.equal(submissions, 1, "A plain reread must not resubmit a failed task");
    rejectUpload = false;
    await page.getByRole("button", { name: "重试转写", exact: true }).click();
    await until(async () => await page.locator("#captionlens-embedded .cue-text").first().innerText() === "重试后的转写字幕");
    assert.equal(submissions, 2);
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.close();
  });
  for (const { captureDelay, transcribe } of [{ captureDelay: 0, transcribe: false }, { captureDelay: 1100, transcribe: false }, { captureDelay: 1100, transcribe: true }]) {
    await test("同 URL 换媒体后刷新不被旧播放器轮询取消（元数据延迟 " + captureDelay + "ms，" + (transcribe ? "转写" : "网页字幕") + "）", async () => {
      // Isolated UI contract fixture: timing is deterministic without relying on
      // a real site's media decoder or changing the user's browser profile.
      const page = await context.newPage();
      await page.setContent('<html><body><div id="root"></div></body></html>');
      await page.evaluate(({ delay, transcribe }) => {
        window.reviewCurrent = "A";
        window.reviewPendingStateReads = 0;
        let captures = 0;
        let transcriptionReads = 0;
        let captionsPending = false;
        const source = () => ({ tabId: 1, frameId: 0, index: 0, pageUrl: "https://example.test/watch",
          mediaIdentity: "media:https://example.test/" + window.reviewCurrent + ".mp4",
          title: "Video " + window.reviewCurrent, duration: 5,
          tracks: transcribe && window.reviewCurrent === "B" ? [] : [{ id: "native-0", kind: "native", index: 0, language: "en", label: "English" }] });
        const sendMessage = async request => {
          if (request.type === "capture") {
            if (captures++ && delay) await new Promise(resolve => setTimeout(resolve, delay));
            return { ok: true, data: [source()] };
          }
          if (request.type === "track") {
            const current = window.reviewCurrent;
            if (current === "B") {
              captionsPending = true;
              await new Promise(resolve => setTimeout(resolve, 1100));
              captionsPending = false;
            }
            return { ok: true, data: [{ start: 0, end: 3, text: current + " captions" }] };
          }
          if (request.type === "transcribe") {
            captionsPending = transcriptionReads++ === 0;
            return { ok: true, data: captionsPending
              ? { status: "running", message: "正在转写" }
              : { status: "ready", cues: [{ start: 0, end: 3, text: "B captions" }] } };
          }
          if (request.type === "control") {
            if (request.command.kind === "state" && request.source.mediaIdentity !== source().mediaIdentity)
              return { ok: false, error: "视频媒体已变化，请重新读取字幕。" };
            if (request.command.kind === "state" && captionsPending) window.reviewPendingStateReads++;
            return { ok: true, data: { time: 0, duration: 5, paused: true, rate: 1, loop: null } };
          }
          if (request.type === "bookmarks") return { ok: true, data: [] };
          return { ok: true };
        };
        window.chrome = { runtime: { id: "review", sendMessage }, storage: { local: { get: async () => ({}), set: async () => {} },
          onChanged: { addListener() {}, removeListener() {} } } };
      }, { delay: captureDelay, transcribe });
      await page.addScriptTag({ content: appFixture.outputFiles[0].text });
      await page.getByText("A captions", { exact: true }).waitFor();
      await page.evaluate(() => {
        window.reviewCurrent = "B";
        document.querySelector('[aria-label="重新读取字幕"]').click();
      });
      await page.getByText("B captions", { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await page.getByRole("alert").count(), 0);
      assert(await page.evaluate(() => window.reviewPendingStateReads > 0), "Player state polling must resume while captions are still being read or transcribed");
      await page.close();
    });
  }
  console.log("All " + results.length + " transcription UI review regressions passed.");
} catch (error) {
  if (context) for (const page of context.pages()) console.log("STATE", page.url(), (await page.locator("body").innerText().catch(() => "")).slice(-2500));
  throw error;
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}
