import { chromium } from "playwright";
import { build } from "esbuild";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const fixture = await build({
  stdin: { resolveDir: root, sourcefile: "summary-review.tsx", loader: "tsx", contents: [
    'import React, {useLayoutEffect, useRef, useState} from "react";',
    'import {createRoot} from "react-dom/client";',
    'import {SummaryPanel} from "./src/components/SummaryPanel";',
    'const cues = Array.from({length:12}, (_,i) => ({start:i*10,end:i*10+5,text:"Cue "+i}));',
    'function Fixture() {',
    ' const [visible, setVisible] = useState(false); const list = useRef(null); const position = useRef(0);',
    ' useLayoutEffect(() => { list.current.scrollTop = visible ? position.current : 0; }, [visible]);',
    ' return <><button id="toggle" onClick={() => { if(visible) position.current = list.current.scrollTop; setVisible(!visible); }}>Toggle</button>',
    ' <div id="list" ref={list} style={{height:200,overflow:"auto"}}><SummaryPanel document="fixture" title="Fixture" cues={cues}',
    ' visible={visible} connected={true} busy={false} onSeek={()=>{}} onSettings={()=>{}} /></div></>;',
    '} createRoot(document.getElementById("root")).render(<Fixture/>);',
  ].join("\n") },
  bundle: true, write: false, format: "iife", target: "chrome116", define: { "process.env.NODE_ENV": '"production"' },
});
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  const page = await browser.newPage();
  await page.route("http://captionlens.test/review", route => route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' }));
  await page.addInitScript(() => {
    window.reads = 0;
    window.failNextRead = false;
    window.failStart = false;
    window.starts = 0;
    window.prepareDelay = 25;
    window.cancelKey = undefined;
    window.summaryRecord = { key: "summary:v1:" + "a".repeat(64), status: "ready", model: "fixture", updatedAt: 1,
      summary: { overview: "Overview", points: Array.from({ length: 12 }, (_, i) => ({ cueIndex: i, title: "Point " + i, detail: "Details ".repeat(60) })) } };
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
  await page.locator(".summary-point").nth(11).waitFor();
  await page.locator("#list").evaluate(list => { list.scrollTop = 400; });
  await page.locator("#toggle").click();
  await page.locator("#toggle").click();
  await page.locator(".summary-point").nth(11).waitFor();
  await page.waitForTimeout(100);
  assert.equal(await page.locator("#list").evaluate(list => list.scrollTop), 400);
  console.log("PASS summary scroll position survives a tab round trip");
  await page.evaluate(() => { window.failNextRead = true; });
  await page.getByRole("alert").filter({ hasText: "Temporary read failure" }).waitFor();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(await page.locator(".summary-point").count(), 12);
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
  await page.getByRole("alert").filter({ hasText: "Please configure AI connection" }).waitFor();
  assert.equal(await page.evaluate(() => window.starts), 1);
  await page.evaluate(() => { window.failStart = false; });
  await page.getByRole("button", { name: "生成总结", exact: true }).click();
  await page.locator(".summary-point").nth(11).waitFor();
  assert.equal(await page.evaluate(() => window.starts), 2);
  await page.locator("#toggle").click();
  await page.evaluate(() => { window.summaryRecord = undefined; });
  await page.locator("#toggle").click();
  await page.waitForFunction(() => window.starts === 3);
  await page.locator(".summary-point").nth(11).waitFor();
  console.log("PASS a successful manual retry allows automatic regeneration after LRU eviction");
} finally { await browser.close(); }
