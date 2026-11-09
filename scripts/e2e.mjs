import { chromium } from "playwright";
import { createServer } from "node:http";
import {
  readFile,
  stat,
  mkdtemp,
  mkdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, extname } from "node:path";
import assert from "node:assert/strict";
import { build } from "esbuild";
const root = resolve(import.meta.dirname, "..");
const output = resolve(root, "test-results");
await mkdir(output, { recursive: true });
const dist = resolve(root, "dist");
const types = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".vtt": "text/vtt",
  ".png": "image/png",
  ".mp4": "video/mp4",
};
const server = createServer(async (req, res) => {
  try {
    const path = resolve(
      dist,
      "." +
        decodeURIComponent(
          new URL(req.url, "http://localhost").pathname === "/"
            ? "/index.html"
            : new URL(req.url, "http://localhost").pathname,
        ),
    );
    if (!path.startsWith(dist + "/")) {
      res.writeHead(403).end();
      return;
    }
    const info = await stat(path);
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
    const start = range ? +range[1] : 0,
      end =
        range && range[2] ? Math.min(+range[2], info.size - 1) : info.size - 1;
    res.writeHead(range ? 206 : 200, {
      "Content-Type": types[extname(path)] ?? "application/octet-stream",
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      ...(range
        ? { "Content-Range": "bytes " + start + "-" + end + "/" + info.size }
        : {}),
    });
    createReadStream(path, { start, end }).pipe(res);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = "http://127.0.0.1:" + server.address().port;
const profile = await mkdtemp(resolve(tmpdir(), "captionlens-test-"));
let context;
const injected = await build({
  entryPoints: [resolve(root, "src/extension/page.ts")],
  bundle: true,
  format: "esm",
  write: false,
});
const { inspectPage, readTrack } = await import(
  "data:text/javascript;base64," +
    Buffer.from(injected.outputFiles[0].text).toString("base64")
);
const results = [];
async function test(name, fn) {
  await fn();
  results.push(name);
  console.log("PASS " + name);
}
async function clickCueAction(host, name) {
  const button = host.getByRole("button", {name, exact:true});
  await button.locator("xpath=ancestor::article").hover();
  await button.click();
}
async function until(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Condition timed out");
}
async function checkCaptionSelection(host, media) {
  const setTime = async time => {
    await media.evaluate((video, time) => {
      video.pause();
      video.currentTime = time;
      video.dispatchEvent(new Event("timeupdate"));
    }, time);
    const stamp = String(Math.floor(time / 60)).padStart(2, "0") + ":" + String(Math.floor(time % 60)).padStart(2, "0");
    await until(async () => (await host.locator(".play-time").innerText()).startsWith(stamp + " /"));
  };
  // The demo/native fixture has 14 cues, each ending 0.2s before the next.
  for (const [time, index] of [[0,0],[5.9,0],[6,1],[11.9,1],[84,13],[7,1],[3,0]]) {
    await setTime(time);
    assert.equal(await host.locator(".cue.active").count(), 1);
    assert.equal(await host.locator(".cue.active").getAttribute("data-index"), String(index));
    assert.equal(await host.locator('.cue[aria-current="true"]').count(), 1);
  }
  const first = host.locator('.cue[data-index="0"]');
  const playingFrom = start => until(async () => await media.evaluate((video, start) =>
    !video.paused && video.currentTime >= start && video.currentTime < start + 1, start));
  await first.locator(".cue-text").click();
  await playingFrom(0);
  // Clicking the already-selected cue while playing must rewind, not toggle.
  await media.evaluate(video => {video.currentTime = 3;});
  await first.locator(".cue-text").click();
  await playingFrom(0);
  await setTime(3);
  await first.locator(".cue-time").click();
  await playingFrom(0);
  // An ended video retains its last cue, which can also be replayed.
  await setTime(84);
  await host.locator(".cue.active .cue-text").click();
  await playingFrom(78);
  await setTime(0);
}
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1440, height: 1100 },
    args: [
      "--disable-extensions-except=" + dist,
      "--load-extension=" + dist,
      "--enable-unsafe-extension-debugging",
    ],
  });
  const errors = [];
  context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
  const page = await context.newPage();
  await test("网页预览：真实媒体与 14 条字幕", async () => {
    await page.goto(url);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".cue").length === 14 &&
        document.querySelector("video").duration === 84,
    );
    assert.equal(await page.locator(".translation").count(), 0, "Bilingual display starts disabled");
  });
  await test("预览字幕跨间隙保持选中，点击已选字幕或时间戳从句首播放", async () => {
    await checkCaptionSelection(page, page.locator("video"));
  });
  await test("搜索译文和清除过滤", async () => {
    assert.equal(await page.getByRole("textbox", { name: "搜索字幕" }).count(), 0);
    await page.getByRole("button", { name: "搜索字幕", exact: true }).click();
    await page.getByRole("textbox", { name: "搜索字幕" }).fill("完美");
    assert.equal(await page.locator(".cue").count(), 1);
    await page.getByRole("button", { name: "清除搜索" }).click();
    assert.equal(await page.locator(".cue").count(), 14);
    await page.getByRole("textbox", { name: "搜索字幕" }).fill("完美");
    await page.getByRole("button", { name: "搜索字幕", exact: true }).click();
    assert.equal(await page.getByRole("textbox", { name: "搜索字幕" }).count(), 0);
    assert.equal(await page.locator(".cue").count(), 14);
  });
  await test("点击字幕控制真实视频时间", async () => {
    await page
      .getByRole("button", {
        name: "You do not need a perfect plan to begin.",
        exact: true,
      })
      .click();
    await until(
      async () =>
        Math.abs(
          (await page.locator("video").evaluate((v) => v.currentTime)) - 36,
        ) < 0.3,
    );
    assert.equal(await page.locator("video").evaluate(v => v.paused), false);
    await page.locator("video").evaluate(v => v.pause());
  });
  await test("收藏、笔记输入与刷新持久化", async () => {
    await clickCueAction(page, "收藏第 7 句");
    await page.getByRole("button", { name: "笔记", exact: true }).click();
    await page
      .getByRole("textbox", { name: "笔记 1", exact: true })
      .fill("先开始，再完善。");
    await page.reload();
    await page.getByRole("button", { name: "笔记", exact: true }).click();
    await until(
      async () =>
        (await page
          .getByRole("textbox", { name: "笔记 1", exact: true })
          .inputValue()) === "先开始，再完善。",
    );
    await page.getByRole("button", { name: "字幕", exact: true }).click();
  });
  await test("SRT 导出包含双语与有效时间戳", async () => {
    await page.getByRole("button", { name: "字幕与译文设置", exact: true }).click();
    const bilingual = page.getByRole("button", { name: "双语", exact: true });
    assert.equal(await bilingual.getAttribute("aria-pressed"), "false");
    await bilingual.click();
    await page.getByRole("button", { name: "字幕与译文设置", exact: true }).click();
    await page.getByRole("button", { name: "阅读设置", exact: true }).click();
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出 SRT" }).click();
    const d = await pending;
    const file = resolve(output, "export.srt");
    await d.saveAs(file);
    const text = await readFile(file, "utf8");
    assert(text.includes("注意力，是一切学习的起点。"));
    assert(text.includes("00:00:00,000 --> 00:00:05,800"));
    await page.getByRole("button", { name: "收起设置", exact: true }).click();
  });
  await page.screenshot({
    path: resolve(output, "desktop.png"),
    fullPage: true,
  });
  await test("手机宽度无横向溢出", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.screenshot({
      path: resolve(output, "mobile.png"),
      fullPage: true,
    });
  });
  await test("打开本地视频会清除示例轨道，重置可恢复演示", async () => {
    await page
      .getByLabel("打开本地视频文件")
      .setInputFiles(resolve(dist, "demo.mp4"));
    await until(async () => (await page.locator(".cue").count()) === 0);
    assert.equal(await page.locator("video track").count(), 0);
    await page.getByRole("button", { name: "重新读取字幕" }).click();
    await until(async () => (await page.locator(".cue").count()) === 14);
    assert.equal(await page.locator("video track").count(), 1);
  });
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 10000 }));
  const id = new URL(worker.url()).host;
  const cdp = await context.newCDPSession(page);
  const rootCdp = await context.browser().newBrowserCDPSession();
  const { targetInfos } = await rootCdp.send("Target.getTargets", {
    filter: [{ type: "tab", exclude: false }],
  });
  const targetInfo = targetInfos.find((t) => t.url === page.url());
  assert(targetInfo, "Tab target must exist: " + JSON.stringify(targetInfos));
  await test("正式 MV3 扩展通过工具栏操作获得 activeTab 授权", async () => {
    await rootCdp.send("Extensions.triggerAction", {
      id,
      targetId: targetInfo.targetId,
    });
    await until(
      async () =>
        !!(
          await worker.evaluate(() =>
            chrome.storage.session.get(null).then(saved => Object.values(saved).find(value => value?.tabId)),
          )
        )?.tabId,
    );
  });
  const { tabId } = await worker.evaluate(() =>
    chrome.storage.session.get(null).then(saved => Object.values(saved).find(value => value?.tabId)),
  );
  const windowId = await worker.evaluate(id => chrome.tabs.get(id).then(tab => tab.windowId), tabId);
  await test("点击图标插入真实 DOM 字幕栏，重复点击不会重复插入", async () => {
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 14);
    await rootCdp.send("Extensions.triggerAction", { id, targetId: targetInfo.targetId });
    await until(async () => await page.locator("#captionlens-embedded .cue").count() === 14);
    assert.equal(await page.locator("#captionlens-embedded").count(), 1);
    await test("页面内字幕跨间隙保持选中，当前句可重复播放", async () => {
      await checkCaptionSelection(page.locator("#captionlens-embedded"), page.locator("video"));
    });
    await page.getByRole("button", { name: "关闭页面字幕栏" }).click();
    assert.equal(await page.locator("#captionlens-embedded").count(), 0);
  });
  const panel = await context.newPage();
  await test("真实扩展侧栏读取原生 TextTrack，不使用扩展权限替身", async () => {
    await panel.goto(
      "chrome-extension://" + id + "/sidepanel.html?tabId=" + tabId,
    );
    await panel.waitForFunction(
      () => document.querySelectorAll(".cue").length === 14,
      { timeout: 10000 },
    );
    assert.equal(await panel.locator(".cue").count(), 14);
    await until(async () => await page.locator("video").evaluate((v) => v.textTracks[0].mode) === "disabled");
  });
  await test("侧栏字幕跨间隙保持选中，当前句可重复播放", async () => {
    await checkCaptionSelection(panel, page.locator("video"));
  });
  await test("扩展搜索、跨标签页跳转与播放速度", async () => {
    await panel.getByRole("button", { name: "搜索字幕", exact: true }).click();
    await panel.getByRole("textbox", { name: "搜索字幕" }).fill("perfect");
    assert.equal(await panel.locator(".cue").count(), 1);
    await panel
      .getByRole("button", {
        name: "You do not need a perfect plan to begin.",
        exact: true,
      })
      .click();
    await until(
      async () =>
        Math.abs(
          (await page.locator("video").evaluate((v) => v.currentTime)) - 36,
        ) < 0.3,
    );
    assert.equal(await page.locator("video").evaluate(v => v.paused), false);
    await page.locator("video").evaluate(v => v.pause());
    await panel.getByLabel("播放速度").selectOption("1.5");
    await until(
      async () =>
        (await page.locator("video").evaluate((v) => v.playbackRate)) === 1.5,
    );
    await panel.getByRole("button", { name: "清除搜索" }).click();
  });
  await test("扩展循环播放与取消", async () => {
    await clickCueAction(panel, "循环第 7 句");
    await page.locator("video").evaluate((v) => {
      v.currentTime = 43;
    });
    await until(
      async () =>
        (await page.locator("video").evaluate((v) => v.currentTime)) < 41,
    );
    await panel.getByRole("button", { name: /单句循环中/ }).click();
    await page.locator("video").evaluate((v) => {
      v.currentTime = 49;
    });
    await until(
      async () => (await panel.locator(".play-time").innerText()) === "00:49 / 01:24",
    );
  });
  await test("错误字幕导入保留原字幕，正常导入与译文对齐", async () => {
    await panel
      .getByLabel("导入字幕文件")
      .setInputFiles({
        name: "bad.srt",
        mimeType: "text/plain",
        buffer: Buffer.from("not captions"),
      });
    await panel.getByRole("alert").waitFor();
    assert.equal(await panel.locator(".cue").count(), 14);
    await panel
      .getByLabel("导入字幕文件")
      .setInputFiles({
        name: "example.srt",
        mimeType: "text/plain",
        buffer: Buffer.from(
          "1\n00:00:01,000 --> 00:00:03,000\nMy own caption\n",
        ),
      });
    await until(async () => (await panel.locator(".cue").count()) === 1);
    await panel
      .getByLabel("导入译文文件")
      .setInputFiles({
        name: "zh.vtt",
        mimeType: "text/vtt",
        buffer: Buffer.from("WEBVTT\n\n00:01.000 --> 00:03.000\n我的字幕\n"),
      });
    await panel.getByText("我的字幕", { exact: true }).waitFor();
  });
  await test("窄侧栏无横向溢出，切换页面使旧连接失效", async () => {
    await panel.setViewportSize({ width: 350, height: 760 });
    assert(
      await panel.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await panel.screenshot({
      path: resolve(output, "extension.png"),
      fullPage: true,
    });
    await page.goto(url + "/index.html?changed=1");
    await panel
      .getByRole("alert")
      .filter({ hasText: "页面已变化" })
      .waitFor({ timeout: 5000 });
    assert(
      await panel
        .getByRole("button", { name: "播放", exact: true })
        .isDisabled(),
    );
    assert.equal(await panel.locator(".cue").count(), 0, "Navigation must clear stale subtitles");
  });
  await test("同一标签页导航后再次点击工具栏可重新连接", async () => {
    await worker.evaluate(id => chrome.tabs.update(id, { active: true }), tabId);
    await rootCdp.send("Extensions.triggerAction", { id, targetId: targetInfo.targetId });
    try { await until(async () => await panel.locator(".cue").count() === 14); }
    catch (e) { console.log('RECOVERY', await worker.evaluate(() => chrome.storage.session.get(null)), await panel.locator('body').innerText()); throw e; }
    assert(!(await panel.getByRole("button", { name: "播放", exact: true }).isDisabled()));
  });
  await test("YouTube 适配：空字幕恢复、默认语言、播放器请求与 CC 状态恢复", async () => {
    const yt = await context.newPage();
    let requested = false;
    let emptyRequests = 0;
    await yt.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === "/watch")
        await route.fulfill({
          contentType: "text/html",
          body: `<title>YT fixture</title><video></video>
            <button class="ytp-subtitles-button" aria-label="CC" aria-pressed="false">CC</button>
            <script>
              window.ytInitialPlayerResponse = {
                videoDetails: {videoId: "fixture", title: "Original English video"},
                captions: {playerCaptionsTracklistRenderer: {
                  defaultAudioTrackIndex: 0,
                  audioTracks: [{defaultCaptionTrackIndex: 1}],
                  captionTracks: ["ar", "en"].map(lang => ({
                    baseUrl: "https://www.youtube.com/api/timedtext?v=fixture&lang=" + lang,
                    languageCode: lang, name: {simpleText: lang === "en" ? "English" : "Arabic"}
                  }))
                }}
              };
              const cc = document.querySelector(".ytp-subtitles-button");
              cc.onclick = () => {
                const on = cc.getAttribute("aria-pressed") !== "true";
                cc.setAttribute("aria-pressed", String(on));
                if (on) fetch("/api/timedtext?v=fixture&lang=en&pot=fixture-proof&c=WEB&fmt=json3");
              };
            </script>`,
        });
      else if (u.pathname === "/api/timedtext") {
        if (!u.searchParams.get("pot")) {
          emptyRequests++;
          await route.fulfill({ status: 200, body: "" });
          return;
        }
        requested = u.searchParams.get("fmt") === "json3" && u.searchParams.get("lang") === "en";
        await route.fulfill({
          json: {
            events: [
              {
                tStartMs: 0,
                dDurationMs: 1000,
                segs: [{ utf8: "Fixture caption" }],
              },
            ],
          },
        });
      } else await route.fulfill({ status: 404, body: "" });
    });
    await yt.goto("https://www.youtube.com/watch?v=fixture");
    // The production service worker must recover the first empty response on
    // its own, before any direct source-function probe can populate the cache.
    await until(async () => await yt.locator("#captionlens-embedded .cue").count() === 1);
    assert(emptyRequests > 0);
    assert(requested);
    assert.equal(await yt.getByRole("button", { name: "CC", exact: true }).getAttribute("aria-pressed"), "false");
    const sources = await yt.evaluate(inspectPage);
    assert.equal(sources[0].tracks[0].label, "English");
    assert.equal(sources[0].title, "Original English video");
    const text = await yt.evaluate(
      async ({ fn, track, url }) =>
        await (0, eval)("(" + fn + ")")(0, track, url),
      { fn: readTrack.toString(), track: sources[0].tracks[0], url: yt.url() },
    );
    assert(requested);
    assert(emptyRequests > 0);
    assert(JSON.parse(text).events[0].segs[0].utf8 === "Fixture caption");
    assert.equal(await yt.getByRole("button", { name: "CC", exact: true }).getAttribute("aria-pressed"), "false");
    await yt.close();
  });
  await test("Bilibili 自动展开、分 P、当前位置定位与双模式", async () => {
    const bili = await context.newPage();
    let requestedPart = false;
    await bili.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      const headers = {
        "access-control-allow-origin": "https://www.bilibili.com",
        "access-control-allow-credentials": "true",
      };
      if (u.hostname === "www.bilibili.com" && u.pathname === "/fixture.mp4") {
        const media = await readFile(resolve(dist, "demo.mp4"));
        const range = route.request().headers().range?.match(/bytes=(\d+)-(\d*)/);
        const start = Number(range?.[1] ?? 0), end = range?.[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1;
        await route.fulfill({ status: range ? 206 : 200, body: media.subarray(start, end + 1), contentType: "video/mp4",
          headers: { "accept-ranges": "bytes", ...(range ? {"content-range": "bytes " + start + "-" + end + "/" + media.length} : {}) } });
      }
      else if (u.hostname === "www.bilibili.com")
        await route.fulfill({
          contentType: "text/html",
          body: '<meta charset="utf-8"><title>Bili fixture_游戏热门视频</title><style>body{display:flex;gap:24px;align-items:flex-start}video{width:640px}aside{width:350px}button{background:red!important}</style><video src="/fixture.mp4" controls></video><aside class="right-container-inner"><div>Author</div><div id="danmukuBox"><div id="other-widget">Existing widget</div></div></aside><script>window.__INITIAL_STATE__={videoData:{title:"Bili fixture",bvid:"BVfixture",pages:[{page:1,cid:10},{page:2,cid:20}]}};document.querySelector("video").addEventListener("loadedmetadata",function(){this.currentTime=47})</script>',
        });
      else if (u.hostname === "api.bilibili.com") {
        assert.equal(u.pathname, "/x/player/wbi/v2", "Never use the legacy player endpoint");
        requestedPart = u.searchParams.get("cid") === "20";
        await route.fulfill({
          headers,
          json: {
            code: 0,
            data: {
              bvid: u.searchParams.get("bvid"),
              cid: Number(u.searchParams.get("cid")),
              subtitle: {
                subtitles: [
                  {
                    id: 1,
                    lan: "zh-CN",
                    lan_doc: "中文",
                    subtitle_url: u.searchParams.get("bvid") === "BVnext" ? "//i0.hdslb.com/next.json" : "//i0.hdslb.com/fixture.json",
                  },
                ],
              },
            },
          },
        });
      } else if (u.hostname === "i0.hdslb.com") {
        // The player state arrives before the captions, while paused mid-video.
        await new Promise(resolve => setTimeout(resolve, 300));
        await route.fulfill({
          headers,
          json: { body: Array.from({length: 40}, (_, i) => ({from:i*2,to:i*2+1.8,content:u.pathname === "/next.json" ? "新视频字幕 " + i : i ? "字幕第 " + (i+1) + " 句" : "固定字幕"})) },
        });
      }
      else await route.fulfill({ status: 404, body: "" });
    });
    await bili.goto("https://www.bilibili.com/video/BVfixture?p=2");
    // No toolbar click or synthetic activeTab grant: persistent site access only.
    await until(async () => await bili.locator("#captionlens-embedded .cue").count() === 40);
    const sources = await bili.evaluate(inspectPage);
    assert(requestedPart);
    assert.equal(sources[0].tracks[0].url, "https://i0.hdslb.com/fixture.json");
    const text = await bili.evaluate(
      async ({ fn, track, url }) =>
        await (0, eval)("(" + fn + ")")(0, track, url),
      {
        fn: readTrack.toString(),
        track: sources[0].tracks[0],
        url: bili.url(),
      },
    );
    assert.equal(JSON.parse(text).body[0].content, "固定字幕");
    const targets = await rootCdp.send("Target.getTargets", { filter: [{ type: "tab", exclude: false }] });
    const target = targets.targetInfos.find(t => t.url === bili.url());
    const host = bili.locator("#captionlens-embedded");
    assert.equal(sources[0].title, "Bili fixture");
    assert.equal(await host.locator("h2").innerText(), "Bili fixture");
    assert.equal(await bili.title(), "Bili fixture_游戏热门视频");
    assert.equal(await host.evaluate(el => el.parentElement.id), "danmukuBox");
    assert.equal(await bili.locator("#other-widget").innerText(), "Existing widget");
    const caption = host.getByRole("button", { name: "固定字幕", exact: true });
    assert.notEqual(await caption.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 0, 0)", "Site CSS must not leak into the panel");
    try { await until(async () => await host.locator('.cue.active[data-index="23"]').count() === 1); }
    catch (error) {
      console.log("FOLLOW", await bili.locator("video").evaluate(v => ({time:v.currentTime,duration:v.duration,ready:v.readyState,error:v.error?.message})), await host.locator(".play-time").innerText(), await host.locator(".cue.active").innerText().catch(() => "none"));
      throw error;
    }
    const position = await host.locator(".caption-list").evaluate(list => {
      const row = list.querySelector('.cue.active');
      const r = row.getBoundingClientRect(), l = list.getBoundingClientRect();
      return {scrollTop:list.scrollTop, centered:Math.abs((r.top+r.bottom-l.top-l.bottom)/2), pageScroll:scrollY};
    });
    assert(position.scrollTop > 0 && position.centered < 5, JSON.stringify(position));
    assert.equal(position.pageScroll, 0, "Following captions must not scroll the webpage");
    await test("18px 深色字幕与紧凑单语行，双语开关自动调整布局", async () => {
      const metrics = await caption.evaluate(el => {
        const style = getComputedStyle(el);
        const rgb = style.color.match(/[\d.]+/g).slice(0,3).map(Number).map(v => {v /= 255; return v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4;});
        return {size:style.fontSize, contrast:1.05/(rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722+0.05),height:el.closest('.cue').getBoundingClientRect().height};
      });
      assert.equal(metrics.size, "18px");
      assert(metrics.contrast >= 7, JSON.stringify(metrics));
      assert(metrics.height <= 40, JSON.stringify(metrics));
      await host.getByLabel("导入译文文件").setInputFiles({name:"translation.vtt",mimeType:"text/vtt",buffer:Buffer.from("WEBVTT\n\n00:00.000 --> 01:24.000\n双语译文\n")});
      await until(async () => await host.locator(".bilingual-cue").count() === 40);
      assert(parseFloat(await host.locator(".translation").first().evaluate(el => getComputedStyle(el).fontSize)) >= 16);
      await host.getByRole("button", {name:"字幕与译文设置",exact:true}).click();
      await host.getByRole("button", {name:"双语",exact:true}).click();
      await until(async () => await host.locator(".single-language").count() === 40);
    });
    await caption.click();
    // paused becomes false before play() settles; wait for playback to advance
    // before deliberately pausing this successfully started fixture.
    await until(async () => await bili.locator("video").evaluate(v => !v.paused && v.currentTime > 0.1 && v.currentTime < 1));
    await bili.locator("video").evaluate(v => v.pause());
    await host.getByLabel("播放速度").selectOption("1.5");
    await until(async () => await bili.locator("video").evaluate(v => v.playbackRate) === 1.5);
    await host.getByRole("button", { name: "打开侧栏", exact: true }).click();
    await until(async () => (await worker.evaluate(id => chrome.storage.session.get("captionWindow:" + id).then(saved => saved["captionWindow:" + id]), windowId)).tabId !== tabId);
    assert.equal(await host.getByRole("alert").count(), 0, await host.getByRole("alert").allTextContents());
    await bili.screenshot({path: resolve(output, "embedded.png"), fullPage: true});
    // Replacing a site's sidebar must reattach one widget without losing state.
    await bili.locator("#danmukuBox").evaluate(el => { const replacement = el.cloneNode(false); el.replaceWith(replacement); });
    await until(async () => await bili.locator("#danmukuBox #captionlens-embedded .cue").count() === 40);
    await host.getByRole("button", { name: "关闭页面字幕栏" }).click();
    assert.equal(await bili.locator("#captionlens-embedded").count(), 0);
    // Closing stays closed for this video instead of fighting the user's action.
    await bili.evaluate(() => new Promise(resolve => setTimeout(resolve, 1100)));
    assert.equal(await bili.locator("#captionlens-embedded").count(), 0);
    await test("站内切换视频自动重连，等待新元数据，不沿用旧字幕", async () => {
      await bili.evaluate(() => {
        history.pushState({}, "", "/video/BVnext?p=1");
        document.querySelector("video").currentTime = 31;
        setTimeout(() => {window.__INITIAL_STATE__ = {videoData:{bvid:"BVnext",pages:[{page:1,cid:30}]}};}, 900);
      });
      await until(async () => await host.getByRole("button", {name:"新视频字幕 15",exact:true}).count() === 1);
      assert.equal(await host.getByRole("button", {name:"固定字幕",exact:true}).count(), 0);
      await until(async () => await host.locator('.cue.active[data-index="15"]').count() === 1);
      assert.equal(await bili.locator("#captionlens-embedded").count(), 1);
      await bili.evaluate(() => history.pushState({}, "", "/"));
      await until(async () => await bili.locator("#captionlens-embedded").count() === 0);
      await bili.evaluate(() => {
        history.pushState({}, "", "/video/BVfixture?p=2");
        window.__INITIAL_STATE__ = {videoData:{bvid:"BVfixture",pages:[{page:2,cid:20}]}};
      });
      await until(async () => await host.getByRole("button", {name:"固定字幕",exact:true}).count() === 1);
      await bili.reload();
      await until(async () => await host.locator(".cue").count() === 40);
    });
    await bili.close();
  });
  await test("浏览器无未捕获异常", async () => assert.deepEqual(errors, []));
  await writeFile(
    resolve(output, "e2e.json"),
    JSON.stringify({ passed: results.length, results, errors }, null, 2),
  );
  console.log("All " + results.length + " E2E checks passed.");
} finally {
  if (context) await context.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
