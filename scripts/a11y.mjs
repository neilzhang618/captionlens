import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { readFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, extname } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const output = resolve(root, "test-results");
const profile = await mkdtemp(resolve(tmpdir(), "captionlens-a11y-"));
// Loopback is a secure context, matching the preview's Web Locks support.
// Requests are fulfilled below; this does not start a development server.
const origin = "http://localhost";
const results = [];
let context;
async function audit(page, label, selector) {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);
  if (selector) builder = builder.include(selector);
  const { violations, incomplete } = await builder.analyze();
  const summarize = items => items.map(({ id, impact, nodes }) => ({ id, impact,
    nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })) }));
  results.push({ label, violations: summarize(violations), incomplete: summarize(incomplete) });
  console.log(label + ": " + violations.length + " violations");
  if (violations.length) console.log(violations.map(item => item.id + " (" + item.nodes.length + " nodes)").join(", "));
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, "a11y.json"), JSON.stringify(results, null, 2));
}
async function exercise(page, host, selector, label) {
  await host.locator(".cue").first().waitFor();
  await audit(page, label + " / 字幕", selector);
  const settings = host.getByRole("button", {name:"阅读设置",exact:true});
  await settings.focus();
  await page.keyboard.press("Enter");
  await focused(host.getByRole("slider", {name:"字幕字号"}));
  await audit(page, label + " / 设置", selector);
  const exportButton = host.getByRole("button", {name:"导出",exact:true});
  await exportButton.click();
  await focused(host.getByRole("button", {name:"导出 SRT",exact:true}));
  // The background is scanned above; a popup intentionally covers some of its
  // targets. Audit the popup separately without disabling target-size checks.
  await audit(page, label + " / 导出弹层", selector ? [selector, ".dropdown"] : ".dropdown");
  await page.keyboard.press("Escape");
  await focused(exportButton);
  assert.equal(await exportButton.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Enter");
  await focused(host.getByRole("button", {name:"导出 SRT",exact:true}));
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  await focused(host.getByRole("button", {name:"导入译文",exact:true}));
  assert.equal(await exportButton.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Escape");
  await focused(settings);
  assert.equal(await settings.getAttribute("aria-expanded"), "false");

  const search = host.getByRole("button", {name:"搜索字幕",exact:true});
  await search.focus();
  await page.keyboard.press("Enter");
  const input = host.getByRole("textbox", {name:"搜索字幕",exact:true});
  await focused(input);
  await input.dispatchEvent("keydown", {key:"Escape",isComposing:true});
  assert.equal(await search.getAttribute("aria-expanded"), "true", "IME Escape must not close search");
  await input.fill("no-matching-caption");
  await until(async () => await host.locator('[role="status"]').filter({hasText:"找到 0 条匹配字幕"}).count() === 1);
  await audit(page, label + " / 搜索无结果", selector);
  await page.keyboard.press("Tab");
  await focused(host.getByRole("button", {name:"清除搜索",exact:true}));
  await page.keyboard.press("Enter");
  await focused(input);
  assert.equal(await input.inputValue(), "");
  const tracks = host.getByRole("button", {name:"字幕与译文设置",exact:true});
  await tracks.click();
  await audit(page, label + " / 搜索和轨道", selector);
  await host.locator(".track-selects button:enabled, .track-selects select:enabled").first().focus();
  await page.keyboard.press("Escape");
  await focused(tracks);
  assert.equal(await tracks.getAttribute("aria-expanded"), "false");
  await input.focus();
  await page.keyboard.press("Escape");
  await focused(search);
  assert.equal(await search.getAttribute("aria-expanded"), "false");

  const list = host.getByRole("region", {name:"字幕列表",exact:true});
  await settings.hover();
  await list.focus();
  assert.equal(await host.getByRole("button", {name:/自动跟随字幕/}).getAttribute("aria-pressed"), "false");
  assert(await list.evaluate(el => getComputedStyle(el).outlineStyle !== "none"));
  await page.keyboard.press("End");
  if (await list.evaluate(el => el.scrollHeight > el.clientHeight)) {
    await until(async () => await list.evaluate(el => el.scrollTop > 0));
  }
  await page.keyboard.press("Home");
  await until(async () => await list.evaluate(el => el.scrollTop) === 0);
  // Reach hover-only actions through the real keyboard tab order.
  await page.keyboard.press("Tab");
  await focused(host.locator(".cue-time").first());
  await page.keyboard.press("Tab");
  await focused(host.locator(".cue-text").first());
  await page.keyboard.press("Tab");
  const bookmark = host.getByRole("button", {name:"收藏第 1 句",exact:true});
  await focused(bookmark);
  await until(async () => await host.locator(".cue-actions").first().evaluate(el => getComputedStyle(el).opacity) === "1");
  assert.equal(await bookmark.getAttribute("title"), "收藏第 1 句");
  await page.keyboard.press("Space");
  const saved = host.getByRole("button", {name:"取消收藏第 1 句",exact:true});
  await until(async () => await saved.getAttribute("aria-pressed") === "true");
  assert.equal(await saved.getAttribute("title"), "取消收藏第 1 句");
  await page.keyboard.press("Tab");
  const loop = host.getByRole("button", {name:"循环第 1 句",exact:true});
  await focused(loop);
  assert.equal(await loop.getAttribute("title"), "循环第 1 句");
  await page.keyboard.press("Enter");
  await until(async () => await loop.getAttribute("aria-pressed") === "true");
  assert.equal(await loop.getAttribute("title"), "停止循环第 1 句");
  await audit(page, label + " / 键盘收藏与循环", selector);
  await loop.press("Enter");
  await until(async () => await loop.getAttribute("aria-pressed") === "false");
  const pause = host.getByRole("button", {name:"暂停",exact:true});
  if (await pause.count()) await pause.click();

  const notes = host.getByRole("button", {name:"笔记",exact:true});
  await notes.click();
  assert.equal(await notes.getAttribute("aria-pressed"), "true");
  await audit(page, label + " / 空白笔记", selector);
  await host.getByRole("textbox", {name:"笔记 1",exact:true}).fill("A note for accessibility checks.");
  await audit(page, label + " / 学习笔记", selector);
  await host.getByRole("button", {name:"删除笔记 1",exact:true}).click();
  await focused(host.getByRole("region", {name:"学习笔记列表",exact:true}));
  await audit(page, label + " / 无笔记", selector);

  await host.getByRole("button", {name:"字幕",exact:true}).click();
  await host.locator('input[aria-label="导入字幕文件"]').setInputFiles({name:"invalid.srt",mimeType:"text/plain",buffer:Buffer.from("Not a subtitle")});
  await host.getByRole("alert").waitFor();
  await audit(page, label + " / 错误提示", selector);
  await host.getByRole("button", {name:"关闭提示",exact:true}).click();
  await focused(host.getByRole("button", {name:"重新读取字幕",exact:true}));

  const previousViewport = page.viewportSize();
  await page.setViewportSize({width:320,height:760});
  await page.screenshot({path:resolve(output, "a11y-" + label + ".png"),fullPage:true});
  assert(await host.locator(".caption-panel").evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Panel must reflow at 320px");
  assert(await host.locator(".web-shell, .extension-shell").evaluate(el => el.scrollWidth <= el.clientWidth + 1), "App must reflow at 320px");
  await settings.click();
  await host.getByRole("slider", {name:"字幕字号"}).fill("24");
  await audit(page, label + " / 窄屏设置与最大字号", selector);
  await host.getByRole("slider", {name:"字幕字号"}).fill("18");
  await host.getByRole("button", {name:"收起设置",exact:true}).click();
  await audit(page, label + " / 窄屏", selector);
  await page.setViewportSize(previousViewport);
  console.log("PASS " + label + " keyboard, focus, tooltips, states and reflow");
}
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Accessibility interaction timed out");
}
async function focused(locator) {
  await until(async () => await locator.evaluate(el => el.getRootNode().activeElement === el));
}
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width:1200,height:900}, reducedMotion: "reduce",
    args: ["--disable-extensions-except=" + dist, "--load-extension=" + dist, "--enable-unsafe-extension-debugging"],
  });
  await context.route(origin + "/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/video") return route.fulfill({ contentType:"text/html; charset=utf-8", body:
      '<!doctype html><html lang="en"><title>Video fixture</title><style>video{max-width:100%}</style><main><h1>Video fixture</h1><video src="/demo.mp4" controls><track kind="subtitles" label="English" srclang="en" src="/demo.vtt"></video></main></html>' });
    const file = resolve(dist, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
    if (!file.startsWith(dist + "/")) return route.fulfill({status:403,body:""});
    const types = {".html":"text/html; charset=utf-8",".js":"application/javascript",".css":"text/css",".mp4":"video/mp4",".vtt":"text/vtt",".png":"image/png"};
    try { await route.fulfill({body:await readFile(file), contentType:types[extname(file)] ?? "application/octet-stream"}); }
    catch { await route.fulfill({status:404,body:""}); }
  });
  const preview = await context.newPage();
  await preview.goto(origin);
  for (const viewport of [{width:320,height:760}, {width:375,height:500}]) {
    await preview.setViewportSize(viewport);
    const guide = preview.getByRole("button", {name:"使用指南",exact:true});
    for (const close of ["Escape", "收起设置"]) {
      await guide.focus();
      await preview.keyboard.press("Enter");
      await focused(preview.getByRole("slider", {name:"字幕字号"}));
      assert(await guide.evaluate(el => el.getBoundingClientRect().bottom < 0), "Opening settings must scroll the guide out of view for this regression");
      if (close === "Escape") await preview.keyboard.press("Escape");
      else {
        await preview.getByRole("button", {name:close,exact:true}).focus();
        await preview.keyboard.press("Enter");
      }
      await focused(guide);
      assert(await guide.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
      }), "Returning focus to the guide must make it visible");
    }
  }
  await preview.setViewportSize({width:1200,height:900});
  console.log("PASS 页头使用指南在窄屏与矮窗口关闭后返回可见焦点");
  await exercise(preview, preview, undefined, "网页预览");
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const video = await context.newPage();
  await video.goto(origin + "/video");
  const cdp = await context.browser().newBrowserCDPSession();
  const {targetInfos} = await cdp.send("Target.getTargets", {filter:[{type:"tab",exclude:false}]});
  const target = targetInfos.find(target => target.url === video.url());
  await cdp.send("Extensions.triggerAction", {id,targetId:target.targetId});
  const embedded = video.locator("#captionlens-embedded");
  await exercise(video, embedded, "#captionlens-embedded", "页面内字幕栏");
  await video.locator("video").focus();
  await embedded.getByRole("button", {name:"关闭页面字幕栏",exact:true}).click();
  await focused(video.locator("video"));
  assert.equal(await embedded.count(), 0);
  // Use a separate source URL so bookmark state does not carry into this audit.
  await video.goto(origin + "/video?mode=sidebar");
  const tabId = await worker.evaluate(url => chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === url).id), video.url());
  await worker.evaluate(tabId => chrome.scripting.executeScript({target:{tabId},func:()=>{}}),tabId);
  const panel = await context.newPage();
  await panel.goto("chrome-extension://" + id + "/sidepanel.html?tabId=" + tabId);
  await exercise(panel, panel, undefined, "扩展侧栏");
  await mkdir(output,{recursive:true});
  await writeFile(resolve(output,"a11y.json"),JSON.stringify(results,null,2));
  const failures = results.filter(result => result.violations.length);
  for (const result of failures) console.log(JSON.stringify(result,null,2));
  assert.equal(failures.length,0,"Accessibility violations: see test-results/a11y.json");
} finally {
  await context?.close();
  await rm(profile,{recursive:true,force:true});
}
