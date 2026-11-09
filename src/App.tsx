import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Captions,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Focus,
  Headphones,
  Languages,
  LoaderCircle,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Repeat2,
  Search,
  ScanText,
  Settings2,
  Sparkles,
  Star,
  Sun,
  Upload,
  X,
} from "lucide-react";
import type {
  Control,
  Cue,
  Playback,
  Track,
  VideoSource,
} from "./types";
import {
  nearbyCue,
  clock,
  exportCaptions,
  parseCaptions,
  translationFor,
} from "./lib/captions";
import {
  download,
  isExtension,
  readLocal,
  send,
  writeLocal,
} from "./lib/bridge";
import { demoCues, demoTranslation } from "./demo";
import { documentKey } from "./lib/bookmarks";
import { useBookmarks } from "./lib/useBookmarks";
import { useReadingTheme, type ReadingTheme } from "./lib/useReadingTheme";
import { randomId } from "./lib/id";
import { scrollTranscript } from "./lib/scroll";
import { readPreferredTracks } from "./lib/tracks";
import { settingsKey, transcriptionKey, type Transcription } from "./lib/transcribe";
import { SummaryPanel } from "./components/SummaryPanel";
const initialPlayback: Playback = {
  time: 0,
  duration: isExtension ? 0 : 84,
  paused: true,
  rate: 1,
};
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作未完成，请重试。";
}
function Highlight({ text, query }: { text: string; query: string }) {
  const at = query
    ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase())
    : -1;
  return at < 0 ? (
    <>{text}</>
  ) : (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}
export default function App({ embedded = false, onClose, initialTheme = "light" }: { embedded?: boolean; onClose?: () => void; initialTheme?: ReadingTheme } = {}) {
  const id = useId();
  const settingsOpener = useRef<HTMLButtonElement | null>(null);
  const settingsBox = useRef<HTMLDivElement>(null);
  const exportButton = useRef<HTMLButtonElement>(null);
  const exportMenu = useRef<HTMLDivElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const tracksButton = useRef<HTMLButtonElement>(null);
  const tracksBox = useRef<HTMLDivElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [cues, setCues] = useState<Cue[]>(isExtension ? [] : demoCues);
  const [translation, setTranslation] = useState<Cue[]>(
    isExtension ? [] : demoTranslation,
  );
  const [source, setSource] = useState<VideoSource | null>(null);
  const [sources, setSources] = useState<VideoSource[]>([]);
  const [trackId, setTrackId] = useState("");
  const [translationId, setTranslationId] = useState("");
  const preserveCaptionsOnSettingsChange = useRef(false);
  preserveCaptionsOnSettingsChange.current = cues.length > 0 || translationId === "imported";
  const [translationLoading, setTranslationLoading] = useState(false);
  const pendingTranslation = useRef<object | null>(null);
  const [playback, setPlayback] = useState(initialPlayback);
  const [title, setTitle] = useState(
    isExtension ? "CaptionLens" : "给注意力一点空间",
  );
  const [docKey, setDocKey] = useState(isExtension ? "empty" : "demo-v1");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [tracksOpen, setTracksOpen] = useState(false);
  const [view, setView] = useState<"captions" | "notes" | "summary">("captions");
  const [bilingual, setBilingual] = useState(false);
  const [follow, setFollow] = useState(true);
  const [loop, setLoop] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [transcribing, setTranscribing] = useState("");
  const [canRetryTranscription, setCanRetryTranscription] = useState(false);
  const [connected, setConnected] = useState(!isExtension);
  const [error, setError] = useState("");
  const { theme, toggleTheme } = useReadingTheme(setError, initialTheme);
  useLayoutEffect(() => {
    // Theme the whole extension document, including its canvas and scrollbars.
    // Embedded panels must leave the video site's document untouched.
    if (embedded) return;
    const root = document.documentElement;
    const previous = root.getAttribute("data-captionlens-theme");
    root.setAttribute("data-captionlens-theme", theme);
    return () => {
      if (previous === null) root.removeAttribute("data-captionlens-theme");
      else root.setAttribute("data-captionlens-theme", previous);
    };
  }, [embedded, theme]);
  const { bookmarks, ready: bookmarksReady, mutate: mutateBookmark } = useBookmarks(docKey, setError);
  const [owner] = useState(randomId);
  const controlGeneration = useRef(0);
  const [toast, setToast] = useState("");
  const [menu, setMenu] = useState(false);
  const [help, setHelp] = useState(false);
  const [fontSize, setFontSize] = useState(18);
  const fontPreferenceVersion = useRef(0);
  const [videoUrl, setVideoUrl] = useState("./demo.mp4");
  const video = useRef<HTMLVideoElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const translationInput = useRef<HTMLInputElement>(null);
  const mediaInput = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const pendingCapture = useRef<number | null>(null);
  const targetTab = useRef<number | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);
  const positionedCues = useRef<Cue[] | null>(null);
  const positionedIndex = useRef(-1);
  const cancelFollowScroll = useRef<() => void>(() => {});
  const scrollPositions = useRef({ captions: 0, notes: 0, summary: 0 });
  // Keep the last started cue selected through gaps and after its end.
  const active = nearbyCue(cues, playback.time);
  const followIndex = active;
  const followLabel = view === "notes" ? "笔记中" : view === "summary" ? "查看总结" : query ? "搜索中" : follow ? "自动跟随" : "已锁定";
  const captionKey = (s: VideoSource) =>
    s.tabId + ":" + s.frameId + ":" + s.index;
  const translationMap = useMemo(
    () => cues.map((c) => translationFor(c, translation)),
    [cues, translation],
  );
  const filtered = useMemo(
    () =>
      cues
        .map((cue, index) => ({ cue, index }))
        .filter(({ cue, index }) =>
          (cue.text + " " + translationMap[index])
            .toLocaleLowerCase()
            .includes(query.trim().toLocaleLowerCase()),
        ),
    [cues, translationMap, query],
  );
  const captionLanguage = source?.tracks.find(track => track.id === trackId)?.language.replace(/^ai-/, "") ||
    (!isExtension && docKey === "demo-v1" ? "en" : undefined);
  const translationLanguage = source?.tracks.find(track => track.id === translationId)?.language.replace(/^ai-/, "") ||
    (!isExtension && docKey === "demo-v1" ? "zh-CN" : undefined);
  const cancelDefaultTranslation = useCallback(() => {
    if (!pendingTranslation.current) return;
    pendingTranslation.current = null;
    setTranslationLoading(false);
    setTranslationId("");
  }, []);
  const applyDefaultTracks = useCallback((data: Awaited<ReturnType<typeof readPreferredTracks>>) => {
    cancelDefaultTranslation();
    setCues(data.cues);
    setTrackId(data.trackId);
    setTranslation([]);
    setTranslationId(data.translationId);
    setBilingual(false);
    if (!data.translationId) return;
    const request = {};
    pendingTranslation.current = request;
    setTranslationLoading(true);
    void data.translation.then(result => {
      // A video change, import or explicit secondary choice supersedes this
      // default. Changing only the main track may keep loading its translation.
      if (pendingTranslation.current !== request) return;
      pendingTranslation.current = null;
      setTranslationLoading(false);
      setTranslation(result.cues);
      if (result.error) {
        setTranslationId("");
        setError(current => current || "英文译文读取失败：" + result.error);
      }
    });
  }, [cancelDefaultTranslation]);
  function toggleSettings(button: HTMLButtonElement) {
    settingsOpener.current = button;
    setHelp(!help);
    setMenu(false);
  }
  function closeSettings() {
    setHelp(false);
    setMenu(false);
    settingsOpener.current?.focus();
  }
  function closeExport() {
    setMenu(false);
    exportButton.current?.focus({ preventScroll: true });
  }
  function handlePanelKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target as Node;
    if (menu) closeExport();
    else if (help && settingsBox.current?.contains(target)) closeSettings();
    else if (searchOpen && searchInput.current?.parentElement?.contains(target)) {
      setSearchOpen(false);
      setQuery("");
      searchButton.current?.focus({ preventScroll: true });
    } else if (tracksOpen && tracksBox.current?.contains(target)) {
      setTracksOpen(false);
      tracksButton.current?.focus({ preventScroll: true });
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  useEffect(() => {
    if (menu) exportMenu.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [menu]);
  useEffect(() => {
    if (help) settingsBox.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, [help]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 2600);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    let live = true;
    const apply = (value: unknown) => {
      if (live) setFontSize(typeof value === "number" && value >= 16 && value <= 24 ? value : 18);
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "local" || !("readingFontSize" in changes)) return;
      fontPreferenceVersion.current++;
      apply(changes.readingFontSize.newValue);
    };
    const storage = (event: StorageEvent) => {
      if (event.key !== "readingFontSize" && event.key !== null) return;
      fontPreferenceVersion.current++;
      try { apply(JSON.parse(event.newValue ?? "null")); } catch { apply(18); }
    };
    if (isExtension) chrome.storage.onChanged.addListener(changed);
    else window.addEventListener("storage", storage);
    const version = fontPreferenceVersion.current;
    void readLocal("readingFontSize", 18).then(value => {
      if (version === fontPreferenceVersion.current) apply(value);
    }).catch(e => { if (live) setError(errorMessage(e)); });
    return () => {
      live = false;
      if (isExtension) chrome.storage.onChanged.removeListener(changed);
      else window.removeEventListener("storage", storage);
    };
  }, []);
  useLayoutEffect(() => {
    list.current?.scrollTo({ top: scrollPositions.current[view], behavior: "instant" });
  }, [view]);
  useLayoutEffect(() => {
    // Resizing/reflowing the list must reposition before paint, not animate
    // through hundreds of rows after toggling translations or changing fonts.
    positionedCues.current = null;
  }, [cues, bilingual, translationMap, fontSize, view, follow, busy, query, searchOpen, tracksOpen, help]);
  useLayoutEffect(() => {
    if (!follow || busy || query || view !== "captions" || followIndex < 0) return;
    const container = list.current;
    const row = container?.querySelector<HTMLElement>('[data-index="' + followIndex + '"]');
    if (!container || !row) return;
    // Scroll only the transcript, never move the host webpage or its player.
    const top = container.scrollTop + row.getBoundingClientRect().top -
      container.getBoundingClientRect().top - (container.clientHeight - row.offsetHeight) / 2;
    const smooth = positionedCues.current === cues && followIndex === positionedIndex.current + 1 &&
      Math.abs(top - container.scrollTop) <= container.clientHeight / 2 &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    positionedCues.current = cues;
    positionedIndex.current = followIndex;
    const cancel = scrollTranscript(container, top, smooth);
    cancelFollowScroll.current = cancel;
    // Cancel an in-flight animation when searching, leaving the list or locking.
    return cancel;
  }, [followIndex, follow, busy, query, view, cues, bilingual, translationMap, fontSize, searchOpen, tracksOpen, help]);
  function changeView(next: typeof view) {
    if (next === view) return;
    scrollPositions.current[view] = list.current?.scrollTop ?? 0;
    setView(next);
  }
  function lockFollow() {
    if (view !== "captions" || !follow) return;
    setFollow(false);
    // Stop immediately, before the next render; keep native wheel scrolling.
    cancelFollowScroll.current();
    const container = list.current;
    container?.scrollTo({ top: container.scrollTop, behavior: "instant" });
  }
  useEffect(
    () => () => {
      if (videoUrl.startsWith("blob:")) URL.revokeObjectURL(videoUrl);
    },
    [videoUrl],
  );
  const control = useCallback(
    async (command: Control) => {
      if (command.kind === "seek" || (command.kind === "loop" && command.value !== undefined)) {
        positionedCues.current = null;
        cancelFollowScroll.current();
      }
      const requestId = ++controlGeneration.current;
      try {
        if (isExtension && source) {
          const state = await send<Playback>({ type: "control", source, command: { ...command, owner } });
          if (requestId !== controlGeneration.current) return;
          setPlayback(state);
          const index = state.loop?.owner === owner ? cues.findIndex(cue => cue.start === state.loop!.start && cue.end === state.loop!.end) : -1;
          setLoop(index >= 0 ? index : null);
        }
        else if (video.current) {
          const v = video.current;
          if (command.kind === "seek") {
            v.currentTime = command.value!;
            if (command.play) await v.play();
          }
          if (command.kind === "toggle") {
            if (v.paused) await v.play();
            else v.pause();
          }
          if (command.kind === "rate") v.playbackRate = command.value!;
          if (command.kind === "loop" && command.value !== undefined)
            v.currentTime = command.value;
          setPlayback({
            time: v.currentTime,
            duration: Number.isFinite(v.duration) ? v.duration : 0,
            paused: v.paused,
            rate: v.playbackRate,
          });
        }
      } catch (e) {
        if (requestId === controlGeneration.current) setError(errorMessage(e));
      }
    },
    [source, owner, cues],
  );
  const clearLoop = useCallback(() => {
    controlGeneration.current++;
    setLoop(null);
    if (source)
      void send({ type: "control", source, command: { kind: "loop", owner } }).catch(
        () => {},
      );
  }, [source, owner]);
  useEffect(() => {
    if (!source || !connected) return;
    let live = true,
      pending = false;
    const poll = async () => {
      // Refresh can still be resolving replacement media at the same page URL.
      // An old-source failure must not invalidate that newer capture.
      if (pending || pendingCapture.current !== null) return;
      pending = true;
      const requestId = controlGeneration.current;
      try {
        const state = await send<Playback>({
          type: "control",
          source,
          command: { kind: "state", owner },
        });
        if (live && requestId === controlGeneration.current) {
          setPlayback(state);
          if (state.loop?.owner !== owner) setLoop(null);
        }
      } catch {
        if (live && requestId === controlGeneration.current) {
          generation.current++;
          cancelDefaultTranslation();
          setBusy(false);
          setConnected(false);
          setCues([]);
          setTranslation([]);
          setTrackId("");
          setTranslationId("");
          setLoop(null);
          setError("视频连接已断开或页面已变化。请重新读取字幕。");
        }
      } finally {
        pending = false;
      }
    };
    void poll();
    const timer = setInterval(poll, 500);
    return () => {
      live = false;
      controlGeneration.current++;
      clearInterval(timer);
      void send({ type: "control", source, command: { kind: "loop", owner } }).catch(
        () => {},
      );
    };
  }, [source, connected, owner, cancelDefaultTranslation]);
  const readSourceCaptions = useCallback(async (next: VideoSource, token: number, retry = false, regenerate = false) => {
    setTranscribing("");
    setCanRetryTranscription(false);
    let trackError = "";
    if (!regenerate && next.tracks.length) {
      try { return await readPreferredTracks(next.tracks, track => send<Cue[]>({ type: "track", source: next, track })); }
      catch (error) { trackError = errorMessage(error); }
    }
    if (token !== generation.current) return null;
    let result = await send<Transcription>({ type: "transcribe", source: next, retry, regenerate, refresh: true });
    while (token === generation.current && result.status === "running") {
      setTranscribing(result.message);
      await new Promise(resolve => setTimeout(resolve, 1500));
      if (token !== generation.current) return null;
      result = await send<Transcription>({ type: "transcribe", source: next });
    }
    if (token !== generation.current) return null;
    setTranscribing("");
    setCanRetryTranscription(result.status === "error");
    if ((result.status === "ready" || result.status === "error") && result.cues?.length) {
      if (result.status === "error" && (regenerate || retry)) throw new Error(result.message + " 已保留上次字幕。");
      if (result.status === "error") setError(result.message + " 已保留上次字幕。");
      else {
        setToast(result.message);
        if (result.proofreadingError) setError(result.proofreadingError);
      }
      return { cues: result.cues, trackId: "transcribed", translationId: "", translation: Promise.resolve({ cues: [] as Cue[], error: "" }) };
    }
    throw new Error(result.status === "disabled" && trackError ? trackError + " 可配置转写服务自动生成字幕。" : result.message);
  }, []);
  const loadSource = useCallback(async (next: VideoSource, token: number) => {
    cancelDefaultTranslation();
    setSource(next);
    setConnected(true);
    setTitle(next.title);
    setDocKey(documentKey(next));
    setCues([]);
    setTranslation([]);
    setTranslationId("");
    setTrackId("");
    setBilingual(false);
    setQuery("");
    setLoop(null);
    const data = await readSourceCaptions(next, token);
    if (token === generation.current && data) applyDefaultTracks(data);
  }, [applyDefaultTracks, cancelDefaultTranslation, readSourceCaptions]);
  const capture = useCallback(
    async (tabId?: number, previous?: VideoSource, regenerate = false) => {
      if (!embedded) {
        tabId ??= targetTab.current;
        targetTab.current = tabId;
      }
      const token = ++generation.current;
      pendingCapture.current = token;
      cancelDefaultTranslation();
      controlGeneration.current++;
      setBusy(true);
      setTranscribing("");
      setCanRetryTranscription(false);
      setError("");
      // A manual refresh keeps the current header, controls and transcript in
      // place until the replacement has been read successfully.
      if (!previous) {
        // Keep the title until the next video's title or an error is known.
        setPlayback(initialPlayback);
        setQuery("");
        setToast("");
        scrollPositions.current = { captions: 0, notes: 0, summary: 0 };
        positionedCues.current = null;
        setSource(null);
        setSources([]);
        setCues([]);
        setTranslation([]);
        setTrackId("");
        setTranslationId("");
        setDocKey("empty");
        setBilingual(false);
        setConnected(false);
      }
      setLoop(null);
      let inspected = false;
      try {
        let found = await send<VideoSource[]>({ type: "capture", tabId });
        // SPA navigation can update the URL before the player metadata is ready.
        for (let attempt = 0; embedded && (!found.length || found[0].pending); attempt++) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** Math.min(attempt, 6), 15000)));
          if (token !== generation.current) return;
          found = await send<VideoSource[]>({ type: "capture", tabId });
        }
        if (token !== generation.current) return;
        if (pendingCapture.current === token) pendingCapture.current = null;
        if (found[0]?.pending)
          throw new Error("播放器仍在加载当前视频，请稍后重新读取字幕。");
        inspected = true;
        if (!found.length) {
          setSources([]);
          setSource(null);
          setConnected(false);
          setCues([]);
          setTranslation([]);
          setTranslationId("");
          setTitle("当前网页未找到视频");
          setDocKey("empty");
          throw new Error(
            "请打开有视频的网页，播放视频后再次点击工具栏中的扩展图标。",
          );
        }
        const next = found.find(s => previous && s.frameId === previous.frameId && s.index === previous.index) ?? found[0];
        const sameVideo = previous && next.tabId === previous.tabId && next.frameId === previous.frameId &&
          next.index === previous.index && next.mediaIdentity === previous.mediaIdentity &&
          (next.pageUrl === previous.pageUrl || regenerate && next.mediaIdentity && transcriptionKey(next) === transcriptionKey(previous));
        if (sameVideo) {
          // Resume control polling against the inspected player before a slow
          // subtitle request. Old URL/identity failures must not cancel it.
          controlGeneration.current++;
          setSources(found);
          setSource(next);
          setConnected(true);
          setDocKey(documentKey(next));
          const data = await readSourceCaptions(next, token, false, regenerate);
          if (token !== generation.current) return;
          if (data) applyDefaultTracks(data);
          setQuery("");
        } else {
          setSources(found);
          await loadSource(next, token);
        }
      } catch (e) {
        if (token === generation.current) {
          if (!previous && !inspected) setTitle("当前网页无法读取字幕");
          setError(errorMessage(e));
        }
      } finally {
        if (pendingCapture.current === token) pendingCapture.current = null;
        if (token === generation.current) { setBusy(false); setTranscribing(""); }
      }
    },
    [loadSource, embedded, applyDefaultTracks, cancelDefaultTranslation, readSourceCaptions],
  );
  useEffect(() => {
    if (!isExtension) return;
    const explicit = embedded ? undefined :
      Number(new URLSearchParams(location.search).get("tabId")) || undefined;
    let live = true;
    let windowId: number | undefined;
    let bindingKey = "";
    let bindingVersion = 0;
    if (embedded || explicit) void capture(explicit);
    if (!embedded) void chrome.windows.getCurrent().then(async current => {
      if (!live || current.id === undefined) return;
      windowId = current.id;
      bindingKey = "captionWindow:" + current.id;
      const version = bindingVersion;
      // Reopening the sidebar follows this window's active tab, not the last
      // video that happened to open it. An explicit URL target is standalone.
      const tabId = (await chrome.tabs.query({ active: true, windowId: current.id }))[0]?.id;
      if (live && !explicit && version === bindingVersion && tabId) void capture(tabId);
    }).catch(e => { if (live) setError(errorMessage(e)); });
    const changed = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
      // Editing a service must not replace an imported / already readable
      // transcript in another tab. Empty or failed panels can reconnect.
      if (area === "local" && changes[settingsKey] && !preserveCaptionsOnSettingsChange.current)
        void capture(explicit ?? targetTab.current);
      if (!embedded && area === "session" && bindingKey && changes[bindingKey]?.newValue?.tabId) {
        bindingVersion++;
        void capture(changes[bindingKey].newValue.tabId);
      }
    };
    const activated = (info: chrome.tabs.TabActiveInfo) => {
      if (!live || info.windowId !== windowId) return;
      bindingVersion++;
      void capture(info.tabId);
    };
    const updated = (tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      // A newly selected tab may still be loading when onActivated fires.
      if (!live || tab.windowId !== windowId || !tab.active || tabId !== targetTab.current) return;
      if (change.status === "complete" || change.url) {
        bindingVersion++;
        void capture(tabId);
      }
    };
    chrome.storage.onChanged.addListener(changed);
    if (!embedded && !explicit) {
      chrome.tabs.onActivated.addListener(activated);
      chrome.tabs.onUpdated.addListener(updated);
    }
    return () => {
      live = false;
      generation.current++;
      pendingTranslation.current = null;
      chrome.storage.onChanged.removeListener(changed);
      if (!embedded && !explicit) {
        chrome.tabs.onActivated.removeListener(activated);
        chrome.tabs.onUpdated.removeListener(updated);
      }
    };
  }, [capture, embedded]);
  async function retryTranscription() {
    if (!source) return;
    const token = ++generation.current;
    setBusy(true); setError("");
    try {
      const data = await readSourceCaptions(source, token, true);
      if (token === generation.current && data) applyDefaultTracks(data);
    } catch (e) { if (token === generation.current) setError(errorMessage(e)); }
    finally { if (token === generation.current) { setBusy(false); setTranscribing(""); } }
  }
  function openTranscribeSettings() {
    if (isExtension) void send({ type: "openOptions" }).catch(e => setError(errorMessage(e)));
    else window.open("./options.html", "_blank", "noopener");
  }
  async function selectTrack(track: Track, secondary = false) {
    if (!source) return;
    if (secondary) cancelDefaultTranslation();
    const token = ++generation.current;
    setBusy(true);
    setError("");
    try {
      const data = await send<Cue[]>({ type: "track", source, track });
      if (token === generation.current) {
        if (secondary) {
          setTranslation(data);
          setTranslationId(track.id);
          setBilingual(true);
        } else {
          clearLoop();
          setCues(data);
          setTrackId(track.id);
        }
      }
    } catch (e) {
      if (token === generation.current) setError(errorMessage(e));
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }
  async function importFile(file?: File, secondary = false) {
    if (!file) return;
    const token = ++generation.current;
    setBusy(true);
    try {
      if (file.size > 10_000_000)
        throw new Error("请选择 10 MB 以内的字幕文件。");
      const data = parseCaptions(await file.text());
      if (token !== generation.current) return;
      cancelDefaultTranslation();
      if (secondary) {
        setTranslation(data);
        setTranslationId("imported");
        setBilingual(true);
      } else {
        clearLoop();
        setCues(data);
        setTranslation([]);
        setTranslationId("");
        setTrackId("imported");
        setQuery("");
        if (!source) {
          setTitle(file.name.replace(/\.[^.]+$/, ""));
          setDocKey("file:" + file.name + ":" + file.size);
        }
      }
      setError("");
      setCanRetryTranscription(false);
      setTranscribing("");
      setToast(
        (secondary ? "译文" : "字幕") + "已导入 · " + data.length + " 句",
      );
    } catch (e) {
      if (token === generation.current) setError(errorMessage(e));
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }
  function toggleBookmark(cue: Cue) {
    if (!bookmarksReady) return;
    const exists = bookmarks.some(
      (b) => b.start === cue.start && b.text === cue.text,
    );
    mutateBookmark(exists ? { kind: "remove", start: cue.start, text: cue.text }
      : { kind: "add", item: { start: cue.start, text: cue.text, note: "" } });
    if (!exists) setToast("已加入学习笔记");
  }
  function seek(index: number, play = false) {
    if (index >= 0 && cues[index]) {
      clearLoop();
      void control({ kind: "seek", value: cues[index].start, play });
    }
  }
  function repeat(index: number) {
    if (loop === index) clearLoop();
    else {
      setLoop(index);
      void control({
        kind: "loop",
        value: cues[index].start,
        end: cues[index].end,
      });
      setToast("正在循环这一句，再次点击可取消");
    }
  }
  async function copyAll() {
    try {
      await navigator.clipboard.writeText(exportCaptions(cues, "txt"));
      setToast("字幕已复制");
    } catch {
      setError("浏览器未允许剪贴板写入，请使用导出 TXT。");
    }
    closeExport();
  }
  function exportFile(format: "srt" | "vtt" | "txt") {
    const output =
      bilingual && translation.length
        ? cues.map((c, i) => ({
            ...c,
            text: c.text + (translationMap[i] ? "\n" + translationMap[i] : ""),
          }))
        : cues;
    download(
      exportCaptions(output, format),
      title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 100) + "." + format,
    );
    closeExport();
    setToast("字幕已导出");
  }
  function syncVideo() {
    const v = video.current;
    if (!v) return;
    if (
      loop !== null &&
      cues[loop] &&
      (v.currentTime >= cues[loop].end || v.currentTime < cues[loop].start)
    )
      v.currentTime = cues[loop].start;
    setPlayback({
      time: v.currentTime,
      duration: Number.isFinite(v.duration) ? v.duration : 84,
      paused: v.paused,
      rate: v.playbackRate,
    });
  }
  const panel = (
    <section
      className="caption-panel"
      aria-label="字幕工作区"
      onKeyDown={handlePanelKeyDown}
      style={{ "--caption-size": fontSize + "px" } as React.CSSProperties}
    >
      <div className="panel-top">
        {!isExtension && <div className="panel-eyebrow">互动体验</div>}
        <div className="title-line">
          <h2>{title}</h2>
          <button
            className="icon-button"
            title="阅读设置"
            aria-label="阅读设置"
            aria-expanded={help}
            aria-controls={help ? id + "-settings" : undefined}
            onClick={(event) => toggleSettings(event.currentTarget)}
          >
            <Settings2 size={17} aria-hidden="true" />
          </button>
        </div>
        {!isExtension && (
          <p>
            {videoUrl === "./demo.mp4"
              ? "A little room for attention · 原创示例"
              : "本地视频与字幕 · 无需上传"}
          </p>
        )}
      </div>
      {help && (
        <div className="settings-box" id={id + "-settings"} ref={settingsBox} role="group" aria-label="阅读设置选项">
          <label>
            字幕字号{" "}
            <input
              aria-label="字幕字号"
              type="range"
              min="16"
              max="24"
              value={fontSize}
              aria-valuetext={fontSize + " 像素"}
              onChange={(e) => {
                fontPreferenceVersion.current++;
                setFontSize(+e.target.value);
                void writeLocal("readingFontSize", +e.target.value).catch((e) =>
                  setError(errorMessage(e)),
                );
              }}
            />
            <span>{fontSize}</span>
          </label>
          <div className="toolbar settings-actions">
            <button className="pill" onClick={openTranscribeSettings}><Settings2 size={14} aria-hidden="true" />转写服务设置</button>
            <button className="pill" onClick={() => importInput.current?.click()}>
              <Upload size={13} aria-hidden="true" />
              导入
            </button>
            <div className="menu-anchor" onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMenu(false);
            }}>
              <button
                ref={exportButton}
                className="pill"
                disabled={!cues.length}
                aria-expanded={menu}
                aria-controls={menu ? id + "-export" : undefined}
                onClick={() => setMenu(!menu)}
              >
                <ArrowDownToLine size={14} aria-hidden="true" />
                导出
                <ChevronDown size={12} aria-hidden="true" />
              </button>
              {menu && (
                <>
                  <button
                    className="menu-backdrop"
                    aria-label="关闭导出菜单"
                    title="关闭导出菜单"
                    tabIndex={-1}
                    onClick={closeExport}
                  />
                  <div className="dropdown" id={id + "-export"} ref={exportMenu} role="group" aria-label="导出选项">
                    {(["srt", "vtt", "txt"] as const).map((f) => (
                      <button key={f} onClick={() => exportFile(f)}>
                        导出 {f.toUpperCase()}
                      </button>
                    ))}
                    <button onClick={() => void copyAll()}>
                      <Copy size={13} aria-hidden="true" />
                      复制全部字幕
                    </button>
                  </div>
                </>
              )}
            </div>
            <button
              className="pill"
              aria-label="导入译文"
              title="导入译文（SRT / VTT）"
              onClick={() => translationInput.current?.click()}
            >
              <Languages size={14} aria-hidden="true" />
              导入译文
            </button>
          </div>
          <p>点击字幕跳转，点击星标收藏。导入第二份字幕即可双语阅读。</p>
          {isExtension && (
            <p>
              B 站和 YouTube 视频页自动连接；其他网站需点击扩展图标。嵌入视频请在原网站打开。
            </p>
          )}
          <button className="text-button" onClick={closeSettings}>
            收起设置
          </button>
        </div>
      )}
      <div className="panel-tabs" role="group" aria-label="字幕视图与工具">
        <button
          className={view === "captions" ? "selected" : ""}
          aria-pressed={view === "captions"}
          aria-controls={id + "-list"}
          onClick={() => changeView("captions")}
        >
          <FileText size={16} aria-hidden="true" />
          字幕
        </button>
        <button
          className={view === "notes" ? "selected" : ""}
          aria-pressed={view === "notes"}
          aria-controls={id + "-list"}
          onClick={() => changeView("notes")}
        >
          <BookOpen size={16} aria-hidden="true" />
          笔记
        </button>
        <button
          className={view === "summary" ? "selected" : ""}
          aria-pressed={view === "summary"}
          aria-controls={id + "-list"}
          onClick={event => { if (!embedded || event.isTrusted) changeView("summary"); }}
        >
          <Sparkles size={16} aria-hidden="true" />
          AI总结
        </button>
        <div className="panel-tabs-actions">
          <button
            className="icon-button theme-toggle"
            aria-label="暗色模式"
            aria-pressed={theme === "dark"}
            title={theme === "dark" ? "切换到亮色模式" : "切换到暗色模式"}
            onClick={toggleTheme}
          >
            {theme === "dark" ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
          </button>
          <button
            className="icon-button"
            aria-label="字幕与译文设置"
            ref={tracksButton}
            aria-expanded={tracksOpen}
            aria-controls={tracksOpen ? id + "-tracks" : undefined}
            title={tracksOpen ? "收起字幕与译文设置" : "字幕与译文设置"}
            onClick={() => setTracksOpen(!tracksOpen)}
          >
            <Captions size={15} aria-hidden="true" />
          </button>
          <button
            className="icon-button"
            aria-label="搜索字幕"
            ref={searchButton}
            aria-expanded={searchOpen}
            aria-controls={searchOpen ? id + "-search" : undefined}
            title={searchOpen ? "收起搜索字幕" : "搜索字幕"}
            onClick={() => {
              setSearchOpen(!searchOpen);
              if (searchOpen) setQuery("");
            }}
          >
            <Search size={15} aria-hidden="true" />
          </button>
          <button
            className={"icon-button " + (busy ? "spinning" : "")}
            aria-label="重新读取字幕"
            ref={refreshButton}
            title={trackId === "transcribed" ? "重新调用转写服务生成字幕（需要确认）" : "重新读取字幕"}
            disabled={busy}
            onClick={event => {
              if (isExtension) {
                const regenerate = trackId === "transcribed" && !!source;
                if (regenerate && embedded && !event.isTrusted) return;
                if (regenerate && !window.confirm("重新生成这段视频的字幕？\n\n将使用当前配置的转写服务和模型，重新上传音频并调用 API，可能产生费用。成功后替换缓存，失败则保留上次字幕。")) return;
                clearLoop();
                void capture(source?.tabId, source ?? undefined, regenerate);
              } else {
                setCues(demoCues);
                setTranslation(demoTranslation);
                setBilingual(false);
                setTitle("给注意力一点空间");
                setDocKey("demo-v1");
                setVideoUrl("./demo.mp4");
                clearLoop();
                setQuery("");
                setError("");
              }
            }}
          >
            <RefreshCw size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="tools" hidden={!searchOpen && !tracksOpen && sources.length <= 1}>
        {searchOpen && (
          <label className="search" id={id + "-search"}>
            <Search size={16} aria-hidden="true" />
            <input
              aria-label="搜索字幕"
              ref={searchInput}
              aria-controls={id + "-list"}
              placeholder="搜索字幕"
              autoFocus
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                changeView("captions");
              }}
            />
            {query && (
              <button aria-label="清除搜索" title="清除搜索" onClick={() => {
                setQuery("");
                searchInput.current?.focus({ preventScroll: true });
              }}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </label>
        )}
        {sources.length > 1 && (
          <select
            aria-label="选择视频"
            value={source ? captionKey(source) : ""}
            disabled={busy}
            onChange={(e) => {
              const s = sources.find((s) => captionKey(s) === e.target.value);
              if (s) {
                clearLoop();
                const token = ++generation.current;
                setBusy(true);
                setError("");
                setTranscribing("");
                void loadSource(s, token)
                  .catch((e) => { if (token === generation.current) setError(errorMessage(e)); })
                  .finally(() => {
                    if (token === generation.current) { setBusy(false); setTranscribing(""); }
                  });
              }
            }}
          >
            {sources.map((s, i) => (
              <option key={captionKey(s)} value={captionKey(s)}>
                视频 {i + 1} · {clock(s.duration)}
              </option>
            ))}
          </select>
        )}
        {tracksOpen && (
          <div className="track-selects" id={id + "-tracks"} ref={tracksBox} role="group" aria-label="字幕与译文选项">
            <button
              className={"pill " + (bilingual && translation.length ? "on" : "")}
              disabled={!translation.length}
              aria-pressed={bilingual && translation.length > 0}
              title={translationLoading ? "正在读取英文译文…" : !translation.length ? "请先选择译文轨道，或在阅读设置中导入译文" : bilingual ? "隐藏译文" : "显示译文"}
              onClick={() => setBilingual(!bilingual)}
            >
              <Languages size={14} aria-hidden="true" />
              双语
            </button>
            {!!source?.tracks.length && (<>
              <select
                aria-label="字幕轨道"
                value={trackId}
                disabled={busy}
                onChange={(e) => {
                  const t = source.tracks.find((t) => t.id === e.target.value);
                  if (t) void selectTrack(t);
                }}
              >
                <option value="">选择字幕轨道</option>
                {trackId === "imported" && (
                  <option value="imported">已导入字幕</option>
                )}
                {trackId === "transcribed" && <option value="transcribed">转写字幕（已缓存）</option>}
                {source.tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="译文轨道"
                value={translationId}
                disabled={busy}
                onChange={(e) => {
                  const t = source.tracks.find((t) => t.id === e.target.value);
                  if (t) void selectTrack(t, true);
                  else {
                    cancelDefaultTranslation();
                    setTranslation([]);
                    setTranslationId("");
                  }
                }}
              >
                <option value="">选择译文（可选）</option>
                {translationId === "imported" && (
                  <option value="imported">已导入译文</option>
                )}
                {source.tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </>)}
          </div>
        )}
      </div>
      <div role="status" aria-atomic="true" className="sr-only">
        {busy ? transcribing || "正在读取字幕…" : query.trim() ? "找到 " + filtered.length + " 条匹配字幕" : ""}
      </div>
      <p id={id + "-list-help"} className="sr-only">使用方向键或翻页键滚动，按 Tab 访问字幕和操作按钮。键盘浏览时暂停自动跟随。</p>
      {error && (
        <div className="error" role="alert">
          <span>{error}
            {canRetryTranscription && !busy && <button className="text-button" onClick={() => void retryTranscription()}>重试转写</button>}
          </span>
          <button aria-label="关闭提示" title="关闭提示" onClick={() => {
            setError("");
            refreshButton.current?.focus({ preventScroll: true });
          }}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="caption-list" ref={list} id={id + "-list"} data-testid="caption-list" aria-busy={busy && view !== "summary"}
        role="region" aria-label={view === "captions" ? "字幕列表" : view === "notes" ? "学习笔记列表" : "AI总结"}
        aria-describedby={view === "summary" ? undefined : id + "-list-help"} tabIndex={0}
        onFocusCapture={event => {
          if (event.target === event.currentTarget || (event.target as HTMLElement).matches(":focus-visible")) lockFollow();
        }}
        onKeyDown={event => {
          if (event.target === event.currentTarget && ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) lockFollow();
        }}
        onWheel={e => { if (!e.ctrlKey && (e.deltaY || e.deltaX)) lockFollow(); }}
        onTouchMove={lockFollow}
      >
        {busy && !cues.length && view !== "summary" && (
          <div className="loading" aria-hidden="true">
            <LoaderCircle className="spinning" size={22} aria-hidden="true" />
            {transcribing || "正在读取字幕…"}
          </div>
        )}
        {view === "captions" &&
          filtered.map(({ cue, index }) => {
            const bookmarked = bookmarks.some(b => b.start === cue.start && b.text === cue.text);
            const bookmarkLabel = (bookmarked ? "取消收藏" : "收藏") + "第 " + (index + 1) + " 句";
            return (
              <article
                key={index}
                data-index={index}
                aria-current={active === index ? "true" : undefined}
                className={"cue " + (active === index ? "active " : "") +
                  (bilingual && translationMap[index] ? "bilingual-cue" : "single-language")}
              >
                <button
                  className="cue-time"
                  title={"从 " + clock(cue.start) + " 开始播放"}
                  aria-label={"从 " + clock(cue.start) + " 开始播放"}
                  disabled={!connected}
                  onClick={() => seek(index, true)}
                >
                  {clock(cue.start)}
                </button>
                <div className="cue-body">
                  <button
                    className="cue-text"
                    lang={captionLanguage}
                    title={"从 " + clock(cue.start) + " 开始播放"}
                    disabled={!connected}
                    onClick={() => seek(index, true)}
                  >
                    <Highlight text={cue.text} query={query.trim()} />
                  </button>
                  {bilingual && translationMap[index] && (
                    <p className="translation" lang={translationLanguage}>
                      <Highlight
                        text={translationMap[index]}
                        query={query.trim()}
                      />
                    </p>
                  )}
                  <div className="cue-actions">
                    <button
                      aria-label={bookmarkLabel}
                      title={bookmarkLabel}
                      aria-pressed={bookmarked}
                      className={bookmarked ? "saved" : ""}
                      disabled={!bookmarksReady}
                      onClick={() => toggleBookmark(cue)}
                    >
                      <Star size={13} aria-hidden="true" />
                    </button>
                    <button
                      aria-label={"循环第 " + (index + 1) + " 句"}
                      title={(loop === index ? "停止循环第 " : "循环第 ") + (index + 1) + " 句"}
                      aria-pressed={loop === index}
                      className={loop === index ? "saved" : ""}
                      disabled={!connected}
                      onClick={() => repeat(index)}
                    >
                      <Repeat2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        {!busy && view === "captions" && !filtered.length && (
          <div className="empty">
            <FileText size={32} aria-hidden="true" />
            {query && <h3>没有找到这句话</h3>}
            <p>
              {query
                ? "换个关键词试试，原文和译文都可以搜索。"
                : <>读取网页字幕，或导入 <span className="file-formats">SRT / VTT</span> 字幕文件。</>}
            </p>
            {!query && (
              <button
                className="primary-button"
                onClick={() => importInput.current?.click()}
              >
                <Upload size={15} aria-hidden="true" />
                导入字幕
              </button>
            )}
            {!query && isExtension && <button className="text-button" onClick={openTranscribeSettings}>配置转写服务</button>}
          </div>
        )}
        {view === "notes" &&
          (bookmarks.length ? (
            bookmarks.map((b, i) => (
              <article className="note" key={b.start + b.text}>
                <div>
                  <button
                    className="note-time"
                    title={"跳转到 " + clock(b.start)}
                    aria-label={"跳转到 " + clock(b.start)}
                    disabled={!connected}
                    onClick={() => {
                      clearLoop();
                      void control({ kind: "seek", value: b.start });
                    }}
                  >
                    {clock(b.start)}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={"删除笔记 " + (i + 1)}
                    title={"删除笔记 " + (i + 1)}
                    onClick={(event) => {
                      const note = event.currentTarget.closest("article");
                      const adjacent = note?.nextElementSibling ?? note?.previousElementSibling;
                      const nextFocus = adjacent?.querySelector<HTMLTextAreaElement>("textarea") ?? list.current;
                      nextFocus?.focus({ preventScroll: true });
                      mutateBookmark({ kind: "remove", start: b.start, text: b.text });
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
                <p>{b.text}</p>
                <textarea
                  aria-label={"笔记 " + (i + 1)}
                  placeholder="用自己的话，记下一点理解…"
                  value={b.note}
                  onChange={(e) =>
                    mutateBookmark({ kind: "note", start: b.start, text: b.text, note: e.target.value })
                  }
                />
              </article>
            ))
          ) : (
            <div className="empty">
              <Star size={32} aria-hidden="true" />
              <h3>留住值得回看的句子</h3>
              <p>在字幕旁点击星标，添加你的思考。笔记会保存在这台设备上。</p>
            </div>
          ))}
        <SummaryPanel document={docKey} title={title} cues={cues} videoUrl={source?.pageUrl} visible={view === "summary"}
          connected={connected} busy={busy} trustedActionsOnly={embedded} onSeek={time => {
            clearLoop();
            void control({ kind: "seek", value: time, play: true });
          }} onSettings={openTranscribeSettings} />
      </div>
      <div className="playback-footer">
        <div className="progress-track">
          <div
            style={{
              width:
                Math.min(
                  100,
                  playback.duration
                    ? (playback.time / playback.duration) * 100
                    : 0,
                ) + "%",
            }}
          />
        </div>
        <div className="playback-row">
          <div className="transport-controls">
            <button
              className="icon-button"
              aria-label="上一句"
              title="上一句"
              disabled={!connected || !cues.length}
              onClick={() => seek(Math.max(0, active - 1))}
            >
              <ArrowLeft size={17} aria-hidden="true" />
            </button>
            <button
              className="play-button"
              aria-label={playback.paused ? "播放" : "暂停"}
              title={playback.paused ? "播放" : "暂停"}
              disabled={!connected}
              onClick={() => void control({ kind: "toggle" })}
            >
              {playback.paused ? (
                <Play size={16} fill="currentColor" aria-hidden="true" />
              ) : (
                <Pause size={16} fill="currentColor" aria-hidden="true" />
              )}
            </button>
            <button
              className="icon-button"
              aria-label="下一句"
              title="下一句"
              disabled={!connected || !cues.length}
              onClick={() => seek(Math.min(cues.length - 1, active + 1))}
            >
              <ArrowRight size={17} aria-hidden="true" />
            </button>
          </div>
          <span className="play-time">{clock(playback.time)} / {clock(playback.duration)}</span>
          <div className="playback-options">
            <select
              className="speed"
              aria-label="播放速度"
              title="播放速度"
              disabled={!connected}
              value={playback.rate}
              onChange={(e) =>
                void control({ kind: "rate", value: +e.target.value })
              }
            >
              {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((n) => (
                <option key={n} value={n}>
                  {n}×
                </option>
              ))}
            </select>
            <button
              className={"follow " + (follow && !query && view === "captions" ? "on" : "")}
              aria-label={followLabel === "自动跟随" ? "自动跟随字幕" : followLabel + "：自动跟随字幕已暂停"}
              aria-pressed={follow && !query && view === "captions"}
              disabled={busy || Boolean(query) || view !== "captions"}
              title={view === "notes" ? "查看笔记时暂停跟随" : view === "summary" ? "查看总结时暂停跟随" : query ? "清除搜索后可恢复跟随" : follow ? "滚动字幕列表或点击这里锁定位置" : "点击恢复自动跟随，定位到当前字幕"}
              onClick={() => follow ? lockFollow() : setFollow(true)}
            >
              <Focus size={14} aria-hidden="true" />
              {followLabel}
            </button>
          </div>
        </div>
        {loop !== null && (
          <button className="loop-banner" title="停止循环播放" onClick={clearLoop}>
            <Repeat2 size={12} aria-hidden="true" />
            单句循环中 · 点击结束
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      <input
        ref={importInput}
        type="file"
        accept=".srt,.vtt,.json"
        aria-label="导入字幕文件"
        hidden
        onChange={(e) => {
          void importFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <input
        ref={translationInput}
        type="file"
        accept=".srt,.vtt,.json"
        aria-label="导入译文文件"
        hidden
        onChange={(e) => {
          void importFile(e.target.files?.[0], true);
          e.target.value = "";
        }}
      />
    </section>
  );
  return (
    <div lang="zh-CN" data-theme={theme} role={isExtension && !embedded ? "main" : undefined}
      className={isExtension ? "extension-shell" + (embedded ? " embedded-shell" : "") : "web-shell"}>
      {!isExtension && (
        <>
          <header className="site-header">
            <a className="brand" href="./">
              <span className="brand-icon">
                <ScanText size={23} aria-hidden="true" />
              </span>
              <strong>
                Caption<span>Lens</span>
              </strong>
            </a>
            <span className="header-divider" />
            <span className="header-caption">让每一句，都有收获。</span>
            <div className="header-right">
              <span className="version">PREVIEW 0.1</span>
              <button className="outline-button" aria-expanded={help}
                aria-controls={help ? id + "-settings" : undefined}
                onClick={event => toggleSettings(event.currentTarget)}>
                <Settings2 size={15} aria-hidden="true" />
                使用指南
              </button>
            </div>
          </header>
          <main className="workspace">
            <div className="workspace-heading">
              <div>
                <div className="eyebrow">
                  <span /> WATCH. UNDERSTAND. KEEP.
                </div>
                <h1>
                  把视频，变成<span>你的知识。</span>
                </h1>
                <p>跟着字幕看，带着理解学。让灵感不再一闪而过。</p>
              </div>
              <div className="privacy-tag">
                <span className="status-dot" />
                无需登录 · 数据保留在本地
              </div>
            </div>
            <div className="workspace-grid">
              <div className="video-column">
                <div className="video-card">
                  <div className="video-stage">
                    <video
                      ref={video}
                      aria-label="视频播放器"
                      src={videoUrl}
                      controls
                      playsInline
                      onTimeUpdate={syncVideo}
                      onPlay={syncVideo}
                      onPause={syncVideo}
                      onRateChange={syncVideo}
                      onLoadedMetadata={syncVideo}
                      onError={() =>
                        setError(
                          "视频无法播放，请尝试 Chrome 支持的 MP4 / WebM 文件。",
                        )
                      }
                    >
                      {videoUrl === "./demo.mp4" && (
                        <track
                          kind="subtitles"
                          label="English"
                          src="./demo.vtt"
                          srcLang="en"
                        />
                      )}
                    </video>
                    <div className="stage-label">
                      <span /> THE ATTENTION SERIES
                    </div>
                  </div>
                  <div className="video-info">
                    <span className="lesson-tag">微学习 · 01</span>
                    <h2>{title}</h2>
                    <p>给注意力留一点空间，让理解走得更远。</p>
                    <div className="video-meta">
                      <span className="author-avatar">CL</span>
                      <span>
                        <strong>CaptionLens Studio</strong>
                        <small>
                          {videoUrl === "./demo.mp4"
                            ? "原创演示 · 1 分 24 秒 · 无声"
                            : "本地视频 · " + clock(playback.duration)}
                        </small>
                      </span>
                      <button
                        className="outline-button"
                        onClick={() => mediaInput.current?.click()}
                      >
                        <Upload size={14} aria-hidden="true" />
                        打开本地视频
                      </button>
                    </div>
                  </div>
                </div>
                <div className="learning-tip">
                  <span className="tip-icon">
                    <Sparkles size={20} aria-hidden="true" />
                  </span>
                  <div>
                    <h3>从「看过」到「学会」</h3>
                    <p>
                      试着点击右侧的一句字幕，回到视频里再听一次。点亮星标，写下自己的理解。
                    </p>
                  </div>
                  <span className="tip-number">01 / 03</span>
                </div>
                <div className="feature-row">
                  <div>
                    <Languages size={17} aria-hidden="true" />
                    <span>
                      双语对照<small>让理解不止一种语言</small>
                    </span>
                  </div>
                  <div>
                    <Headphones size={17} aria-hidden="true" />
                    <span>
                      单句循环<small>按自己的节奏学习</small>
                    </span>
                  </div>
                  <div>
                    <BookOpen size={17} aria-hidden="true" />
                    <span>
                      随手记下<small>让好想法有处可归</small>
                    </span>
                  </div>
                </div>
                <p className="install-tip">
                  浏览器扩展：在 chrome://extensions 开启开发者模式，加载项目的
                  dist 文件夹。
                  <br />
                  本页是交互预览；扩展侧栏可连接网页中的真实视频。
                </p>
              </div>
              {panel}
            </div>
          </main>
          <footer className="site-footer">
            <span>CAPTIONLENS</span>
            <span>少一点分心，多一点理解。</span>
            <span>Made for curious minds.</span>
          </footer>
          <input
            ref={mediaInput}
            type="file"
            accept="video/*"
            aria-label="打开本地视频文件"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                clearLoop();
                setVideoUrl(URL.createObjectURL(file));
                setTitle(file.name);
                setDocKey("video:" + file.name + ":" + file.size);
                setCues([]);
                setTranslation([]);
                setTranslationId("");
                setBilingual(false);
                setQuery("");
                setError("");
                setToast("视频已打开，可以导入配套字幕");
              }
              e.target.value = "";
            }}
          />
        </>
      )}
      {isExtension && (
        <>
          <div className="extension-brand">
            <span className="brand-icon small">
              <ScanText size={23} aria-hidden="true" />
            </span>
            <strong>
              Caption<span>Lens</span>
            </strong>
            <div className="extension-controls">
              <span className="connection-status">
                <span className={"status-dot " + (!connected ? "idle" : "")} />
                {connected ? "已连接视频" : "等待视频"}
              </span>
              <button
                className="mode-button"
                disabled={!source}
                onClick={() => void send({ type: embedded ? "openSidePanel" : "openEmbedded", tabId: source?.tabId })
                  .then(() => { if (!embedded) setToast("已在视频页面打开字幕栏"); })
                  .catch((e) => setError(errorMessage(e)))}
              >
                {embedded ? "打开侧栏" : "页面内打开"}
              </button>
            </div>
            {embedded && (
              <button className="icon-button" aria-label="关闭页面字幕栏" title="关闭页面字幕栏" onClick={onClose}>
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>
          {panel}
        </>
      )}
      <div role="status" aria-atomic="true" className={toast ? "toast" : "sr-only"}>
        {toast && <Check size={15} aria-hidden="true" />}
        {toast}
      </div>
    </div>
  );
}
