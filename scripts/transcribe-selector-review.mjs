import { chromium } from "playwright";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
// Render the current App with controlled message replies. No service, extension
// installation, shared dist output or user browser profile is modified.
const bundle = await build({
  stdin: { contents: 'import {createRoot} from "react-dom/client"; import App from "./src/App.tsx"; createRoot(document.getElementById("root")).render(<App embedded={window.fixtureEmbedded} />);',
    resolveDir: root, loader: "tsx" },
  bundle: true, format: "iife", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const browser = await chromium.launch({ headless: true });
let passed = 0;
try {
  for (const embedded of [true, false]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.route("http://selector-review.test/**", route => route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' }));
    await page.goto("http://selector-review.test/?tabId=1");
    await page.evaluate(embedded => {
      window.fixtureEmbedded = embedded;
      const base = { tabId: 1, frameId: 0, pageUrl: location.href, title: "Selector fixture", duration: 30, pending: false };
      const sources = [
        { ...base, index: 0, tracks: [], mediaIdentity: "media:http://selector-review.test/first.mp4" },
        { ...base, index: 1, tracks: [{ id: "en", kind: "native", language: "en", label: "English", index: 0 }], mediaIdentity: "media:http://selector-review.test/second.mp4" },
        { ...base, index: 2, tracks: [], mediaIdentity: "media:http://selector-review.test/third.mp4" },
      ];
      const event = { addListener() {}, removeListener() {} };
      window.chrome = {
        runtime: { id: "fixture", sendMessage: async message => {
          if (message.type === "capture") return { ok: true, data: sources };
          if (message.type === "control") return { ok: true, data: { time: 0, duration: 30, paused: true, rate: 1 } };
          if (message.type === "bookmarks") return { ok: true, data: { revision: 0, items: [] } };
          if (message.type === "track") return { ok: true, data: [{ start: 0, end: 3, text: "第二个视频的正常字幕" }] };
          if (message.type === "transcribe" && message.source.index === 0) return { ok: false, error: "第一个视频转写失败" };
          if (message.type === "transcribe" && message.source.index === 2) return new Promise(resolve => {
            window.finishOldTranscription = () => resolve({ ok: false, error: "已过期的第三个视频错误" });
          });
          throw new Error("Unexpected fixture message: " + message.type);
        } },
        storage: { local: { get: async () => ({}) }, onChanged: event },
        windows: { getCurrent: async () => ({ id: 1 }) },
        tabs: { query: async () => [{ id: 1 }], onActivated: event, onUpdated: event },
      };
    }, embedded);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole("alert").filter({ hasText: "第一个视频转写失败" }).waitFor();
    await page.getByLabel("选择视频", { exact: true }).selectOption("1:0:1");
    await page.getByRole("button", { name: "第二个视频的正常字幕", exact: true }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0, "A successful source switch must clear the previous video error");
    console.log("PASS " + (embedded ? "页面内" : "侧栏") + "：切换到可读视频清除上一视频错误");
    passed++;

    await page.getByLabel("选择视频", { exact: true }).selectOption("1:0:2");
    await page.waitForFunction(() => !!window.finishOldTranscription);
    await page.getByLabel("导入字幕文件", { exact: true }).setInputFiles({ name: "current.srt", mimeType: "text/plain",
      buffer: Buffer.from("1\n00:00:00,000 --> 00:00:03,000\n当前手工字幕\n") });
    await page.getByRole("button", { name: "当前手工字幕", exact: true }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.evaluate(() => window.finishOldTranscription());
    // Let the obsolete promise catch/finally and React rendering settle before
    // asserting the absence of an error from that superseded source.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator(".cue-text").first().innerText(), "当前手工字幕");
    assert.equal(await page.getByRole("alert").count(), 0, "An obsolete transcription failure must not overwrite an imported transcript");
    assert.equal(await page.getByRole("button", { name: "重新读取字幕", exact: true }).isEnabled(), true);
    console.log("PASS " + (embedded ? "页面内" : "侧栏") + "：导入字幕后忽略已过期的转写失败");
    passed++;
    await page.close();
  }
  console.log("All " + passed + " selector regressions passed.");
} finally {
  await browser.close();
}
