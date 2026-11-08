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
      videoDetails?: { videoId?: string };
      captions?: {
        playerCaptionsTracklistRenderer?: {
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
    const videoId = page.searchParams.get("v") ?? page.pathname.match(/^\/(?:shorts|embed)\/([^/]+)/)?.[1];
    const nativeAvailable = videos.some(video => Array.from(video.textTracks).some(t => t.kind === "captions" || t.kind === "subtitles"));
    pending = (!data && !nativeAvailable) || (!!videoId && !!data?.videoDetails?.videoId && videoId !== data.videoDetails.videoId);
    if (videoId && !pending) platformIdentity = "youtube:" + videoId;
    for (const [i, t] of (
      pending ? [] : data?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
    ).entries()) {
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
  if (track.kind === "youtube") url.searchParams.set("fmt", "json3");
  const response = await fetch(url.href, {
    credentials: track.kind === "youtube" ? "include" : "omit",
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok)
    throw new Error(
      "字幕请求失败（" + response.status + "）。请先在播放器内开启字幕再重试。",
    );
  const text = await response.text();
  if (location.href !== pageUrl)
    throw new Error("视频页面已变化，请重新读取。");
  if (!text.trim())
    throw new Error(
      "平台返回了空字幕。请先打开视频字幕再重试，或导入字幕文件。",
    );
  return text;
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
