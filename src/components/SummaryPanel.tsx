import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, Play, RefreshCw, Settings2, Sparkles } from "lucide-react";
import type { Cue } from "../types";
import { clock } from "../lib/captions";
import { isExtension, send } from "../lib/bridge";
import type { SummaryRecord } from "../lib/summary";

type Props = {
  document: string;
  title: string;
  cues: Cue[];
  visible: boolean;
  connected: boolean;
  busy: boolean;
  trustedActionsOnly?: boolean;
  onSeek: (index: number) => void;
  onSettings: () => void;
};

export function SummaryPanel({ document, title, cues, visible, connected, busy, trustedActionsOnly = false, onSeek, onSettings }: Props) {
  const input = useMemo(() => ({ document, title, cues }), [document, title, cues]);
  const [state, setState] = useState<{ input: typeof input; record?: SummaryRecord; loading: boolean; error: string; readError: string }>({ input, loading: true, error: "", readError: "" });
  const session = useRef<{ input: typeof input; key: string; live: boolean; pending: boolean; revision: number } | null>(null);
  const autoAttempted = useRef(new Set<string>());
  const currentState = state.input === input ? state : { loading: true, error: "", readError: "", record: undefined };
  const record = currentState.record;
  const running = record?.status === "running";
  const [acting, setActing] = useState(false);

  useEffect(() => {
    const current = { input, key: "", live: true, pending: false, revision: 0 };
    session.current = current;
    setActing(false);
    // Keep an already rendered summary when changing tabs so App can restore
    // its scroll position synchronously, before the cache read finishes.
    setState(previous => previous.input === input ? previous : { input, loading: !!cues.length && isExtension, error: "", readError: "" });
    if (!visible || busy || !cues.length || !isExtension) return () => { current.live = false; };
    const read = async () => {
      if (!current.live || current.pending) return;
      current.pending = true;
      const revision = current.revision;
      let operation: "read" | "start" = "read";
      try {
        let next: SummaryRecord | undefined;
        if (!current.key) {
          const prepared = await send<{ key: string; record?: SummaryRecord }>({ type: "summaryPrepare", input });
          current.key = prepared.key;
          next = prepared.record;
          if (current.live && revision === current.revision && !next && !autoAttempted.current.has(current.key)) {
            autoAttempted.current.add(current.key);
            if (autoAttempted.current.size > 20) autoAttempted.current.delete(autoAttempted.current.values().next().value!);
            operation = "start";
            next = await send<SummaryRecord>({ type: "summaryStart", input });
            autoAttempted.current.delete(current.key);
          }
        } else next = await send<SummaryRecord | undefined>({ type: "summaryRead", key: current.key });
        if (current.live && revision === current.revision) setState(previous => {
          const changed = next?.key !== previous.record?.key || next?.updatedAt !== previous.record?.updatedAt || next?.status !== previous.record?.status;
          return { input, record: next, loading: false, error: changed ? "" : previous.error, readError: "" };
        });
      } catch (error) {
        if (current.live && revision === current.revision) setState(previous => ({ ...previous, input, loading: false,
          [operation === "read" ? "readError" : "error"]: error instanceof Error ? error.message : "无法读取总结，请重试。" }));
      } finally { if (revision === current.revision) current.pending = false; }
    };
    void read();
    // Visible panels also pick up work started in another panel for this video.
    const timer = visible ? setInterval(() => void read(), 1500) : undefined;
    return () => { current.live = false; clearInterval(timer); };
  }, [input, visible, cues.length, busy]);

  async function act(cancel = false) {
    const current = session.current;
    if (!current?.live || current.input !== input || acting) return;
    current.revision++;
    current.pending = true;
    setActing(true);
    setState(previous => ({ ...previous, error: "", readError: "" }));
    try {
      const next = await send<SummaryRecord | undefined>(cancel
        ? { type: "summaryCancel", key: record?.key || current.key }
        : { type: "summaryStart", input, regenerate: !!record });
      if (!cancel && next) autoAttempted.current.delete(next.key);
      if (current.live) {
        if (next) current.key = next.key;
        setState({ input, record: next, loading: false, error: "", readError: "" });
      }
    } catch (error) {
      if (current.live) setState(previous => ({ ...previous, error: error instanceof Error ? error.message : "生成失败，请重试。" }));
    } finally {
      if (current.live) { current.pending = false; setActing(false); }
    }
  }

  const message = currentState.error || currentState.readError || (record?.status === "error" ? record.message : "");
  const trusted = (event: React.MouseEvent) => !trustedActionsOnly || event.isTrusted;
  if (!visible) return null;
  return <section className="summary-panel" aria-label="视频总结">
    <div className="summary-toolbar">
      <button className="pill" onClick={onSettings}><Settings2 size={14} aria-hidden="true" />AI 连接设置</button>
      {record?.summary && !running && <button className="pill" disabled={busy || acting || currentState.loading} onClick={event => { if (trusted(event)) void act(); }}>
        <RefreshCw size={14} aria-hidden="true" />重新生成
      </button>}
    </div>
    {!record?.summary && !running && <div className="empty summary-empty">
      <Sparkles size={32} aria-hidden="true" />
      <h3>把视频整理成清晰的要点</h3>
      <p>{!isExtension ? "请在扩展中配置 AI 连接并生成总结。" : !cues.length ? "先读取或导入字幕，再生成总结。" : "首次打开此页会自动总结，点击关键点即可跳转播放。"}</p>
      {isExtension && <button className="primary-button" disabled={!cues.length || busy || acting || currentState.loading} onClick={event => { if (trusted(event)) void act(); }}>
        <Sparkles size={15} aria-hidden="true" />{acting ? "正在提交…" : currentState.loading ? "读取总结…" : "生成总结"}
      </button>}
    </div>}
    <div role="status" aria-live="polite" className="summary-status">
      {running && <><LoaderCircle className="spinning" size={18} aria-hidden="true" /><span>正在生成 AI 总结…</span>
        <button className="text-button" disabled={acting} onClick={event => { if (trusted(event)) void act(true); }}>停止生成</button></>}
    </div>
    {message && <p className="summary-error" role="alert">{message}</p>}
    {record?.summary && <>
      <p className="summary-meta">{record.summaryModel ?? record.model}{running || record.status === "error" ? " · 显示上次总结" : " · 已保存在本机"}</p>
      <h3 className="summary-heading">内容概览</h3>
      <p className="summary-overview">{record.summary.overview}</p>
      <h3 className="summary-heading">关键要点</h3>
      <ol className="summary-points">
        {record.summary.points.map((point, index) => {
          const cue = cues[point.cueIndex];
          if (!cue) return null;
          return <li key={index}><button className="summary-point" disabled={!connected || busy}
            title={"从 " + clock(cue.start) + " 播放"} onClick={() => onSeek(point.cueIndex)}>
            <span className="summary-point-top"><span className="summary-time"><Play size={12} aria-hidden="true" />{clock(cue.start)}</span><strong>{point.title}</strong></span>
            <span className="summary-detail">{point.detail}</span>
          </button></li>;
        })}
      </ol>
    </>}
    <p className="summary-disclosure">首次打开「AI总结」时发送标题与字幕，已有总结直接复用。本机保留最近使用的 20 份总结。</p>
  </section>;
}
