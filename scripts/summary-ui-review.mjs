import { chromium } from "playwright";
import { build } from "esbuild";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { readdir, readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const cssFile = (await readdir(resolve(root, "dist/assets"))).find(name => /^main-.*\.css$/.test(name));
assert(cssFile, "Build the extension before running the summary UI review");
const css = await readFile(resolve(root, "dist/assets", cssFile), "utf8");
const markdownEntry = createRequire(import.meta.url).resolve("react-markdown");
const fixture = await build({
  stdin: { resolveDir: root, sourcefile: "summary-review.tsx", loader: "tsx", contents: [
    'import React, {useLayoutEffect, useRef, useState} from "react";',
    'import {createRoot} from "react-dom/client";',
    'import {SummaryPanel} from "./src/components/SummaryPanel";',
    'const cues = Array.from({length:12}, (_,i) => ({start:i*10,end:i*10+5,text:"Cue "+i}));',
    'function Fixture() {',
    ' const [visible, setVisible] = useState(false); const list = useRef(null); const position = useRef(0);',
    ' const [revision, setRevision] = useState(0); const [connected, setConnected] = useState(true);',
    ' useLayoutEffect(() => { list.current.scrollTop = visible ? position.current : 0; }, [visible]);',
    ' return <><button id="toggle" onClick={() => { if(visible) position.current = list.current.scrollTop; setVisible(!visible); }}>Toggle</button>',
    ' <button id="update" onClick={()=>setRevision(revision+1)}>Update {revision}</button>',
    ' <button id="connect" onClick={()=>setConnected(!connected)}>Connect</button>',
    ' <div id="list" ref={list} style={{height:200,overflow:"auto"}}><SummaryPanel document="fixture" title="Fixture" cues={cues}',
    ' visible={visible} connected={connected} busy={false} onSeek={time=>{window.seekTimes.push(time);window.seekRevision=revision;}} onSettings={()=>{}} /></div></>;',
    '} createRoot(document.getElementById("root")).render(<Fixture/>);',
  ].join("\n") },
  bundle: true, write: false, format: "iife", target: "chrome116", define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "count-markdown-parses", setup(build) {
    build.onResolve({ filter: /^react-markdown$/ }, args => args.importer.endsWith("/SummaryMarkdown.tsx")
      ? { path: args.path, namespace: "count-markdown-parses" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "count-markdown-parses" }, () => ({ resolveDir: root, contents: [
      'import {createElement} from "react";',
      "import Markdown from " + JSON.stringify(markdownEntry) + ";",
      "export default function CountedMarkdown(props) {",
      " window.markdownParses = (window.markdownParses || 0) + 1;",
      " return createElement(Markdown, props);",
      "}",
    ].join("\n") }));
  } }],
});
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  const page = await browser.newPage();
  await page.route("http://captionlens.test/review", route => route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><style>' + css + '</style><div id="root" data-theme="light"></div>' }));
  await page.addInitScript(() => {
    window.reads = 0;
    window.seekTimes = [];
    window.copied = "";
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => { window.copied = text; } } });
    window.failNextRead = false;
    window.failStart = false;
    window.starts = 0;
    window.prepareDelay = 25;
    window.cancelKey = undefined;
    window.summaryRecord = { key: "summary:v1:" + "a".repeat(64), status: "ready", model: "fixture", updatedAt: 1,
      summary: { markdown: "# Overview\n\n" + Array.from({ length: 12 }, (_, i) =>
        "## Topic " + i + "\n\n" + "Details ".repeat(60) + " [Time " + i + "](#t=" + i * 10 + ")").join("\n\n") } };
    const seed = structuredClone(window.summaryRecord);
    window.chrome = { runtime: { id: "fixture", sendMessage: async message => {
      window.reads++;
      await new Promise(resolve => setTimeout(resolve, message.type === "summaryPrepare" ? window.prepareDelay : 25));
      if (message.type === "summaryRead" && window.failNextRead) {
        window.failNextRead = false;
        return { ok: false, error: "Temporary read failure" };
      }
      if (message.type === "summaryStart") {
        window.starts++;
        if (window.failStart) return { ok: false, error: "Please configure AI connection" };
        window.summaryRecord = { ...structuredClone(seed), updatedAt: Date.now() };
      }
      if (message.type === "summaryCancel") {
        window.cancelKey = message.key;
        window.summaryRecord = { ...window.summaryRecord, status: "error", message: "Cancelled", updatedAt: 3 };
      }
      const record = structuredClone(window.summaryRecord);
      return { ok: true, data: message.type === "summaryPrepare" ? { key: seed.key, record } : record };
    } } };
  });
  await page.goto("http://captionlens.test/review");
  await page.addScriptTag({ content: fixture.outputFiles[0].text });
  await page.locator("#toggle").waitFor();
  assert.equal(await page.evaluate(() => window.reads), 0);
  await page.locator("#toggle").click();
  await page.locator(".summary-time-link").nth(11).waitFor();
  await page.locator("#list").evaluate(list => { list.scrollTop = 400; });
  await page.locator("#toggle").click();
  await page.locator("#toggle").click();
  await page.locator(".summary-time-link").nth(11).waitFor();
  await page.waitForTimeout(100);
  assert.equal(await page.locator("#list").evaluate(list => list.scrollTop), 400);
  console.log("PASS summary scroll position survives a tab round trip");
  await page.evaluate(() => { window.failNextRead = true; });
  await page.getByRole("alert").filter({ hasText: "Temporary read failure" }).waitFor();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(await page.locator(".summary-time-link").count(), 12);
  console.log("PASS successful polling clears a transient read error without losing the summary");
  await page.evaluate(() => { window.failStart = true; });
  await page.getByRole("button", { name: "重新生成", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Please configure AI connection" }).waitFor();
  await page.waitForTimeout(1700);
  assert(await page.getByRole("alert").filter({ hasText: "Please configure AI connection" }).isVisible());
  console.log("PASS polling an unchanged cached result preserves a regeneration failure");
  await page.evaluate(() => {
    window.summaryRecord = { ...window.summaryRecord, status: "running", updatedAt: 2 };
    window.prepareDelay = 1000;
  });
  await page.getByRole("button", { name: "停止生成", exact: true }).waitFor();
  for (const width of [320, 480]) {
    await page.locator("#list").evaluate((list, width) => { list.style.width = width + "px"; }, width);
    const progress = await page.locator(".summary-progress").boundingBox();
    const stop = await page.getByRole("button", { name: "停止生成", exact: true }).boundingBox();
    assert(progress && stop);
    assert(Math.abs(progress.y + progress.height / 2 - stop.y - stop.height / 2) < 1, "Progress and stop button must be vertically aligned");
    assert(stop.x >= progress.x + progress.width, "Stop button must stay beside progress text");
    assert(await page.locator("#list").evaluate(list => list.scrollWidth <= list.clientWidth));
  }
  await page.locator("#list").evaluate(list => { list.style.width = ""; });
  console.log("PASS generation status and stop button align in narrow and wide panels");
  await page.locator("#toggle").click();
  await page.locator("#toggle").click();
  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await page.waitForFunction(() => window.cancelKey !== undefined);
  assert.equal(await page.evaluate(() => window.cancelKey), "summary:v1:" + "a".repeat(64));
  await page.getByRole("alert").filter({ hasText: "Cancelled" }).waitFor();
  console.log("PASS cancellation after reopening uses the displayed job key before cache loading completes");
  await page.reload();
  await page.addScriptTag({ content: fixture.outputFiles[0].text });
  await page.evaluate(() => { window.summaryRecord = undefined; window.failStart = true; });
  await page.locator("#toggle").click();
  await page.getByRole("button", { name: "生成总结", exact: true }).waitFor();
  await page.waitForTimeout(1700);
  assert.equal(await page.evaluate(() => window.starts), 0);
  await page.locator("#toggle").click();
  await page.locator("#toggle").click();
  await page.getByRole("button", { name: "生成总结", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Please configure AI connection" }).waitFor();
  await page.waitForTimeout(1700);
  assert(await page.getByRole("alert").filter({ hasText: "Please configure AI connection" }).isVisible());
  assert.equal(await page.evaluate(() => window.starts), 1);
  await page.evaluate(() => { window.failStart = false; });
  await page.getByRole("button", { name: "重试生成", exact: true }).click();
  await page.locator(".summary-time-link").nth(11).waitFor();
  assert.equal(await page.evaluate(() => window.starts), 2);
  await page.locator("#toggle").click();
  await page.evaluate(() => { window.summaryRecord = undefined; });
  await page.locator("#toggle").click();
  await page.getByRole("button", { name: "生成总结", exact: true }).waitFor();
  await page.waitForTimeout(1700);
  assert.equal(await page.evaluate(() => window.starts), 2);
  await page.getByRole("button", { name: "生成总结", exact: true }).click();
  await page.waitForFunction(() => window.starts === 3);
  await page.locator(".summary-time-link").nth(11).waitFor();
  console.log("PASS empty or evicted summaries wait for a click, failures remain visible, and explicit retries succeed");
  const markdown = "# 视频总结\n\n## 第一部分\n\n**同一段落**引用两个时刻 [00:10](#t=10) 和 [00:30](#t=30.5)。\n\n" +
    "- 要点一\n- 要点二\n\n[外部资料](https://example.test/article) [越界](#t=99999) [危险链接](javascript:alert(1))\n\n" +
    "![图片说明](https://tracker.test/pixel.png)\n\n<script>window.summaryUnsafe=true</script>";
  let imageRequests = 0;
  await page.route("https://tracker.test/**", route => { imageRequests++; return route.abort(); });
  await page.evaluate(markdown => { window.summaryRecord = { ...window.summaryRecord, summary: { markdown }, updatedAt: Date.now() }; }, markdown);
  await page.locator(".summary-markdown h2").filter({ hasText: "第一部分" }).waitFor();
  assert.equal(await page.locator(".summary-markdown p").filter({ hasText: "同一段落" }).locator(".summary-time-link").count(), 2);
  await page.getByRole("link", { name: "00:10", exact: true }).click();
  await page.getByRole("link", { name: "00:30", exact: true }).focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.seekTimes), [10, 30.5]);
  await page.waitForTimeout(1700);
  assert(await page.getByRole("link", { name: "00:30", exact: true }).evaluate(link => link === document.activeElement));
  assert.equal(await page.locator(".summary-markdown img, .summary-markdown script").count(), 0);
  assert.equal(await page.getByRole("link", { name: "越界", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "危险链接", exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.summaryUnsafe), undefined);
  assert.equal(imageRequests, 0);
  assert.equal(await page.getByRole("link", { name: "外部资料", exact: true }).getAttribute("rel"), "noopener noreferrer");
  console.log("PASS multiple inline citations seek independently; HTML, unsafe links and remote images stay inert");
  assert.deepEqual(await page.locator(".summary-actions button").allTextContents(), ["重新生成", "复制"]);
  const copyWidth = (await page.getByRole("button", { name: "复制", exact: true }).boundingBox()).width;
  await page.getByRole("button", { name: "复制", exact: true }).click();
  await page.waitForFunction(() => window.copied !== "");
  assert.equal(await page.evaluate(() => window.copied), markdown);
  const copied = page.getByRole("button", { name: "已复制", exact: true });
  await copied.waitFor();
  assert.equal((await copied.boundingBox()).width, copyWidth);
  assert.equal(await page.locator(".summary-copy-status").textContent(), "");
  assert.equal(await copied.locator("svg").evaluate(icon => getComputedStyle(icon).color), "rgb(35, 130, 75)");
  await page.locator("#root").evaluate(root => { root.dataset.theme = "dark"; });
  assert.equal(await copied.locator("svg").evaluate(icon => getComputedStyle(icon).color), "rgb(113, 217, 156)");
  await page.locator("#root").evaluate(root => { root.dataset.theme = "light"; });
  await page.waitForTimeout(1700);
  assert(await copied.isVisible(), "Copy feedback should remain for two seconds");
  await copied.click();
  await page.waitForTimeout(1100);
  assert(await copied.isVisible(), "Copying again should restart the feedback timer");
  await page.getByRole("button", { name: "复制", exact: true }).waitFor({ timeout: 1500 });
  console.log("PASS copy feedback uses a green check in the button, resets after two seconds, and restarts on repeat copy");
  await page.evaluate(() => {
    window.copied = "";
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    document.execCommand = command => {
      if (command !== "copy") return false;
      window.copied = document.querySelector("textarea").value;
      return true;
    };
  });
  await page.getByRole("button", { name: "复制", exact: true }).click();
  assert.equal(await page.evaluate(() => window.copied), markdown);
  assert.equal(await page.locator("textarea").count(), 0);
  assert(await page.getByRole("button", { name: "已复制", exact: true }).evaluate(button => button === document.activeElement));
  const selected = await page.locator(".summary-markdown").evaluate(body => {
    const range = document.createRange(); range.selectNodeContents(body);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    return selection.toString();
  });
  assert(selected.includes("同一段落") && selected.includes("00:10") && selected.includes("00:30"));
  console.log("PASS copying preserves original Markdown with all links, including HTTP-page fallback; prose is selectable");
  await page.evaluate(() => {
    window.summaryRecord = { ...window.summaryRecord, updatedAt: Date.now(), summary: {
      overview: "旧缓存仍然可读", points: [{ cueIndex: 1, title: "旧主题", detail: "旧总结的内容" }],
    } };
  });
  await page.locator(".summary-markdown h2").filter({ hasText: "旧主题" }).waitFor();
  assert.equal(await page.locator(".summary-point").count(), 0);
  assert.equal(await page.locator(".summary-time-link").getAttribute("href"), "#t=10");
  console.log("PASS legacy cached summaries render as plain Markdown without card controls");
  const parses = await page.evaluate(() => window.markdownParses);
  for (let i = 0; i < 5; i++) await page.locator("#update").click();
  await page.getByRole("link", { name: "00:10", exact: true }).click();
  assert.equal(await page.evaluate(() => window.seekRevision), 5);
  const seeks = await page.evaluate(() => window.seekTimes.length);
  await page.locator("#connect").click();
  assert.equal(await page.locator(".summary-time-link").getAttribute("aria-disabled"), "true");
  assert.equal(await page.locator(".summary-time-link").getAttribute("href"), null);
  await page.locator(".summary-time-link").evaluate(link => link.click());
  assert.equal(await page.evaluate(() => window.seekTimes.length), seeks);
  await page.locator("#connect").click();
  await page.getByRole("link", { name: "00:10", exact: true }).click();
  assert.equal(await page.evaluate(() => window.seekTimes.length), seeks + 1);
  assert.equal(await page.evaluate(() => window.markdownParses), parses);
  await page.evaluate(() => {
    window.summaryRecord = { ...window.summaryRecord, updatedAt: Date.now(), summary: { markdown: "# 新的总结\n\n正文 [00:30](#t=30)" } };
  });
  await page.locator(".summary-markdown h1").filter({ hasText: "新的总结" }).waitFor();
  assert.equal(await page.evaluate(() => window.markdownParses), parses + 1);
  console.log("PASS unchanged Markdown is not reparsed on playback updates; link callbacks and enabled state stay current");
} finally { await browser.close(); }
