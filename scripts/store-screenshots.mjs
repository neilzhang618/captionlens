import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
const archive = resolve(root, "release/captionlens-0.2.3-chrome-web-store.zip");
const output = resolve(process.argv[2] ?? resolve(root, "release/store-assets-0.2.3"));
const digest = createHash("sha256").update(await readFile(archive)).digest("hex");
assert.equal(digest, "371e7d4bb333ecaa36189c59a391d263b301a6af8dd6028bd8ad175ebc261387");
await mkdir(output);
const temporary = await mkdtemp(resolve(tmpdir(), "captionlens-store-"));
const extension = resolve(temporary, "extension");
await mkdir(extension);
execFileSync("unzip", ["-q", archive, "-d", extension]);
const manifest = JSON.parse(await readFile(resolve(extension, "manifest.json"), "utf8"));
assert.equal(manifest.version, "0.2.3");
const origin = "https://captionlens-demo.test";
const fixture = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Make room for attention · 原创示例</title>
<style>
* { box-sizing: border-box; } body { margin: 0; background: #f7f6f3; color: #302939;
font: 15px/1.7 "Noto Sans CJK SC", sans-serif; }
header { height: 56px; padding: 0 24px; display: flex; align-items: center;
justify-content: space-between; background: white; border-bottom: 1px solid #e8e4ed; }
header strong { color: #70547f; } header span, .meta { font-size: 13px; color: #766b80; }
main { padding: 16px 24px; display: grid; grid-template-columns: minmax(0, 1fr) 440px;
grid-template-rows: auto 1fr; gap: 20px 24px; align-items: start; }
video { width: 100%; aspect-ratio: 16/9; border-radius: 10px; background: #cab6d2; }
#captionlens-embedded { grid-column: 2; grid-row: 1 / 3; }
section { grid-column: 1; } h1 { margin: 0 0 8px; font-size: 26px; font-weight: 600; }
p { margin: 12px 0; } .meta { margin-top: 20px; } .tag { display: inline-block;
padding: 3px 10px; background: #eee8f2; color: #70547f; border-radius: 5px; font-size: 12px; }
</style>
<header><strong>CaptionLens · 演示素材</strong><span>自制视频与字幕 / 非第三方平台页面</span></header>
<main><video controls preload="auto" poster="/demo-poster.png" src="/demo.mp4">
<track default kind="subtitles" srclang="en" label="English" src="/demo.vtt"></video>
<section><span class="tag">原创示例 · 01:24</span><h1>Make room for attention</h1>
<p>给注意力留一点空间。</p><p>从一件真正重要的事开始，用自己的语言记下理解。</p>
<p class="meta">画面、英文字幕与中文译文均为项目自制演示素材。<br>
右侧为 CaptionLens 0.2.3 扩展的实际运行界面。<br>双语对照使用手动导入的中文译文，不是自动翻译。</p></section></main></html>`;
let context;
const images = [];
async function waitForCount(locator, count) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await locator.count() === count) return;
    await setTimeout(80);
  }
  assert.equal(await locator.count(), count);
}
try {
  context = await chromium.launchPersistentContext(resolve(temporary, "profile"), {
    channel: "chromium", headless: true, viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1, locale: "zh-CN", colorScheme: "light", reducedMotion: "reduce",
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension,
      "--enable-unsafe-extension-debugging"],
  });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: fixture });
    const types = { "/demo.mp4": "video/mp4", "/demo.vtt": "text/vtt", "/demo-poster.png": "image/png" };
    if (!types[url.pathname]) return route.fulfill({ status: 404, body: "" });
    const bytes = await readFile(resolve(root, "public", url.pathname.slice(1)));
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] ?? 0);
    const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    return route.fulfill({ status: range ? 206 : 200, contentType: types[url.pathname],
      body: bytes.subarray(start, end + 1), headers: { "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${start}-${end}/${bytes.length}` } : {}) } });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector("video").duration === 84);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const extensionId = new URL(worker.url()).host;
  const browserSession = await context.browser().newBrowserCDPSession();
  const { targetInfos } = await browserSession.send("Target.getTargets", {
    filter: [{ type: "tab", exclude: false }],
  });
  const target = targetInfos.find(item => item.url === page.url());
  assert(target);
  await browserSession.send("Extensions.triggerAction", { id: extensionId, targetId: target.targetId });
  const panel = page.locator("#captionlens-embedded");
  await waitForCount(panel.locator(".cue"), 14);
  const demo = await build({ entryPoints: [resolve(root, "src/demo.ts")], bundle: true, write: false, format: "esm" });
  const { demoTranslation } = await import("data:text/javascript;base64," + Buffer.from(demo.outputFiles[0].text).toString("base64"));
  const timestamp = seconds => `00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.000`;
  const translatedVtt = "WEBVTT\n\n" + demoTranslation.map(cue => `${timestamp(cue.start)} --> ${timestamp(Math.ceil(cue.end))}\n${cue.text}\n`).join("\n");
  await panel.getByLabel("导入译文文件").setInputFiles({ name: "attention.zh.vtt", mimeType: "text/vtt", buffer: Buffer.from(translatedVtt) });
  await panel.locator(".translation").first().waitFor();
  await page.locator("video").evaluate(video => { video.pause(); video.currentTime = 18; });
  await page.waitForFunction(() => {
    const video = document.querySelector("video");
    return !video.seeking && video.readyState >= 2 && video.currentTime === 18;
  });
  await panel.locator(".play-time").filter({ hasText: "00:18" }).waitFor();
  async function capture(name) {
    await panel.locator(".toast").waitFor({ state: "detached" });
    await page.mouse.move(10, 55);
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const box = await panel.boundingBox();
    assert(box && box.y + box.height <= 800, "Entire extension panel must be visible");
    assert.equal(await panel.getByRole("alert").count(), 0);
    await page.screenshot({ path: resolve(output, name), animations: "disabled" });
    images.push(name);
    console.log("Captured " + name);
  }
  await capture("01-bilingual.png");
  await panel.getByRole("button", { name: "搜索字幕", exact: true }).click();
  await panel.getByRole("textbox", { name: "搜索字幕", exact: true }).fill("attention");
  await waitForCount(panel.locator(".cue"), 2);
  await capture("02-search.png");
  await panel.getByRole("button", { name: "搜索字幕", exact: true }).click();
  const bookmark = panel.getByRole("button", { name: "收藏第 7 句", exact: true });
  await bookmark.locator("xpath=ancestor::article").hover();
  await bookmark.click();
  await panel.getByRole("button", { name: "笔记", exact: true }).click();
  await panel.getByRole("textbox", { name: "笔记 1", exact: true }).fill("先开始，再完善。\n用自己的语言复述，才能真正理解。");
  await capture("03-notes.png");
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  await panel.getByRole("button", { name: "阅读设置", exact: true }).click();
  await panel.getByRole("button", { name: "导出", exact: true }).click();
  await panel.getByRole("button", { name: "导出 SRT", exact: true }).waitFor();
  await capture("04-export.png");
  assert.deepEqual(errors, []);
  await writeFile(resolve(output, "icon128.png"), await readFile(resolve(extension, "icon128.png")));
  await writeFile(resolve(output, "capture.json"), JSON.stringify({ version: manifest.version, archive, sha256: digest,
    capturedAt: new Date().toISOString(), viewport: { width: 1280, height: 800 }, images,
    scope: "Actual packaged extension, genuine toolbar activeTab grant, authored local video/subtitle fixture. Not a YouTube/Bilibili live-site capture. Chinese translation imported through UI. No external AI configured.",
  }, null, 2) + "\n");
} finally {
  await context?.close();
  await rm(temporary, { recursive: true, force: true });
}
