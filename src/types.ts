export type Cue = { start: number; end: number; text: string };
export type Track = {
  id: string;
  label: string;
  language: string;
  kind: "native" | "youtube" | "bilibili";
  index?: number;
  url?: string;
  cues?: Cue[];
};
export type VideoSource = {
  tabId: number;
  frameId: number;
  index: number;
  pageUrl: string;
  title: string;
  duration: number;
  tracks: Track[];
  pending?: boolean;
  mediaIdentity?: string;
};
export type Playback = {
  time: number;
  duration: number;
  paused: boolean;
  rate: number;
  loop?: { owner: string; start: number; end: number } | null;
};
export type Control = {
  kind: "state" | "seek" | "toggle" | "rate" | "loop";
  value?: number;
  end?: number;
  owner?: string;
  play?: boolean;
};
export type Bookmark = { start: number; text: string; note: string };
export type BookmarkOperation =
  | { kind: "add"; item: Bookmark }
  | { kind: "remove"; start: number; text: string }
  | { kind: "note"; start: number; text: string; note: string };
export type BookmarkRecord = { revision: number; items: Bookmark[]; operationId?: string; recentOperations?: string[] };
