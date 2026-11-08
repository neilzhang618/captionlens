import type { VideoSource } from "../types";

export type AudioRequest = { action: "prepare" | "read" | "release"; token: string; offset?: number };
export type AudioReply = { size: number; type: string; data?: string; error?: string };

// Serialized into MAIN. Downloads retain the site's Referer/CORS context; no
// service credentials or extra CDN host permissions enter the page.
export async function pageAudio(source: VideoSource, request: AudioRequest): Promise<AudioReply> {
  try {
    type AudioFile = { blob: Blob; timer: ReturnType<typeof setTimeout>; page: string; mediaIdentity?: string };
    const scope = window as unknown as {
      __captionLensAudio?: Map<string, AudioFile>;
      __captionLensAudioDownloads?: Map<string, AbortController>;
    };
    const files = scope.__captionLensAudio ??= new Map();
    const downloads = scope.__captionLensAudioDownloads ??= new Map();
    const releaseFile = () => {
      const file = files.get(request.token);
      if (file) clearTimeout(file.timer);
      files.delete(request.token);
    };
    const release = () => {
      const download = downloads.get(request.token);
      downloads.delete(request.token);
      download?.abort();
      releaseFile();
    };
    if (request.action === "release") { release(); return { size: 0, type: "" }; }
    if (location.href !== source.pageUrl) throw new Error("视频页面已变化，请重新读取字幕。");
    const assertMediaIdentity = (expected = source.mediaIdentity) => {
      if (!expected) return;
      const video = document.querySelectorAll<HTMLVideoElement>("video")[source.index];
      let current: string | undefined;
      if (expected.startsWith("media:") && video) current = "media:" + (video.currentSrc || video.src);
      else if (expected.startsWith("bilibili:")) {
        type Initial = { bvid?: string; cid?: number; videoData?: { bvid?: string; cid?: number; pages?: { page: number; cid: number }[] } };
        const data = (window as unknown as { __INITIAL_STATE__?: Initial }).__INITIAL_STATE__;
        const bvid = data?.videoData?.bvid ?? data?.bvid;
        const part = Number(new URL(location.href).searchParams.get("p") || 1);
        const cid = data?.videoData?.pages?.find(p => p.page === part)?.cid ?? (part === 1 ? data?.videoData?.cid ?? data?.cid : undefined);
        if (video && bvid && cid) current = "bilibili:" + bvid + ":" + cid;
      } else if (expected.startsWith("youtube:")) {
        type Player = { videoDetails?: { videoId?: string } };
        const player = document.querySelector("#movie_player") as (Element & { getPlayerResponse?: () => Player }) | null;
        const data = player?.getPlayerResponse?.() ?? (window as unknown as { ytInitialPlayerResponse?: Player }).ytInitialPlayerResponse;
        if (video && data?.videoDetails?.videoId) current = "youtube:" + data.videoDetails.videoId;
      }
      if (current !== expected) throw new Error("视频内容已变化，请重新读取字幕。");
    };
    assertMediaIdentity();
    if (request.action === "read") {
      const file = files.get(request.token);
      if (!file || file.page !== location.href) throw new Error("音频下载已失效，请手动重试转写。");
      assertMediaIdentity(file.mediaIdentity);
      const offset = request.offset ?? 0;
      const bytes = new Uint8Array(await file.blob.slice(offset, offset + 512 * 1024).arrayBuffer());
      if (files.get(request.token) !== file || location.href !== file.page) throw new Error("音频下载已失效，请手动重试转写。");
      assertMediaIdentity(file.mediaIdentity);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { size: file.blob.size, type: file.blob.type, data: btoa(binary) };
    }
    // Reusing a token cancels its old preparation; a late completion must not
    // remove the replacement's controller or recreate a released blob.
    release();
    const controller = new AbortController();
    downloads.set(request.token, controller);
    const assertActive = () => {
      if (controller.signal.aborted || downloads.get(request.token) !== controller)
        throw new Error("音频下载已取消。");
      assertMediaIdentity();
    };
    const withTimeout = async <T>(ms: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      assertActive();
      const timed = new AbortController();
      const abort = () => timed.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, ms);
      try { return await operation(timed.signal); }
      finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", abort);
      }
    };
    try {
      const video = document.querySelectorAll<HTMLVideoElement>("video")[source.index];
      if (!video) throw new Error("视频已移除，请重新读取。");
      const page = new URL(location.href);
      let urls: string[] = [];
      let mime = "audio/mp4";
      let credentials: RequestCredentials = "omit";
      if (["www.bilibili.com", "bilibili.com"].includes(page.hostname) && source.index === 0) {
        type Initial = { aid?: number; bvid?: string; cid?: number; videoData?: { aid?: number; bvid?: string; cid?: number; pages?: { page: number; cid: number }[] } };
        const data = (window as unknown as { __INITIAL_STATE__?: Initial }).__INITIAL_STATE__;
        const bvid = data?.videoData?.bvid ?? data?.bvid;
        const aid = data?.videoData?.aid ?? data?.aid;
        const part = Number(page.searchParams.get("p") || 1);
        const cid = data?.videoData?.pages?.find(p => p.page === part)?.cid ?? (part === 1 ? data?.videoData?.cid ?? data?.cid : undefined);
        const route = page.pathname.match(/^\/video\/(BV\w+|av\d+)(?:\/|$)/)?.[1];
        const matches = route?.startsWith("BV") ? route === bvid : !!route && aid !== undefined && route === "av" + aid;
        if (!bvid || !cid || !matches)
          throw new Error("当前视频音频信息尚未加载，请稍后重试。");
        const recorded = performance.getEntriesByType("resource").map(entry => new URL(entry.name, page.href)).reverse().find(url =>
          url.origin === "https://api.bilibili.com" && /\/x\/player\/(?:wbi\/)?playurl$/.test(url.pathname) &&
          url.searchParams.get("cid") === String(cid) && (url.searchParams.get("bvid") === bvid ||
            (aid !== undefined && (url.searchParams.get("aid") === String(aid) || url.searchParams.get("avid") === String(aid)))));
        // Fetch fresh data for this BV/CID instead of reusing stale __playinfo__ after SPA navigation.
        const endpoint = recorded?.href ?? "https://api.bilibili.com/x/player/playurl?bvid=" + encodeURIComponent(bvid) + "&cid=" + cid + "&fnval=16&qn=16&fourk=0";
        const json = await withTimeout(12000, async signal => {
          const response = await fetch(endpoint, { credentials: "include", signal });
          assertActive();
          if (!response.ok) throw new Error("无法读取 Bilibili 音频信息。");
          return response.json();
        });
        assertActive();
        if (json.code !== 0) throw new Error("Bilibili 未提供可下载音频，请确认该视频可以正常播放。");
        type Format = { bandwidth?: number; baseUrl?: string; base_url?: string; backupUrl?: string[]; backup_url?: string[] };
        const formats: Format[] = json.data?.dash?.audio ?? [];
        const audio = [...formats].sort((a, b) => (a.bandwidth ?? 0) - (b.bandwidth ?? 0))[0];
        urls = audio ? [audio.baseUrl ?? audio.base_url ?? "", ...(audio.backupUrl ?? audio.backup_url ?? [])] : [];
        urls = urls.filter(raw => { try { const u = new URL(raw, page.href); return u.protocol === "https:" && /(^|\.)(bilivideo\.(com|cn)|hdslb\.com)$/.test(u.hostname); } catch { return false; } });
      } else if (/(^|\.)youtube\.com$/.test(page.hostname) && source.index === 0) {
        type Format = { url?: string; mimeType?: string; bitrate?: number; signatureCipher?: string };
        type Player = { videoDetails?: { videoId?: string }; streamingData?: { adaptiveFormats?: Format[]; formats?: Format[] } };
        const player = document.querySelector("#movie_player") as (Element & { getPlayerResponse?: () => Player }) | null;
        const data = player?.getPlayerResponse?.() ?? (window as unknown as { ytInitialPlayerResponse?: Player }).ytInitialPlayerResponse;
        const id = page.searchParams.get("v") ?? page.pathname.match(/^\/(?:shorts|embed)\/([^/]+)/)?.[1];
        if (!id || data?.videoDetails?.videoId !== id) throw new Error("YouTube 播放器仍在切换视频，请稍后重试。");
        const formats = [...(data.streamingData?.adaptiveFormats ?? []), ...(data.streamingData?.formats ?? [])];
        const audio = formats.filter(f => f.url && f.mimeType?.startsWith("audio/")).sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0));
        urls = audio.map(f => f.url!).filter(raw => { try { const u = new URL(raw); return u.protocol === "https:" && /(^|\.)googlevideo\.com$/.test(u.hostname); } catch { return false; } });
        mime = audio[0]?.mimeType?.split(";")[0] ?? mime;
        if (!urls.length) throw new Error("YouTube 未提供可直接读取的音频地址（可能为签名或受保护流）。请导入字幕文件。");
      } else {
        const raw = video.currentSrc || video.src;
        if (/^https?:\/\//.test(raw) && !/\.(m3u8|mpd)(?:[?#]|$)/i.test(raw)) { urls = [raw]; mime = "video/mp4"; }
        // Keep the page's login for its own media, without sending cookies to
        // third-party CDNs or the separately configured transcription service.
        credentials = "same-origin";
      }
      if (!urls.length) throw new Error("此视频没有可读取的音频地址。暂不支持 blob / DRM / 分段直播流，可导入字幕文件。");
      const limit = 128 * 1024 * 1024;
      let blob: Blob | undefined;
      let partial = false;
      for (const raw of urls.slice(0, 3)) {
        try {
          blob = await withTimeout(90000, async signal => {
            const response = await fetch(new URL(raw, page.href), { credentials, signal });
            assertActive();
            if (!response.ok || !response.body) { await response.body?.cancel(); return undefined; }
            const range = response.headers.get("content-range");
            const rangeParts = range?.match(/^bytes\s+0-(\d+)\/(\d+)$/i);
            if ((response.status === 206 && !rangeParts) || (range && !rangeParts)) {
              partial = true;
              await response.body.cancel();
              return undefined;
            }
            if (Number(response.headers.get("content-length")) > limit) {
              await response.body.cancel();
              throw new Error("size");
            }
            const reader = response.body.getReader();
            const cancel = () => { void reader.cancel().catch(() => {}); };
            signal.addEventListener("abort", cancel, { once: true });
            try {
              if (signal.aborted) { cancel(); throw new Error("timeout"); }
              const chunks: BlobPart[] = [];
              let size = 0;
              while (true) {
                const { done, value } = await reader.read();
                assertActive();
                if (signal.aborted) throw new Error("timeout");
                if (done) break;
                size += value.byteLength;
                if (size > limit) { await reader.cancel(); throw new Error("size"); }
                chunks.push(value);
              }
              if (rangeParts && (Number(rangeParts[1]) !== size - 1 || Number(rangeParts[2]) !== size)) {
                partial = true;
                return undefined;
              }
              return size ? new Blob(chunks, { type: mime }) : undefined;
            } finally {
              signal.removeEventListener("abort", cancel);
              reader.releaseLock();
            }
          });
          if (blob) break;
        } catch (error) {
          assertActive();
          if (error instanceof Error && error.message === "size") throw new Error("音频超过 128 MB，请导入字幕文件。");
        }
      }
      assertActive();
      if (!blob) throw new Error(partial ? "网站只返回了部分音频，无法验证完整文件。请导入字幕文件。" : "音频下载失败，可能是地址过期或网站限制跨域读取。请刷新视频后重试。");
      if (location.href !== source.pageUrl) throw new Error("视频页面已变化，请重新读取字幕。");
      releaseFile();
      const file: AudioFile = { blob, page: source.pageUrl, mediaIdentity: source.mediaIdentity, timer: setTimeout(() => {
        if (files.get(request.token) === file) releaseFile();
      }, 5 * 60 * 1000) };
      files.set(request.token, file);
      return { size: blob.size, type: blob.type };
    } finally {
      if (downloads.get(request.token) === controller) downloads.delete(request.token);
    }
  } catch (error) {
    // executeScript does not reliably forward exceptions from MAIN to its caller.
    return { size: 0, type: "", error: error instanceof Error ? error.message : "无法读取视频音频。" };
  }
}
