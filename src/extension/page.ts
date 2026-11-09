import type { Control, Cue, Track } from "../types";
// These functions are serialized by Chrome. Keep them self-contained (no runtime imports).
export async function inspectPage() {
  const pageUrl = location.href;
  let title = document.title;
  const videos = Array.from(
    document.querySelectorAll<HTMLVideoElement>("video"),
  );
  if (!videos.length) return [];
  const tracks: Track[] = [];
  let pending = false;
  let platformIdentity: string | undefined;
  const host = location.hostname;
  if (
    host === "www.youtube.com" ||
    host === "m.youtube.com" ||
    host === "youtube.com"
  ) {
    type PlayerData = {
      videoDetails?: { videoId?: string; title?: string };
      captions?: {
        playerCaptionsTracklistRenderer?: {
          defaultAudioTrackIndex?: number;
          audioTracks?: { defaultCaptionTrackIndex?: number }[];
          captionTracks?: {
            baseUrl: string;
            languageCode: string;
            name?: { simpleText?: string; runs?: { text: string }[] };
          }[];
        };
      };
    };
    const player = document.querySelector("#movie_player") as
      | (Element & { getPlayerResponse?: () => PlayerData })
      | null;
    const data =
      player?.getPlayerResponse?.() ??
      (window as unknown as { ytInitialPlayerResponse?: PlayerData })
        .ytInitialPlayerResponse;
    const page = new URL(pageUrl);
    const videoId = page.searchParams.get("v") ?? page.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
    const nativeAvailable = videos.some(video => Array.from(video.textTracks).some(t => t.kind === "captions" || t.kind === "subtitles"));
    pending = (!data && !nativeAvailable) || (!!videoId && !!data?.videoDetails?.videoId && videoId !== data.videoDetails.videoId);
    if (videoId && !pending) platformIdentity = "youtube:" + videoId;
    if (!pending) title = data?.videoDetails?.title?.trim() || title;
    const captions = data?.captions?.playerCaptionsTracklistRenderer;
    const defaultTrack = captions?.audioTracks?.[captions.defaultAudioTrackIndex ?? 0]?.defaultCaptionTrackIndex;
    // Dubbed videos can list many languages alphabetically. Keep the player's
    // original/default captions first, while retaining stable track IDs.
    const ordered = Array.from((pending ? [] : captions?.captionTracks ?? []).entries());
    ordered.sort(([a], [b]) => Number(b === defaultTrack) - Number(a === defaultTrack));
    for (const [i, t] of ordered) {
      tracks.push({
        id: "youtube-" + i,
        kind: "youtube",
        language: t.languageCode,
        label:
          t.name?.simpleText ??
          t.name?.runs?.map((r) => r.text).join("") ??
          t.languageCode,
        url: t.baseUrl,
      });
    }
  }
  if (host === "www.bilibili.com" || host === "bilibili.com") {
    type Initial = {
      aid?: number;
      bvid?: string;
      cid?: number;
      videoData?: {
        title?: string;
        aid?: number;
        bvid?: string;
        cid?: number;
        pages?: { cid: number; page: number }[];
      };
    };
    const data = (window as unknown as { __INITIAL_STATE__?: Initial })
      .__INITIAL_STATE__;
    const page = new URL(pageUrl);
    const part = Number(page.searchParams.get("p") || "1");
    const urlBvid = page.pathname.match(/[/]video[/](BV[\w]+)/)?.[1];
    const bvid = data?.videoData?.bvid ?? data?.bvid;
    const cid =
      data?.videoData?.pages?.find((p) => p.page === part)?.cid ??
      (part === 1 ? data?.videoData?.cid ?? data?.cid : undefined);
    const aid = data?.videoData?.aid ?? data?.aid;
    const urlAid = page.pathname.match(/\/video\/av(\d+)/i)?.[1];
    const matchesPage = (!urlBvid || urlBvid === bvid) && (!urlAid || urlAid === String(aid));
    pending = !cid || !bvid || !matchesPage;
    if (!pending) platformIdentity = "bilibili:" + bvid + ":" + cid;
    // The browser tab title includes Bilibili's category/SEO suffix. Read the
    // actual video title, but never reuse metadata from the previous SPA route.
    if (matchesPage) {
      title = data?.videoData?.title?.trim() ||
        document.querySelector<HTMLHeadingElement>("h1.video-title")?.textContent?.trim() || title;
    }
    if (cid && bvid && matchesPage) {
      pending = true;
      try {
        // The legacy /x/player/v2 endpoint can return unrelated subtitle tracks
        // even while echoing the requested BV/CID. Use the player's WBI endpoint.
        // Reuse a signed request only when its video AND part match this page.
        const recorded = performance.getEntriesByType("resource")
          .map((entry) => new URL(entry.name, pageUrl))
          .reverse()
          .find((url) =>
            url.origin === "https://api.bilibili.com" &&
            url.pathname === "/x/player/wbi/v2" &&
            url.searchParams.get("cid") === String(cid) &&
            (url.searchParams.get("bvid") === bvid ||
              (aid !== undefined && url.searchParams.get("aid") === String(aid))),
          );
        const response = await fetch(
          recorded?.href ?? ("https://api.bilibili.com/x/player/wbi/v2?cid=" +
            cid +
            "&bvid=" +
            encodeURIComponent(bvid)),
          { credentials: "include", signal: AbortSignal.timeout(7000) },
        );
        if (response.ok) {
          const json = await response.json();
          const matches = json.code === 0 && json.data?.bvid === bvid &&
            String(json.data?.cid) === String(cid);
          if (matches) pending = false;
          for (const t of matches ? json.data?.subtitle?.subtitles ?? [] : []) {
            // An empty subtitle_url resolves to the video HTML, not captions.
            if (typeof t.subtitle_url !== "string" || !t.subtitle_url.trim()) continue;
            const url = new URL(t.subtitle_url, pageUrl);
            if (url.protocol !== "https:" || !/(^|\.)(hdslb|bilibili)\.com$/.test(url.hostname)) continue;
            tracks.push({
              id: "bilibili-" + (t.id_str ?? t.id),
              kind: "bilibili",
              language: t.lan,
              label: t.lan_doc || t.lan,
              url: url.href,
            });
          }
        }
      } catch {
        /* Keep retrying a failed platform request rather than declaring no captions. */
      }
      if (pending && Array.from(videos[0].textTracks).some(t => t.kind === "captions" || t.kind === "subtitles")) pending = false;
    }
  }
  if (location.href !== pageUrl)
    throw new Error("视频页面已变化，请重新读取。");
  return videos.map((video, index) => ({
    index,
    pageUrl,
    title,
    pending,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    mediaIdentity: index === 0 && platformIdentity ? platformIdentity :
      /^https?:\/\//.test(video.currentSrc || video.src || "") ? "media:" + (video.currentSrc || video.src) : undefined,
    tracks: [
      ...Array.from(video.textTracks).map((t, i) => ({ track: t, index: i }))
        .filter(({ track }) => track.kind === "subtitles" || track.kind === "captions")
        .map(({ track: t, index: i }) => ({
        id: "native-" + i,
        kind: "native" as const,
        index: i,
        language: t.language,
        label: t.label || t.language || "字幕 " + (i + 1),
      })),
      ...(index === 0 ? tracks : []),
    ],
  }));
}
export async function readTrack(
  index: number,
  track: Track,
  pageUrl: string,
): Promise<Cue[] | string> {
  if (location.href !== pageUrl)
    throw new Error("视频页面已变化，请重新读取。");
  if (track.kind === "native") {
    const video = document.querySelectorAll<HTMLVideoElement>("video")[index];
    const t = video?.textTracks[track.index ?? 0];
    if (!t) throw new Error("字幕轨道已失效，请重新读取。");
    // Multiple panels or rapid refreshes can read the same lazy-loaded track.
    // Restore its mode only when the last reader has copied the cues.
    type Reading = { mode: TextTrackMode; readers: number };
    const scope = window as unknown as {
      __captionLensTrackReads?: WeakMap<TextTrack, Reading>;
    };
    const reads = (scope.__captionLensTrackReads ??= new WeakMap());
    const reading = reads.get(t) ?? { mode: t.mode, readers: 0 };
    reading.readers++;
    reads.set(t, reading);
    if (t.mode === "disabled") t.mode = "hidden";
    try {
      const deadline = Date.now() + 4000;
      while (!t.cues?.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 100));
      if (location.href !== pageUrl)
        throw new Error("视频页面已变化，请重新读取。");
      return Array.from(t.cues ?? []).map((c) => ({
        start: c.startTime,
        end: c.endTime,
        text: (c as VTTCue).text ?? "",
      }));
    } finally {
      reading.readers--;
      if (reading.readers === 0) {
        if (reading.mode === "disabled" && t.mode === "hidden") t.mode = "disabled";
        reads.delete(t);
      }
    }
  }
  const url = new URL(track.url ?? "");
  const valid =
    track.kind === "youtube"
      ? /(^|\.)youtube\.com$/.test(url.hostname)
      : /(^|\.)(hdslb|bilibili)\.com$/.test(url.hostname);
  if (url.protocol !== "https:" || !valid)
    throw new Error("字幕地址不属于支持的平台。");
  const checkPage = () => {
    if (location.href !== pageUrl) throw new Error("视频页面已变化，请重新读取。");
  };
  const download = async (target: URL) => {
    checkPage();
    const response = await fetch(target.href, {
      credentials: track.kind === "youtube" ? "include" : "omit",
      signal: AbortSignal.timeout(12000),
    });
    checkPage();
    if (!response.ok) throw new Error("字幕请求失败（" + response.status + "）。请先在播放器内开启字幕再重试。");
    const text = await response.text();
    checkPage();
    if (!text.trim()) throw new Error("平台返回了空字幕。请先打开视频字幕再重试，或导入字幕文件。");
    return text;
  };
  if (track.kind !== "youtube") return download(url);

  const page = new URL(pageUrl);
  const videoId = page.searchParams.get("v") ?? page.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
  if (!videoId || url.pathname !== "/api/timedtext" || url.searchParams.get("v") !== videoId)
    throw new Error("字幕轨道与当前视频不匹配，请重新读取。");
  url.searchParams.set("fmt", "json3");
  type Requests = { pageUrl: string; issued: Set<string>; lastRequest?: string; task?: Promise<string | undefined> };
  const scope = window as unknown as { __captionLensYouTubeRequests?: Requests };
  const requests = scope.__captionLensYouTubeRequests?.pageUrl === pageUrl
    ? scope.__captionLensYouTubeRequests
    : (scope.__captionLensYouTubeRequests = { pageUrl, issued: new Set() });
  requests.issued ??= new Set();
  const recordedUrl = (value: string): URL | undefined => {
    try {
      const candidate = new URL(value);
      const expires = candidate.searchParams.get("expire");
      if (candidate.protocol === "https:" && /(^|\.)youtube\.com$/.test(candidate.hostname) &&
          candidate.pathname === "/api/timedtext" && candidate.searchParams.get("v") === videoId &&
          candidate.searchParams.get("pot") && (!expires || Number(expires) * 1000 > Date.now())) return candidate;
    } catch { /* Resource entries can contain non-URL names. */ }
  };
  const sameTrack = (candidate: URL) =>
    ["lang", "kind", "name", "variant", "tlang"].every(key => candidate.searchParams.get(key) === url.searchParams.get(key));
  const withPlayerParameters = (source?: URL) => {
    // Reuse a full matching request. For another language, preserve that track's
    // signature/identity and copy only the current video's player proof fields.
    const target = new URL(source && sameTrack(source) ? source : url);
    if (source && !sameTrack(source)) {
      for (const key of ["pot", "potc", "c", "cver", "cplayer"]) {
        const value = source.searchParams.get(key);
        if (value) target.searchParams.set(key, value);
      }
    }
    target.searchParams.set("fmt", "json3");
    return target;
  };
  const requestKey = (target: URL) => {
    const key = new URL(target);
    key.searchParams.sort();
    return key.href;
  };
  const downloadYouTube = async (target: URL) => {
    // Share provenance before starting fetch, so a concurrent capture cannot
    // mistake this reader's late (possibly empty) response for a player request.
    requests.issued.add(requestKey(target));
    const text = await download(target);
    const authenticated = recordedUrl(target.href);
    if (authenticated) requests.lastRequest = authenticated.href;
    return text;
  };
  const fromPlayer = (candidate: URL) => !requests.issued.has(requestKey(candidate));
  const findRequest = (options: { excluded?: Set<string>; failed?: Set<string>; playerOnly?: boolean } = {}) => {
    const candidates = performance.getEntriesByType("resource").filter(entry => !options.excluded?.has(entry.name)).map(entry => recordedUrl(entry.name))
      .filter((entry): entry is URL => !!entry).reverse();
    // The resource timing buffer is bounded. Keep the last captured request for
    // slower concurrent readers even after the browser drops its timing entry.
    const cached = !options.excluded && requests.lastRequest ? recordedUrl(requests.lastRequest) : undefined;
    if (cached) candidates.push(cached);
    // Failed fetches also enter the timing buffer. Exclude them before choosing
    // a matching language, or they hide another reader's fresh player proof.
    const eligible = candidates.filter(candidate => (!options.playerOnly || fromPlayer(candidate)) &&
      !options.failed?.has(requestKey(withPlayerParameters(candidate))));
    // During recovery, a newly captured/successful proof outranks old timing
    // entries, even if those old entries happen to match the requested language.
    if (options.failed && cached && eligible.includes(cached)) return cached;
    return eligible.find(sameTrack) ?? eligible[0];
  };
  const recorded = findRequest();
  const initialUrl = withPlayerParameters(recorded);
  let failure: unknown;
  try { return await downloadYouTube(initialUrl); }
  catch (error) { checkPage(); failure = error; }
  // Another reader may have finished capturing while this request was pending.
  // Reuse that result before toggling CC: the player may now serve its own cache
  // without issuing another network request. Ignore our identical failed fetch.
  const latest = findRequest({ failed: new Set([requestKey(initialUrl)]) });
  if (latest) {
    try { return await downloadYouTube(withPlayerParameters(latest)); }
    catch (error) { checkPage(); failure = error; }
  }

  // Player metadata alone often returns HTTP 200 with an empty body. Let the
  // player produce its own authenticated request, shared by concurrent readers.
  if (!requests.task) {
    requests.task = Promise.resolve().then(async () => {
      checkPage();
      const button = document.querySelector<HTMLButtonElement>(".ytp-subtitles-button");
      const original = button?.getAttribute("aria-pressed");
      if (!button || (original !== "true" && original !== "false")) return undefined;
      let observed: URL | undefined;
      const existing = new Set(performance.getEntriesByType("resource").map(entry => entry.name));
      const previousRequest = requests.lastRequest;
      let userChanged = false;
      const onInteraction = (event: Event) => { if (event.isTrusted) userChanged = true; };
      const onKeydown = (event: KeyboardEvent) => {
        if (!event.isTrusted || event.key.toLowerCase() !== "c" || event.ctrlKey || event.metaKey || event.altKey) return;
        const editing = event.composedPath().some(target => {
          const element = target as HTMLElement;
          return element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) ||
            element.getAttribute?.("role") === "textbox";
        });
        if (!editing) userChanged = true;
      };
      const observer = typeof PerformanceObserver === "undefined" ? undefined : new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const candidate = recordedUrl(entry.name);
          if (candidate && fromPlayer(candidate)) observed = candidate;
        }
      });
      button.addEventListener("click", onInteraction, true);
      document.addEventListener("keydown", onKeydown, true);
      try {
        observer?.observe({ type: "resource" });
        // If CC was already on, briefly cycle it to refresh a rejected proof.
        if (original === "true") button.click();
        button.click();
        const deadline = Date.now() + 4500;
        while (Date.now() < deadline) {
          checkPage();
          const completed = requests.lastRequest && requests.lastRequest !== previousRequest
            ? recordedUrl(requests.lastRequest) : undefined;
          const current = observed ?? completed ?? findRequest({ excluded: existing, playerOnly: true });
          if (current) {
            requests.lastRequest = current.href;
            return current.href;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } finally {
        observer?.disconnect();
        button.removeEventListener("click", onInteraction, true);
        document.removeEventListener("keydown", onKeydown, true);
        if (location.href === pageUrl && button.isConnected && !userChanged &&
            original === "false" && button.getAttribute("aria-pressed") === "true") button.click();
      }
    });
  }
  const task = requests.task;
  let captured: string | undefined;
  try { captured = await task; }
  finally {
    if (requests.task === task) delete requests.task;
  }
  checkPage();
  if (!captured) throw failure;
  return downloadYouTube(withPlayerParameters(recordedUrl(captured)));
}
export async function controlVideo(
  index: number,
  command: Control,
  pageUrl: string,
  mediaIdentity?: string,
) {
  const video = document.querySelectorAll<HTMLVideoElement>("video")[index];
  if (!video) throw new Error("视频已移除，请重新读取。");
  type Loop = {
    owner: string;
    pageUrl: string;
    mediaSrc: string;
    start: number;
    end: number;
    touched: number;
    handler: () => void;
  };
  const scope = window as unknown as {
    __captionLensLoops?: WeakMap<HTMLVideoElement, Loop>;
  };
  const loops = (scope.__captionLensLoops ??= new WeakMap());
  const remove = (loop: Loop) => {
    video.removeEventListener("timeupdate", loop.handler);
    if (loops.get(video) === loop) loops.delete(video);
  };
  const invalid = (loop: Loop) => loop.pageUrl !== location.href ||
    loop.mediaSrc !== video.currentSrc || Date.now() - loop.touched > 6000;
  let previous = loops.get(video);
  if (previous && invalid(previous)) { remove(previous); previous = undefined; }
  const cancel = command.kind === "loop" && command.value === undefined && command.end === undefined;
  if (!cancel && mediaIdentity?.startsWith("media:") && mediaIdentity !== "media:" + (video.currentSrc || video.src))
    throw new Error("视频媒体已变化，请重新读取字幕。");
  // Old panels may release only their own loop after SPA navigation.
  if (location.href !== pageUrl && !cancel)
    throw new Error("视频页面已变化，请重新读取。");
  const play = async () => {
    try { await video.play(); }
    catch (error) {
      // A user may pause before play() finishes starting. That cancellation
      // leaves a valid player connection; permission/decoding failures do not.
      if (!video.paused || !(error instanceof DOMException) || error.name !== "AbortError") throw error;
    }
  };
  if (previous && previous.owner === command.owner) previous.touched = Date.now();
  if (command.kind === "seek" && Number.isFinite(command.value)) {
    // An explicit seek takes precedence over playback automation in any panel.
    if (previous) remove(previous);
    video.currentTime = Math.max(0, command.value!);
    if (command.play) await play();
  }
  if (command.kind === "toggle") {
    if (video.paused) await play();
    else video.pause();
  }
  if (command.kind === "rate" && command.value! >= 0.25 && command.value! <= 3)
    video.playbackRate = command.value!;
  if (command.kind === "loop") {
    if (!command.owner) throw new Error("请重新打开字幕栏后设置循环。");
    if (cancel && previous?.owner === command.owner && previous.pageUrl === pageUrl) remove(previous);
    if (
      Number.isFinite(command.value) &&
      Number.isFinite(command.end) &&
      command.end! > command.value!
    ) {
      if (previous) remove(previous);
      const loop: Loop = {
        owner: command.owner,
        pageUrl,
        mediaSrc: video.currentSrc,
        start: command.value!,
        end: command.end!,
        touched: Date.now(),
        handler: () => {},
      };
      loop.handler = () => {
        if (invalid(loop)) {
          remove(loop);
          return;
        }
        if (video.currentTime >= loop.end || video.currentTime < loop.start)
          video.currentTime = loop.start;
      };
      loops.set(video, loop);
      video.addEventListener("timeupdate", loop.handler);
      video.currentTime = loop.start;
    }
  }
  return {
    time: video.currentTime,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    paused: video.paused,
    rate: video.playbackRate,
    loop: loops.get(video) ? {
      owner: loops.get(video)!.owner, start: loops.get(video)!.start, end: loops.get(video)!.end,
    } : null,
  };
}
