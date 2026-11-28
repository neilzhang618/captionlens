import { chromium } from "playwright";
import { readFile, mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const output = resolve(root, "test-results");
const profile = await mkdtemp(resolve(tmpdir(), "captionlens-review-"));
let context;
const results = [];
const tabsOnly = process.argv.includes("--tabs-only");
const themeOnly = process.argv.includes("--theme-only");
async function until(fn, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error("Regression condition timed out");
}
async function test(name, fn) { await fn(); results.push(name); console.log("PASS " + name); }
async function clickCueAction(host, name) {
  const button = host.getByRole("button", {name, exact:true});
  await button.locator("xpath=ancestor::article").hover();
  await button.click();
}
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: { width: 1200, height: 900 },
    args: ["--disable-extensions-except=" + dist, "--load-extension=" + dist, "--enable-unsafe-extension-debugging"],
  });
  const errors = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const cdp = await context.browser().newBrowserCDPSession();
  const media = await readFile(resolve(dist, "demo.mp4"));
  let temporaryFailures = 0;
  let subtitleGate;
  const subtitleGates = new Map();
  let subtitleRevision = 0;
  function holdSubtitle(bvid) {
    let release;
    const gate = { bvid, seen: false, fail: false, wait: new Promise(resolve => { release = resolve; }),
      started: () => { gate.seen = true; }, release: () => {
        if (subtitleGates.get(bvid) === gate) subtitleGates.delete(bvid);
        release();
      } };
    subtitleGates.set(bvid, gate);
    return gate;
  }
  const headers = { "access-control-allow-origin": "https://www.bilibili.com", "access-control-allow-credentials": "true" };
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (!["www.bilibili.com", "api.bilibili.com", "i0.hdslb.com", "www.youtube.com", "captionlens.test"].includes(url.hostname)) return route.continue();
    if (url.pathname === "/fixture.mp4") {
      const range = route.request().headers().range?.match(/bytes=(\d+)-(\d*)/);
      const start = Number(range?.[1] ?? 0), end = range?.[2] ? Math.min(+range[2], media.length - 1) : media.length - 1;
      return route.fulfill({ status: range ? 206 : 200, body: media.subarray(start, end + 1), contentType: "video/mp4",
        headers: { "accept-ranges": "bytes", ...(range ? { "content-range": "bytes " + start + "-" + end + "/" + media.length } : {}) } });
    }
    if (url.hostname === "api.bilibili.com") {
      const bvid = url.searchParams.get("bvid");
      if (bvid === "BVtemporary" && temporaryFailures++ === 0) return route.abort("failed");
      const languages = bvid.startsWith("BVlanguages") ? [
        { id_str: bvid + "-en", lan: "ai-en", lan_doc: "English", subtitle_url: "//i0.hdslb.com/" + bvid + "-en.json" },
        { id_str: bvid + "-ja", lan: "ja", lan_doc: "日本語", subtitle_url: "//i0.hdslb.com/" + bvid + "-ja.json" },
      ] : [];
      return route.fulfill({ headers, json: { code: 0, data: { bvid, cid: Number(url.searchParams.get("cid")), subtitle: { subtitles: [
        ...languages,
        { id_str: bvid, lan: "zh-CN", lan_doc: "中文", subtitle_url: "//i0.hdslb.com/" + bvid + ".json" },
      ] } } } });
    }
    if (url.hostname === "i0.hdslb.com") {
      const bvid = url.pathname.slice(1, -5);
      if (bvid === "BVlanguagesBroken-en") return route.fulfill({status:503,headers,body:"Unavailable"});
      const gate = subtitleGates.get(bvid) ?? (subtitleGate && bvid === (subtitleGate.bvid ?? "BVreviewA") ? subtitleGate : undefined);
      if (gate) {
        gate.started();
        await gate.wait;
        if (gate.fail) return route.fulfill({status:503,headers,body:"Delayed failure"});
      }
      const step = bvid === "BVlong" ? 0.12 : 2;
      const version = bvid === "BVlanguagesSlow" ? " revision " + subtitleRevision : "";
      return route.fulfill({ headers, json: { body: Array.from({length: bvid === "BVlong" ? 645 : 40}, (_, i) => ({from:i*step,to:i*step+step*0.9,content:bvid + version + " caption " + i})) } });
    }
    if (url.pathname === "/captions.vtt") return route.fulfill({ contentType: "text/vtt", body: "WEBVTT\n\n00:00.000 --> 00:02.000\nNative dialogue\n" });
    if (url.pathname === "/empty") return route.fulfill({contentType:"text/html",body:"<title>No video</title><p>No video here</p>"});
    const bvid = url.pathname.match(/\/video\/(BV\w+)/)?.[1];
    if (bvid === "BVhydrate") return route.fulfill({ contentType: "text/html", body: '<title>Hydration fixture</title><div id="app" data-server-rendered="true"><header id="biliMainHeader">Native navigation</header><video src="/fixture.mp4" controls></video><aside class="right-container-inner"><div id="danmukuBox"></div></aside></div><script>window.__INITIAL_STATE__={videoData:{bvid:"BVhydrate",cid:10}}</script>' });
    const metadata = bvid ? "window.__INITIAL_STATE__={videoData:{bvid:" + JSON.stringify(bvid) + ",pages:[{page:1,cid:10},{page:2,cid:20}]}}" : "";
    const setup = bvid === "BVslow" ? "setTimeout(()=>{" + metadata + "},8000)" : metadata;
    return route.fulfill({ contentType: "text/html", body: '<title>' + (bvid ?? "Native video") + '</title><style>body{display:flex;align-items:flex-start;gap:20px}video{width:600px}aside{width:350px}</style><video src="/fixture.mp4" controls>' + (!bvid ? '<track kind="subtitles" label="English" srclang="en" src="/captions.vtt">' : '') + '</video><aside class="right-container-inner"><div id="danmukuBox"></div></aside><script>' + setup + '</script>' });
  });
  async function videoPage(bvid, query = "", count = 40) {
    const page = await context.newPage();
    await page.goto("https://www.bilibili.com/video/" + bvid + "/" + query);
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === count, 25000);
    return page;
  }
  async function tabInfo(page) {
    return worker.evaluate(url => chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === url)), page.url());
  }
  let panelCounter = 0;
  async function panelInWindow(windowId, followActive = false, count = 40) {
    // Standalone rendering checks pin their video because the panel is itself
    // a browser tab. Lifecycle checks use the normal, unpinned sidebar path.
    const binding = await worker.evaluate(id => chrome.storage.session.get("captionWindow:" + id).then(saved => saved["captionWindow:" + id]),windowId);
    const url = "chrome-extension://" + id + "/sidepanel.html?review=" + (++panelCounter) +
      (followActive ? "" : "&tabId=" + binding.tabId);
    await worker.evaluate(({windowId,url,active}) => chrome.tabs.create({windowId,url,active}), {windowId,url,active:!followActive});
    await until(() => context.pages().some(page => page.url() === url));
    const panel = context.pages().find(page => page.url() === url);
    await until(async () => await panel.locator(".cue").count() === count);
    return panel;
  }
  async function returnToCaptions(host) {
    const positions = await host.locator(".panel-tabs").evaluate(async tabs => {
      tabs.querySelector("button").click();
      const positions = [];
      for (let frame = 0; frame < 10; frame++) {
        await new Promise(requestAnimationFrame);
        positions.push(tabs.closest(".caption-panel").querySelector(".caption-list").scrollTop);
      }
      return positions;
    });
    assert(Math.max(...positions) - Math.min(...positions) < 1, "Returning to captions should position before painting, without a long animation");
    return positions[0];
  }
  if (!tabsOnly && !themeOnly) {
  await test("多语言默认中文主轨、英文副轨，页面与侧栏均不开双语", async () => {
    const page = await videoPage("BVlanguages");
    const embedded = page.locator("#captionlens-embedded");
    await embedded.getByRole("button", {name:"打开侧栏",exact:true}).click();
    const panel = await panelInWindow((await tabInfo(page)).windowId);
    for (const host of [embedded, panel]) {
      await host.getByRole("button", {name:"字幕与译文设置",exact:true}).click();
      const bilingual = host.getByRole("button", {name:"双语",exact:true});
      const defaults = async () => {
        assert.equal(await host.getByLabel("字幕轨道",{exact:true}).inputValue(),"bilibili-BVlanguages");
        assert.equal(await host.getByLabel("译文轨道",{exact:true}).inputValue(),"bilibili-BVlanguages-en");
        assert.equal(await host.locator(".cue-text").first().innerText(),"BVlanguages caption 0");
        assert.equal(await host.locator(".translation").count(),0);
        assert.equal(await bilingual.getAttribute("aria-pressed"),"false");
        await until(async () => !(await bilingual.isDisabled()));
      };
      await defaults();
      await bilingual.click();
      await until(async () => await host.locator(".translation").count() === 40);
      assert.equal(await host.locator(".translation").first().innerText(),"BVlanguages-en caption 0");
      await host.getByRole("button", {name:"重新读取字幕",exact:true}).click();
      await until(async () => await bilingual.getAttribute("aria-pressed") === "false");
      await defaults();
    }
    await panel.close();
    await page.close();
  });
  await test("默认英文轨读取失败仍显示中文主轨", async () => {
    const page = await videoPage("BVlanguagesBroken");
    const host = page.locator("#captionlens-embedded");
    assert.equal(await host.locator(".cue-text").first().innerText(),"BVlanguagesBroken caption 0");
    await host.getByRole("alert").waitFor();
    assert.match(await host.getByRole("alert").innerText(),/英文译文读取失败/);
    assert.equal(await host.locator(".translation").count(),0);
    await page.close();
  });
  await test("慢英文不阻塞两种模式的中文首屏、刷新及操作", async () => {
    let gate = holdSubtitle("BVlanguagesSlow-en");
    let page, panel;
    try {
      page = await videoPage("BVlanguagesSlow");
      const embedded = page.locator("#captionlens-embedded");
      await embedded.getByRole("button", {name:"打开侧栏",exact:true}).click();
      panel = await panelInWindow((await tabInfo(page)).windowId);
      await until(() => gate.seen);
      for (const host of [embedded, panel]) {
        await host.getByRole("button", {name:"字幕与译文设置",exact:true}).click();
        assert.equal(await host.getByTestId("caption-list").getAttribute("aria-busy"),"false");
        assert.equal(await host.getByLabel("字幕轨道",{exact:true}).inputValue(),"bilibili-BVlanguagesSlow");
        assert.equal(await host.getByLabel("译文轨道",{exact:true}).inputValue(),"bilibili-BVlanguagesSlow-en");
        assert.match(await host.getByRole("button", {name:"双语",exact:true}).getAttribute("title"),/正在读取英文/);
        await host.getByRole("button", {name:"下一句",exact:true}).click();
        await until(async () => await host.locator(".cue.active").getAttribute("data-index") !== "0");
      }
      gate.release();
      for (const host of [embedded, panel]) {
        const bilingual = host.getByRole("button", {name:"双语",exact:true});
        await until(async () => !(await bilingual.isDisabled()));
        assert.equal(await bilingual.getAttribute("aria-pressed"),"false");
        await bilingual.click();
        assert.equal(await host.locator(".translation").first().innerText(),"BVlanguagesSlow-en caption 0");
      }
      for (const host of [embedded, panel]) {
        gate = holdSubtitle("BVlanguagesSlow-en");
        subtitleRevision++;
        await host.getByRole("button", {name:"重新读取字幕",exact:true}).click();
        await until(() => gate.seen);
        await until(async () => await host.locator(".cue-text").first().innerText() === "BVlanguagesSlow revision " + subtitleRevision + " caption 0");
        assert.equal(await host.getByTestId("caption-list").getAttribute("aria-busy"),"false");
        assert.equal(await host.locator(".translation").count(),0);
        gate.release();
        await until(async () => !(await host.getByRole("button", {name:"双语",exact:true}).isDisabled()));
      }
    } finally { gate.release(); subtitleGate = undefined; await panel?.close(); await page?.close(); }
  });
  await test("慢英文不覆盖手动主轨、副轨、清除选择或导入字幕", async () => {
    const page = await videoPage("BVlanguagesChoices");
    const host = page.locator("#captionlens-embedded");
    await host.getByRole("button", {name:"字幕与译文设置",exact:true}).click();
    let gate;
    try {
      for (const choice of ["primary","secondary","clear","import-secondary","import-primary"]) {
        gate = holdSubtitle("BVlanguagesChoices-en");
        await host.getByRole("button", {name:"重新读取字幕",exact:true}).click();
        await until(() => gate.seen);
        await until(async () => await host.getByTestId("caption-list").getAttribute("aria-busy") === "false");
        if (choice === "primary") await host.getByLabel("字幕轨道",{exact:true}).selectOption("bilibili-BVlanguagesChoices-ja");
        if (choice === "secondary") await host.getByLabel("译文轨道",{exact:true}).selectOption("bilibili-BVlanguagesChoices-ja");
        if (choice === "clear") {
          await host.getByLabel("译文轨道",{exact:true}).selectOption("");
          gate.fail = true; // An obsolete failure must not create an alert either.
        }
        if (choice.startsWith("import-")) {
          await host.getByLabel(choice === "import-primary" ? "导入字幕文件" : "导入译文文件",{exact:true}).setInputFiles({
            name:"manual.vtt",mimeType:"text/vtt",buffer:Buffer.from("WEBVTT\n\n00:00.000 --> 01:24.000\nManual caption\n"),
          });
        }
        await until(async () => await host.getByTestId("caption-list").getAttribute("aria-busy") === "false");
        const response = page.waitForResponse(response => response.url().endsWith("/BVlanguagesChoices-en.json"));
        gate.release();
        await (await response).finished();
        if (choice === "primary") {
          const bilingual = host.getByRole("button",{name:"双语",exact:true});
          await until(async () => !(await bilingual.isDisabled()));
          assert.equal(await host.getByLabel("字幕轨道",{exact:true}).inputValue(),"bilibili-BVlanguagesChoices-ja");
          assert.equal(await bilingual.getAttribute("aria-pressed"),"false");
          await bilingual.click();
          assert.equal(await host.locator(".translation").first().innerText(),"BVlanguagesChoices-en caption 0");
        } else {
          await page.waitForTimeout(250);
          const expected = choice === "secondary" ? "bilibili-BVlanguagesChoices-ja" : choice === "import-secondary" ? "imported" : "";
          assert.equal(await host.getByLabel("译文轨道",{exact:true}).inputValue(),expected);
          assert.equal(await host.getByRole("alert").count(),0);
          if (choice === "secondary") assert.equal(await host.locator(".translation").first().innerText(),"BVlanguagesChoices-ja caption 0");
          if (choice === "import-secondary") assert.equal(await host.locator(".translation").first().innerText(),"Manual caption");
          if (choice === "clear" || choice === "import-primary") assert.equal(await host.locator(".translation").count(),0);
        }
      }
    } finally { gate?.release(); subtitleGate = undefined; await page.close(); }
  });
  await test("切换视频后旧英文响应不会覆盖新视频的译文", async () => {
    const gate = holdSubtitle("BVlanguagesOld-en");
    let page, panel;
    try {
      page = await videoPage("BVlanguagesOld");
      await page.getByRole("button",{name:"打开侧栏",exact:true}).click();
      panel = await panelInWindow((await tabInfo(page)).windowId);
      await until(() => gate.seen);
      // Reuse the document so its old fetches really complete after navigation.
      await page.evaluate(() => {
        history.pushState({},"","/video/BVlanguagesNew/");
        window.__INITIAL_STATE__={videoData:{bvid:"BVlanguagesNew",pages:[{page:1,cid:10}]}};
      });
      await panel.getByRole("button",{name:"重新读取字幕",exact:true}).click();
      const embedded = page.locator("#captionlens-embedded");
      for (const host of [embedded, panel]) {
        await until(async () => await host.locator(".cue-text").first().innerText() === "BVlanguagesNew caption 0");
        await host.getByRole("button",{name:"字幕与译文设置",exact:true}).click();
        await until(async () => !(await host.getByRole("button",{name:"双语",exact:true}).isDisabled()));
      }
      gate.release();
      await page.waitForTimeout(500);
      for (const host of [embedded, panel]) {
        assert.equal(await host.getByLabel("译文轨道",{exact:true}).inputValue(),"bilibili-BVlanguagesNew-en");
        assert.equal(await host.getByRole("alert").count(),0);
        await host.getByRole("button",{name:"双语",exact:true}).click();
        assert.equal(await host.locator(".translation").first().innerText(),"BVlanguagesNew-en caption 0");
      }
    } finally { gate.release(); subtitleGate = undefined; await panel?.close(); await page?.close(); }
  });
  await test("手动副轨仍加载时，旧默认英文失败不得留下错误", async () => {
    const english = holdSubtitle("BVlanguagesRace-en");
    const japanese = holdSubtitle("BVlanguagesRace-ja");
    let page;
    try {
      page = await videoPage("BVlanguagesRace");
      const host = page.locator("#captionlens-embedded");
      await until(() => english.seen);
      await host.getByRole("button", {name:"字幕与译文设置",exact:true}).click();
      await host.getByLabel("译文轨道",{exact:true}).selectOption("bilibili-BVlanguagesRace-ja");
      await until(() => japanese.seen);
      assert.equal(await host.getByTestId("caption-list").getAttribute("aria-busy"),"true");
      const response = page.waitForResponse(response => response.url().endsWith("/BVlanguagesRace-en.json"));
      english.fail = true;
      english.release();
      await (await response).finished();
      await page.waitForTimeout(250);
      assert.equal(await host.getByRole("alert").count(),0,"The obsolete default must not report errors during an explicit choice");
      japanese.release();
      await until(async () => await host.locator(".translation").count() === 40);
      assert.equal(await host.getByLabel("译文轨道",{exact:true}).inputValue(),"bilibili-BVlanguagesRace-ja");
      assert.equal(await host.locator(".translation").first().innerText(),"BVlanguagesRace-ja caption 0");
      assert.equal(await host.getByRole("alert").count(),0);
    } finally { english.release(); japanese.release(); await page?.close(); }
  });
  await test("Bilibili 初始化完成前不插入字幕栏，属性变化后自动展开且保留页头", async () => {
    const page = await context.newPage();
    await page.goto("https://www.bilibili.com/video/BVhydrate/");
    const original = await page.locator("#app").innerHTML();
    const tab = await tabInfo(page);
    // Exercise the real bundle before the site's hydration finishes, including
    // manual activation. No arbitrary delay or synthetic readiness event.
    await worker.evaluate(tabId => chrome.scripting.executeScript({target:{tabId},files:["embedded.js"]}), tab.id);
    assert.equal(await page.locator("#captionlens-embedded").count(),0);
    assert.equal(await page.locator("#app").innerHTML(),original);
    await page.locator("#app").evaluate(app => app.removeAttribute("data-server-rendered"));
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 40);
    assert.equal(await page.locator("#biliMainHeader").innerText(),"Native navigation");
    assert.equal(await page.locator("#biliMainHeader").isVisible(),true);
    await page.close();
  });
  const a = await videoPage("BVreviewA", "?spm_id_from=entry");
  const hostA = a.locator("#captionlens-embedded");
  await hostA.getByRole("button", {name:"打开侧栏",exact:true}).click();
  const tabA = await tabInfo(a);
  const panelA = await panelInWindow(tabA.windowId);
  const keyA = "notes:v2:bilibili:BVreviewA:p1#0:0";
  for (const [mode, page, host] of [["页面内", a, hostA], ["侧栏", panelA, panelA]]) {
    await test(mode + "字幕快速跟随，布局切换立即定位，手动滚动保持锁定", async () => {
      if (mode === "侧栏") {
        await page.setViewportSize({width:350,height:760});
        // Emulate a narrow panel inside a full browser window, leaving room for
        // Chrome's native sidebar so it cannot occlude this test surface.
        const {targetInfos} = await cdp.send("Target.getTargets");
        const target = targetInfos.find(target => target.url === page.url());
        const {windowId} = await cdp.send("Browser.getWindowForTarget", {targetId:target.targetId});
        await cdp.send("Browser.setWindowBounds", {windowId,bounds:{left:0,top:0,width:1280,height:960}});
      }
      await page.bringToFront();
      const list = host.getByTestId("caption-list");
      const follow = host.getByRole("button", {name:/自动跟随字幕/});
      const seek = async time => {
        await a.locator("video").evaluate((video, time) => {video.pause();video.currentTime=time;}, time);
        await until(async () => await host.locator(".cue.active").getAttribute("data-index") === String(Math.floor(time / 2)));
      };
      const centered = () => list.evaluate(list => {
        const row = list.querySelector(".cue.active");
        const target = list.scrollTop + row.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - row.offsetHeight) / 2;
        return Math.abs(list.scrollTop - Math.max(0, Math.min(target, list.scrollHeight - list.clientHeight))) < 2;
      });
      assert.equal(await host.getByPlaceholder("搜索字幕", {exact:true}).count(),0);
      assert.equal(await host.locator(".playback-options .follow").count(),1);
      assert.equal(await host.getByText("仅本地处理", {exact:true}).count(),0);
      assert.equal(await host.getByRole("button", {name:"导出",exact:true}).count(),0);
      assert(await host.locator(".extension-controls").evaluate(controls => {
        const status = controls.querySelector(".connection-status").getBoundingClientRect();
        const mode = controls.querySelector(".mode-button").getBoundingClientRect();
        return status.right <= mode.left && Math.abs(status.top + status.height / 2 - mode.top - mode.height / 2) < 1;
      }));
      assert.equal(await host.locator(".track-selects").count(),0);
      assert.equal(await host.locator(".tools").isVisible(),false);
      const tracksToggle = host.getByRole("button", {name:"字幕与译文设置",exact:true});
      await tracksToggle.click();
      assert.equal(await tracksToggle.getAttribute("aria-expanded"),"true");
      assert.equal(await host.getByRole("button", {name:"双语",exact:true}).isDisabled(),true);
      assert.match(await host.getByRole("button", {name:"双语",exact:true}).getAttribute("title"),/选择译文轨道/);
      assert(await host.locator(".track-selects").evaluate(row => {
        const button = row.querySelector("button").getBoundingClientRect();
        const track = row.querySelector("select").getBoundingClientRect();
        return button.right <= track.left && Math.abs(button.top + button.height / 2 - track.top - track.height / 2) < 1;
      }));
      const selectedTrack = await host.getByLabel("字幕轨道", {exact:true}).inputValue();
      await tracksToggle.click();
      assert.equal(await tracksToggle.getAttribute("aria-expanded"),"false");
      assert.equal(await host.locator(".tools").isVisible(),false);
      await tracksToggle.click();
      assert.equal(await host.getByLabel("字幕轨道", {exact:true}).inputValue(),selectedTrack);
      await seek(0);
      await until(centered);
      assert(await host.locator(".playback-row").evaluate(row => {
        const time = row.querySelector(".play-time").getBoundingClientRect();
        const follow = row.querySelector(".follow").getBoundingClientRect();
        return Math.abs(time.top + time.height / 2 - follow.top - follow.height / 2) < 1;
      }), "Time, speed and following should fit on one row at 350px");
      await list.evaluate(list => {
        list.followPositions = [];
        list.addEventListener("scroll", () => list.followPositions.push(list.scrollTop));
      });
      const pageTop = await page.evaluate(() => window.scrollY);
      await seek(54);
      await until(centered);
      assert(await list.evaluate(list => new Set(list.followPositions).size <= 1), "Large jumps should snap without scrolling through intermediate captions");
      await seek(40);
      await until(centered);
      await list.evaluate(list => {list.followPositions = [];});
      await seek(42);
      await until(centered);
      const adjacentPositions = await list.evaluate(list => list.followPositions);
      assert(new Set(adjacentPositions).size > 1, "Adjacent cues should retain a brief smooth transition: " + JSON.stringify(adjacentPositions));
      assert.equal(await follow.getAttribute("aria-pressed"), "true", "Programmatic scrolling must not lock following");
      assert.equal(await page.evaluate(() => window.scrollY), pageTop, "Following must not move the webpage");
      await host.getByLabel("译文轨道").selectOption(selectedTrack);
      await until(async () => await host.locator(".translation").count() === 40);
      const bilingual = host.getByRole("button", {name:"双语",exact:true});
      assert.equal(await bilingual.isDisabled(),false);
      for (const pressed of ["false","true"]) {
        const positions = await bilingual.evaluate(async button => {
          button.click();
          const positions = [];
          for (let frame=0; frame<10; frame++) {
            await new Promise(requestAnimationFrame);
            positions.push(button.closest(".caption-panel").querySelector(".caption-list").scrollTop);
          }
          return positions;
        });
        assert.equal(await bilingual.getAttribute("aria-pressed"),pressed);
        assert(Math.max(...positions)-Math.min(...positions)<1,"Bilingual toggles must reposition before paint without a slow scroll");
        assert(await centered());
      }
      await host.getByLabel("译文轨道").selectOption("");
      await until(centered);
      const followedTop = await list.evaluate(list => list.scrollTop);
      await list.hover();
      await page.mouse.wheel(0, -180);
      await until(async () => await follow.getAttribute("aria-pressed") === "false");
      assert.equal(await follow.innerText(), "已锁定");
      await until(async () => await list.evaluate(list => list.scrollTop) < followedTop - 20);
      const firstWheelTop = await list.evaluate(list => list.scrollTop);
      await page.mouse.wheel(0, -90);
      await until(async () => await list.evaluate(list => list.scrollTop) < firstWheelTop - 20);
      await page.waitForTimeout(300);
      const lockedTop = await list.evaluate(list => list.scrollTop);
      await seek(14);
      await page.waitForTimeout(1200);
      assert.equal(await list.evaluate(list => list.scrollTop), lockedTop, "Playback must not move the locked list");
      await follow.click();
      await until(centered);
      assert.equal(await follow.innerText(), "自动跟随");
      // Interrupt an animation already in flight; no delayed snap back is allowed.
      await seek(28);
      await until(centered);
      await seek(30);
      await list.hover();
      await page.mouse.wheel(0, -100);
      await until(async () => await follow.getAttribute("aria-pressed") === "false");
      await page.waitForTimeout(300);
      const interruptedTop = await list.evaluate(list => list.scrollTop);
      await page.waitForTimeout(900);
      assert.equal(await list.evaluate(list => list.scrollTop), interruptedTop);
      await a.locator("video").evaluate(video => video.play());
      await until(async () => await host.getByRole("button",{name:"暂停",exact:true}).count() === 1);
      assert.match(await host.locator(".cue.active .cue-time").innerText(), /^\d{2}:\d{2}$/);
      assert.equal(await host.locator(".equalizer").count(),0);
      await a.locator("video").evaluate(video => video.pause());
      await host.getByRole("button", {name:"搜索字幕",exact:true}).click();
      await host.getByPlaceholder("搜索字幕", {exact:true}).fill("caption 2");
      assert.equal(await follow.innerText(), "搜索中");
      await host.getByRole("button",{name:"清除搜索"}).click();
      assert.equal(await follow.getAttribute("aria-pressed"), "false", "Clearing search must preserve a manual lock");
      await follow.click();
      await until(centered);
      assert.match(await host.locator(".play-time").innerText(), /^\d{2}:\d{2} \/ 01:24$/);
      await host.getByRole("button", {name:"笔记",exact:true}).click();
      await a.locator("video").evaluate(video => {video.currentTime=14;});
      await until(async () => (await host.locator(".play-time").innerText()).startsWith("00:14 /"));
      await returnToCaptions(host);
      assert(await centered());
      await follow.click();
      await list.evaluate(list => {list.scrollTop=500;});
      const savedTop = await list.evaluate(list => list.scrollTop);
      await host.getByRole("button", {name:"笔记",exact:true}).click();
      assert.equal(await returnToCaptions(host),savedTop,"Locked position must survive switching to notes and back");
      await follow.click();
      await seek(0);
      await until(centered);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    });
    await test(mode + "重新读取保持标题、连接状态和列表布局", async () => {
      const shell = host.locator(".extension-shell");
      const before = await shell.evaluate(root => {
        const snapshot = () => ({
          title: root.querySelector("h2").textContent,
          status: root.querySelector(".connection-status").textContent,
          tabs: root.querySelector(".panel-tabs").textContent,
          listTop: root.querySelector(".caption-list").getBoundingClientRect().top,
          listHeight: root.querySelector(".caption-list").clientHeight,
          trackCount: root.querySelectorAll(".track-selects select").length,
          cueCount: root.querySelectorAll(".cue").length,
        });
        root.refreshSnapshots = [];
        root.refreshObserver = new MutationObserver(() => root.refreshSnapshots.push(snapshot()));
        root.refreshObserver.observe(root, {childList:true,subtree:true,characterData:true,attributes:true});
        return snapshot();
      });
      let release, started;
      const waiting = new Promise(resolve => {started=resolve;});
      subtitleGate = {wait:new Promise(resolve => {release=resolve;}),started};
      const originalTitle = await a.title();
      try {
        await a.evaluate(() => {document.title="临时页面标题不应覆盖字幕栏标题";});
        await host.getByRole("button", {name:"重新读取字幕",exact:true}).click();
        await Promise.race([waiting, new Promise((_,reject) => setTimeout(() => reject(new Error("Refresh did not read subtitles")),10000))]);
        assert.equal(await host.getByTestId("caption-list").getAttribute("aria-busy"),"true");
        assert.equal(await host.locator(".cue").count(),40);
        release();
        await until(async () => !(await host.getByRole("button", {name:"重新读取字幕",exact:true}).isDisabled()));
        const snapshots = await shell.evaluate(root => root.refreshSnapshots);
        assert(snapshots.length > 0);
        for (const snapshot of snapshots) assert.deepEqual(snapshot,before);
        assert.equal(await host.locator(".list-meta").count(),0);
      } finally {
        release();
        subtitleGate = undefined;
        await shell.evaluate(root => root.refreshObserver.disconnect());
        await a.evaluate(title => {document.title=title;},originalTitle);
      }
    });
  }
  await test("双面板交错收藏和编辑不丢笔记，并实时同步", async () => {
    await clickCueAction(hostA,"收藏第 1 句");
    await panelA.getByRole("button", {name:"取消收藏第 1 句",exact:true}).waitFor();
    await clickCueAction(panelA,"收藏第 2 句");
    await hostA.getByRole("button", {name:"取消收藏第 2 句",exact:true}).waitFor();
    await hostA.getByRole("button", {name:"笔记",exact:true}).click();
    await Promise.all([
      hostA.getByRole("textbox", {name:"笔记 1",exact:true}).fill("keep this edit"),
      clickCueAction(panelA,"收藏第 3 句"),
    ]);
    await until(async () => {
      const record = await worker.evaluate(key => chrome.storage.local.get(key).then(saved => saved[key]), keyA);
      return record.items.length === 3 && record.items[0].note === "keep this edit";
    });
    await panelA.getByRole("button", {name:"笔记",exact:true}).click();
    await until(async () => await panelA.getByRole("textbox", {name:"笔记 1",exact:true}).inputValue() === "keep this edit");
    assert.equal(await hostA.getByRole("textbox", {name:/笔记 \d/}).count(), 3);
    await hostA.getByRole("button", {name:"字幕",exact:true}).click();
    await panelA.getByRole("button", {name:"字幕",exact:true}).click();
  });
  await test("换入口不丢笔记，旧键自动迁移且不同分 P 隔离", async () => {
    await a.goto("https://www.bilibili.com/video/BVreviewA/");
    await until(async () => await hostA.getByRole("button", {name:"取消收藏第 3 句",exact:true}).count() === 1);
    const legacy = "bookmarks:https://www.bilibili.com/video/BVlegacy/?spm_id_from=old#0:0";
    await worker.evaluate(key => chrome.storage.local.set({[key]:[{start:0,text:"BVlegacy caption 0",note:"legacy note"}]}), legacy);
    const page = await videoPage("BVlegacy");
    await page.getByRole("button", {name:"笔记",exact:true}).click();
    assert.equal(await page.getByRole("textbox", {name:"笔记 1",exact:true}).inputValue(), "legacy note");
    await page.goto("https://www.bilibili.com/video/BVlegacy/?p=2");
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 40);
    await page.getByRole("button", {name:"笔记",exact:true}).click();
    assert.equal(await page.locator(".note").count(), 0);
    assert((await worker.evaluate(key => chrome.storage.local.get(key), legacy))[legacy]);
    await page.close();
  });
  // Reconnect the original sidebar after a deliberate full navigation.
  await hostA.getByRole("button", {name:"打开侧栏",exact:true}).click();
  await until(async () => await panelA.locator(".cue").count() === 40);
  await test("关闭非所有者面板不取消循环，SPA 后不残留旧循环", async () => {
    await clickCueAction(panelA,"循环第 7 句");
    await panelA.getByRole("button", {name:/单句循环中/}).waitFor();
    await hostA.getByRole("button", {name:"关闭页面字幕栏"}).click();
    await a.locator("video").evaluate(video => {video.currentTime=14;video.dispatchEvent(new Event("timeupdate"));});
    await until(async () => await a.locator("video").evaluate(video => Math.abs(video.currentTime-12)<0.2));
    await a.evaluate(() => {
      history.pushState({}, "", "/video/BVnext/");
      window.__INITIAL_STATE__={videoData:{bvid:"BVnext",pages:[{page:1,cid:10}]}};
      const video=document.querySelector("video");video.currentTime=50;video.dispatchEvent(new Event("timeupdate"));
    });
    await until(async () => await a.getByRole("button", {name:"BVnext caption 0",exact:true}).count() === 1);
    assert.equal(await a.locator("video").evaluate(video => video.currentTime), 50);
  });
  await test("字幕操作仅悬浮或键盘聚焦时出现，半透明且不占用字幕宽高", async () => {
    await hostA.getByLabel("导入译文文件").setInputFiles({name:"long.vtt",mimeType:"text/vtt",buffer:Buffer.from("WEBVTT\n\n00:00.000 --> 01:24.000\n甲乙丙丁戊己庚辛壬癸子丑寅卯辰甲乙丙丁戊己庚辛壬癸子丑寅卯辰\n")});
    await until(async () => await hostA.locator(".translation").count() === 40);
    await hostA.getByRole("button", {name:"阅读设置",exact:true}).hover();
    const row = hostA.locator(".cue.active");
    const actions = row.locator(".cue-actions");
    await until(async () => await actions.evaluate(el => getComputedStyle(el).opacity) === "0");
    const measure = () => row.evaluate(row => ({height:row.getBoundingClientRect().height,
      bodyWidth:row.querySelector(".cue-body").getBoundingClientRect().width,
      textWidth:row.querySelector(".cue-text").getBoundingClientRect().width}));
    const before = await measure();
    assert(Math.abs(before.bodyWidth-before.textWidth)<1);
    assert.equal(await actions.evaluate(el => getComputedStyle(el).position),"absolute");
    assert.equal(await actions.evaluate(el => getComputedStyle(el).pointerEvents),"none");
    await row.hover();
    await until(async () => await actions.evaluate(el => getComputedStyle(el).opacity) === "1");
    assert.deepEqual(await measure(),before,"Hover must not reflow the captions");
    assert.match(await actions.evaluate(el => getComputedStyle(el).backgroundColor),/0\.78/);
    await hostA.getByRole("button", {name:"阅读设置",exact:true}).hover();
    await actions.locator("button").first().focus();
    await until(async () => await actions.evaluate(el => getComputedStyle(el).opacity) === "1");
    assert.deepEqual(await measure(),before,"Keyboard focus must not reflow the captions");
    await mkdir(output,{recursive:true});
    await a.screenshot({path:resolve(output,"review-bilingual.png"),fullPage:true});
  });
  await test("两个真实 Chrome 窗口的侧栏绑定和播放控制隔离", async () => {
    const w1 = await videoPage("BVwindowA");
    await w1.getByRole("button", {name:"打开侧栏",exact:true}).click();
    const info1 = await tabInfo(w1);
    const p1 = await panelInWindow(info1.windowId);
    const url2 = "https://www.bilibili.com/video/BVwindowB/";
    const marker = "about:blank#captionlens-window-two";
    const win2 = await worker.evaluate(url => chrome.windows.create({url}), marker);
    await until(() => context.pages().some(page => page.url() === marker));
    const w2 = context.pages().find(page => page.url() === marker);
    // Let Playwright attach and enable request routing before loading fixtures.
    await w2.goto(url2);
    await until(async () => await w2.locator("#captionlens-embedded .cue").count() === 40);
    await w2.getByRole("button", {name:"打开侧栏",exact:true}).click();
    const p2 = await panelInWindow(win2.id);
    assert.equal(await p1.getByRole("button", {name:"BVwindowA caption 0",exact:true}).count(),1);
    assert.equal(await p2.getByRole("button", {name:"BVwindowB caption 0",exact:true}).count(),1);
    await p1.getByLabel("播放速度").selectOption("1.5");
    await until(async () => await w1.locator("video").evaluate(video => video.playbackRate) === 1.5);
    assert.equal(await w2.locator("video").evaluate(video => video.playbackRate),1);
    await worker.evaluate(id => chrome.windows.remove(id),win2.id);
    await p1.close(); await w1.close();
  });
  await test("慢元数据和首次 API 网络失败都可自动恢复", async () => {
    const slow = await videoPage("BVslow");
    assert.equal(await slow.locator("#captionlens-embedded .cue").count(),40);
    await slow.close();
    const temporary = await videoPage("BVtemporary");
    assert(temporaryFailures >= 2);
    await temporary.close();
  });
  await test("645 条字幕切换笔记后立即定位，手动锁定位置保持不变", async () => {
    const page = await videoPage("BVlong", "", 645);
    const host = page.locator("#captionlens-embedded");
    const list = host.getByTestId("caption-list");
    await page.locator("video").evaluate(video => {video.pause();video.currentTime=60;});
    await until(async () => await host.locator(".cue.active").getAttribute("data-index") === "500");
    await until(async () => await list.evaluate(list => list.scrollTop) > 10000);
    await host.getByRole("button", {name:"笔记",exact:true}).click();
    assert(await returnToCaptions(host) > 10000);
    await host.getByRole("button", {name:/自动跟随字幕/}).click();
    await list.evaluate(list => {list.scrollTop=7500;});
    await host.getByRole("button", {name:"笔记",exact:true}).click();
    assert.equal(await returnToCaptions(host),7500);
    await page.screenshot({path:resolve(output,"reading-layout.png"),fullPage:true});
    await page.close();
  });
  await test("非自动路由和普通 HTTP 页可手动使用字幕栏", async () => {
    for (const url of ["https://www.youtube.com/embed/fixture", "http://captionlens.test/video"]) {
      const page = await context.newPage(); await page.goto(url);
      const {targetInfos}=await cdp.send("Target.getTargets",{filter:[{type:"tab",exclude:false}]});
      const target=targetInfos.find(target=>target.url===url);
      await cdp.send("Extensions.triggerAction",{id,targetId:target.targetId});
      await until(async () => await page.locator("#captionlens-embedded").count() === 1);
      // The YouTube embed fixture has a native track but no site player response.
      if (url.startsWith("http:")) {
        await until(async () => await page.getByRole("button",{name:"Native dialogue",exact:true}).count() === 1);
        await clickCueAction(page,"收藏第 1 句");
        await page.getByRole("button",{name:"取消收藏第 1 句",exact:true}).waitFor();
      }
      await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,1200)));
      assert.equal(await page.locator("#captionlens-embedded").count(),1);
      await page.close();
    }
  });
  await test("两种模式字号双向同步，中英文字形和字体渲染参数一致", async () => {
    const fontPage = await videoPage("BVfont");
    const fontHost = fontPage.locator("#captionlens-embedded");
    await fontHost.getByRole("button", {name:"打开侧栏",exact:true}).click();
    const fontPanel = await panelInWindow((await tabInfo(fontPage)).windowId);
    await fontPanel.setViewportSize({width:350,height:760});
    const text = {name:"font-check.vtt",mimeType:"text/vtt",buffer:Buffer.from("WEBVTT\n\n00:00.000 --> 01:24.000\n中文 Aa\n")};
    for (const host of [fontHost,fontPanel]) {
      await host.getByLabel("导入译文文件").setInputFiles(text);
      await until(async () => await host.locator(".translation").count() === 40);
      await host.getByRole("button", {name:"阅读设置",exact:true}).click();
    }
    const measure = (host, selector) => host.locator('.cue[data-index="5"] ' + selector).evaluate(el => {
      const css = getComputedStyle(el);
      const range = document.createRange();
      range.setStart(el.firstChild,0); range.setEnd(el.firstChild,3);
      const glyph = range.getBoundingClientRect();
      return {size:css.fontSize,family:css.fontFamily,weight:css.fontWeight,line:css.lineHeight,
        synthesis:css.fontSynthesis,smoothing:css.webkitFontSmoothing,rendering:css.textRendering,
        spacing:css.letterSpacing,width:glyph.width,height:glyph.height};
    });
    for (const [host,size] of [[fontHost,22],[fontPanel,16],[fontPanel,18]]) {
      await host.getByRole("slider", {name:"字幕字号"}).fill(String(size));
      await until(async () => (await measure(fontHost,".cue-text")).size === size + "px" && (await measure(fontPanel,".cue-text")).size === size + "px");
      for (const selector of [".cue-text",".translation"]) {
        assert.deepEqual(await measure(fontHost,selector),await measure(fontPanel,selector));
      }
      for (const panel of [fontHost,fontPanel]) assert.equal(await panel.getByRole("slider", {name:"字幕字号"}).inputValue(),String(size));
    }
    for (const host of [fontHost,fontPanel]) {
      await host.getByRole("button", {name:"字幕与译文设置",exact:true}).click();
      await host.getByLabel("译文轨道").selectOption("");
      await host.getByRole("button", {name:"收起设置",exact:true}).click();
    }
    await fontPanel.close();
    await fontPage.close();
  });
  }
  if (!themeOnly) {
    const first = await videoPage("BVswitchA");
    const second = await videoPage("BVswitchB");
    const firstTab = await tabInfo(first), secondTab = await tabInfo(second);
    const activate = tabId => worker.evaluate(id => chrome.tabs.update(id,{active:true}),tabId);
    const shows = (panel, bvid) => until(async () =>
      await panel.getByRole("button",{name:bvid + " caption 0",exact:true}).count() === 1 &&
      await panel.locator(".cue").count() === 40);
    let panel;
    try {
      await test("侧栏打开时读取当前标签页，不沿用上次绑定的视频", async () => {
        await worker.evaluate(({windowId,tabId}) => chrome.storage.session.set({["captionWindow:"+windowId]:{tabId}}),
          {windowId:firstTab.windowId,tabId:secondTab.id});
        await activate(firstTab.id);
        panel = await panelInWindow(firstTab.windowId,true);
        await shows(panel,"BVswitchA");
      });
      await test("切换浏览器标签页自动更新字幕、时间和播放控制目标", async () => {
        await first.locator("video").evaluate(video => {video.pause();video.currentTime=12;});
        await second.locator("video").evaluate(video => {video.pause();video.currentTime=34;});
        await activate(secondTab.id);
        await shows(panel,"BVswitchB");
        await until(async () => (await panel.locator(".play-time").innerText()).startsWith("00:34 /"));
        assert.equal(await panel.locator("h2").innerText(),"BVswitchB");
        await panel.getByLabel("播放速度").selectOption("1.5");
        await until(async () => await second.locator("video").evaluate(video => video.playbackRate) === 1.5);
        assert.equal(await first.locator("video").evaluate(video => video.playbackRate),1);
        await activate(firstTab.id);
        await shows(panel,"BVswitchA");
        await until(async () => (await panel.locator(".play-time").innerText()).startsWith("00:12 /"));
      });
      await test("点击下一集后，两种字幕栏都等待新视频元数据并自动恢复", async () => {
        const embedded = first.locator("#captionlens-embedded");
        try {
          await first.evaluate(() => {
            history.pushState({}, "", "/video/BVswitchNext/");
            document.title = "BVswitchNext";
            document.querySelector("video").currentTime = 26;
            // Bilibili updates the route before the new player metadata.
            setTimeout(() => {
              window.__INITIAL_STATE__ = {videoData:{bvid:"BVswitchNext",cid:30}};
            }, 1200);
          });
          await until(async () => await panel.locator(".cue").count() === 0);
          await shows(embedded,"BVswitchNext");
          await shows(panel,"BVswitchNext");
          for (const host of [embedded, panel]) {
            assert.equal(await host.getByRole("alert").count(),0);
            assert.equal(await host.getByRole("button",{name:"BVswitchA caption 0",exact:true}).count(),0);
            await until(async () => (await host.locator(".play-time").innerText()).startsWith("00:26 /"));
          }
          await panel.getByLabel("播放速度").selectOption("1.5");
          await until(async () => await first.locator("video").evaluate(video => video.playbackRate) === 1.5);
        } finally {
          await first.evaluate(() => {
            history.pushState({}, "", "/video/BVswitchA/");
            document.title = "BVswitchA";
            window.__INITIAL_STATE__ = {videoData:{bvid:"BVswitchA",cid:10}};
          });
        }
        await shows(panel,"BVswitchA");
      });
      await test("等待切集元数据时切换标签页，旧重试不会覆盖新目标", async () => {
        try {
          await first.evaluate(() => history.pushState({}, "", "/video/BVswitchPending/"));
          await until(async () => await panel.locator(".cue").count() === 0);
          // Wait past the initial retry to exercise a suspended capture.
          await panel.waitForTimeout(700);
          assert.equal(await panel.getByRole("alert").count(),0);
          assert(await panel.getByRole("button",{name:"重新读取字幕",exact:true}).isDisabled());
          await activate(secondTab.id);
          await shows(panel,"BVswitchB");
          await first.evaluate(() => {
            window.__INITIAL_STATE__ = {videoData:{bvid:"BVswitchPending",cid:40}};
          });
          await shows(first.locator("#captionlens-embedded"),"BVswitchPending");
          await panel.waitForTimeout(1700);
          assert.equal(await panel.getByRole("button",{name:"BVswitchB caption 0",exact:true}).count(),1);
          assert.equal(await panel.getByRole("alert").count(),0);
        } finally {
          await first.evaluate(() => {
            history.pushState({}, "", "/video/BVswitchA/");
            window.__INITIAL_STATE__ = {videoData:{bvid:"BVswitchA",cid:10}};
          });
          await activate(firstTab.id);
        }
        await shows(panel,"BVswitchA");
      });
      await test("快速切换时，旧标签页迟到的字幕不会覆盖当前视频", async () => {
        let release, started;
        const waiting = new Promise(resolve => {started=resolve;});
        subtitleGate = {bvid:"BVswitchB",wait:new Promise(resolve => {release=resolve;}),started};
        try {
          await activate(secondTab.id);
          await Promise.race([waiting,new Promise((_,reject) => setTimeout(() => reject(new Error("Sidebar did not request the selected tab")),10000))]);
          assert.equal(await panel.locator(".cue").count(),0,"Old transcript must clear while the next video loads");
          await activate(firstTab.id);
          await shows(panel,"BVswitchA");
          const response = second.waitForResponse(response => response.url().endsWith("/BVswitchB.json"));
          release();
          await (await response).finished();
          await panel.waitForTimeout(500);
          assert.equal(await panel.getByRole("button",{name:"BVswitchA caption 0",exact:true}).count(),1);
          assert.equal(await panel.locator("h2").innerText(),"BVswitchA");
        } finally {release();subtitleGate=undefined;}
      });
      await test("无视频或无权限标签页清空旧内容，加载完成和关闭标签后自动恢复", async () => {
        const empty = await context.newPage();
        await empty.goto("https://www.bilibili.com/empty");
        const emptyTab = await tabInfo(empty);
        await activate(emptyTab.id);
        await until(async () => await panel.getByRole("alert").count() === 1);
        assert.equal(await panel.locator(".cue").count(),0);
        assert.equal(await panel.locator(".play-time").innerText(),"00:00 / 00:00");
        assert(await panel.getByRole("button",{name:"播放",exact:true}).isDisabled());
        await empty.goto("https://www.bilibili.com/video/BVswitchLoaded/");
        await shows(panel,"BVswitchLoaded");
        await activate(firstTab.id);
        await shows(panel,"BVswitchA");
        const restricted = await worker.evaluate(tab => chrome.tabs.create({windowId:tab.windowId,index:tab.index+1,url:"chrome://version",active:true}),firstTab);
        await until(async () => await panel.locator(".cue").count() === 0 && await panel.getByRole("alert").count() === 1);
        assert.equal(await panel.locator(".play-time").innerText(),"00:00 / 00:00");
        assert(await panel.getByRole("button",{name:"播放",exact:true}).isDisabled());
        await worker.evaluate(id => chrome.tabs.remove(id),restricted.id);
        // Chrome can select an adjacent tab instead of the previously active
        // one. The sidebar must follow whichever video Chrome actually chose.
        const [selected] = await worker.evaluate(windowId => chrome.tabs.query({windowId,active:true}),firstTab.windowId);
        assert(["BVswitchA","BVswitchB","BVswitchLoaded"].includes(selected.title));
        await shows(panel,selected.title);
        await activate(firstTab.id);
        await shows(panel,"BVswitchA");
        await empty.close();
      });
      await test("另一窗口的标签切换不会改变本窗口侧栏", async () => {
        const other = await worker.evaluate(() => chrome.windows.create({url:"about:blank"}));
        try {
          const tab = await worker.evaluate(windowId => chrome.tabs.create({windowId,url:"chrome://version",active:true}),other.id);
          await panel.waitForTimeout(500);
          assert.equal(await panel.getByRole("button",{name:"BVswitchA caption 0",exact:true}).count(),1);
          await worker.evaluate(id => chrome.tabs.remove(id),tab.id);
          await panel.waitForTimeout(300);
          assert.equal(await panel.getByRole("button",{name:"BVswitchA caption 0",exact:true}).count(),1);
        } finally {await worker.evaluate(id => chrome.windows.remove(id),other.id);}
      });
    } finally {
      await panel?.close();
      await second.close();
      await first.close();
    }
  }
  if (!tabsOnly) {
    await worker.evaluate(() => chrome.storage.local.set({readingTheme:"light"}));
    const page = await videoPage("BVlong", "", 645);
    const embedded = page.locator("#captionlens-embedded .extension-shell");
    await embedded.getByRole("button", {name:"打开侧栏",exact:true}).click();
    const panel = await panelInWindow((await tabInfo(page)).windowId, false, 645);
    const sidebar = panel.locator(".extension-shell");
    const hosts = [embedded, sidebar];
    const sameTheme = theme => until(async () =>
      (await Promise.all(hosts.map(host => host.getAttribute("data-theme")))).every(value => value === theme));
    try {
      await test("长字幕主题切换不启动批量动画，两种模式同步且保持阅读位置", async () => {
        for (const host of hosts) {
          await host.getByRole("button", {name:/自动跟随字幕/}).click();
          await host.evaluate(root => {
            const list = root.querySelector(".caption-list");
            list.scrollTop = 7500;
            root.themeSnapshot = {scroll:list.scrollTop,first:list.firstElementChild,last:list.lastElementChild};
          });
        }
        const timings = [];
        for (const [mode, owner, host] of [["sidebar",panel,sidebar],["embedded",page,embedded]]) {
          await owner.bringToFront();
          for (const theme of ["dark","light"]) {
            const result = await host.evaluate(async root => {
              await new Promise(requestAnimationFrame);
              const start = performance.now();
              root.querySelector(".theme-toggle").click();
              await new Promise(requestAnimationFrame);
              return {theme:root.dataset.theme,elapsed:performance.now()-start,
                transitions:root.getAnimations({subtree:true}).filter(animation => animation instanceof CSSTransition).length,
                text:getComputedStyle(root.querySelectorAll(".cue-text")[1]).color};
            });
            assert.equal(result.theme,theme);
            assert.equal(result.transitions,0,"Theme changes must not animate thousands of subtitle buttons");
            assert.equal(result.text,theme === "dark" ? "rgb(232, 231, 238)" : "rgb(32, 36, 44)");
            timings.push({mode,...result});
            await sameTheme(theme);
            for (const current of hosts) {
              const state = await current.evaluate(root => {
                const list = root.querySelector(".caption-list"), before = root.themeSnapshot;
                return {sameNodes:before.first === list.firstElementChild && before.last === list.lastElementChild,
                  sameScroll:before.scroll === list.scrollTop,count:root.querySelectorAll(".cue").length};
              });
              assert.deepEqual(state,{sameNodes:true,sameScroll:true,count:645});
            }
            assert.equal(await panel.evaluate(() => document.documentElement.dataset.captionlensTheme),theme);
            assert.equal(await page.evaluate(() => document.documentElement.hasAttribute("data-captionlens-theme")),false,
              "Embedded themes must not modify the video site");
          }
        }
        console.log("THEME TIMINGS " + JSON.stringify(timings));
      });
      await test("快速切换后恢复悬停动画，主题偏好保存并在重开时恢复", async () => {
        await panel.bringToFront();
        await sidebar.evaluate(async root => {
          for (let i=0;i<3;i++) {
            root.querySelector(".theme-toggle").click();
            await new Promise(requestAnimationFrame);
          }
        });
        await sameTheme("dark");
        await until(async () => await worker.evaluate(() => chrome.storage.local.get("readingTheme").then(saved => saved.readingTheme)) === "dark");
        await until(async () => !(await sidebar.evaluate(root => root.hasAttribute("data-theme-changing"))));
        assert.equal(await sidebar.locator(".cue-actions").first().evaluate(element => getComputedStyle(element).transitionDuration),"0.1s");
        assert.equal(await sidebar.getByRole("button",{name:"暗色模式",exact:true}).getAttribute("aria-pressed"),"true");
        await panel.reload();
        await until(async () => await panel.locator(".cue").count() === 645);
        await sameTheme("dark");
        await sidebar.getByRole("button",{name:"暗色模式",exact:true}).focus();
        await panel.keyboard.press("Space");
        await sameTheme("light");
      });
    } finally {
      await panel.close();
      await page.close();
    }
  }
  await test("回归浏览器无未捕获异常", async () => assert.deepEqual(errors,[]));
  await writeFile(resolve(output,"review-regressions.json"),JSON.stringify({passed:results.length,results,errors},null,2));
  console.log("All " + results.length + " review regressions passed.");
} finally {
  if(context) await context.close();
  await rm(profile,{recursive:true,force:true});
}
