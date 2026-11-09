import { createContext, memo, useContext, useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { clock } from "../lib/captions";
import { resolveSummaryLink } from "../lib/summary-links";

type PlaybackContext = { videoUrl?: string; maxTime: number; enabled: boolean; onSeek: (time: number) => void };
const Playback = createContext<PlaybackContext>({ maxTime: 0, enabled: false, onSeek: () => {} });
const components: Components = {
  a: function SummaryLink({ href, children }) {
    const playback = useContext(Playback);
    const link = resolveSummaryLink(href, playback.videoUrl, playback.maxTime);
    if (link.kind === "invalid") return <span>{children}</span>;
    if (link.kind === "external") return <a href={link.href} target="_blank" rel="noopener noreferrer">{children}</a>;
    return <a className="summary-time-link" href={playback.enabled ? href : undefined}
      role="link" aria-disabled={!playback.enabled || undefined} tabIndex={playback.enabled ? undefined : -1}
      title={"从 " + clock(link.time) + " 播放"}
      onClick={event => { event.preventDefault(); if (playback.enabled) playback.onSeek(link.time); }}
      onAuxClick={event => event.preventDefault()}>{children}</a>;
  },
  // Summaries are text. Do not fetch model-supplied image/tracking URLs.
  img: ({ alt }) => <span>{alt}</span>,
};

// Player updates change the context consumed by links, not the document AST.
// Parsing long, unchanged Markdown on every playback poll stalls the UI.
const MarkdownDocument = memo(function MarkdownDocument({ markdown }: { markdown: string }) {
  return <div className="summary-markdown"><Markdown remarkPlugins={[remarkGfm]} skipHtml components={components}>{markdown}</Markdown></div>;
});

export function SummaryMarkdown({ markdown, ...playback }: PlaybackContext & { markdown: string }) {
  const value = useMemo(() => playback, [playback.videoUrl, playback.maxTime, playback.enabled, playback.onSeek]);
  return <Playback.Provider value={value}>
    <MarkdownDocument markdown={markdown} />
  </Playback.Provider>;
}
