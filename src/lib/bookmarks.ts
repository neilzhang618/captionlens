import type { Bookmark, BookmarkOperation, BookmarkRecord, VideoSource } from "../types";

export function documentKey(source: Pick<VideoSource, "pageUrl" | "frameId" | "index">): string {
  const url = new URL(source.pageUrl);
  const suffix = "#" + source.frameId + ":" + source.index;
  if (["www.bilibili.com", "bilibili.com"].includes(url.hostname)) {
    const id = url.pathname.match(/^\/video\/(BV\w+|av\d+)/)?.[1];
    if (id) return "bilibili:" + id + ":p" + (Number(url.searchParams.get("p")) || 1) + suffix;
  }
  if (["www.youtube.com", "m.youtube.com", "youtube.com"].includes(url.hostname)) {
    const id = url.searchParams.get("v") ?? url.pathname.match(/^\/(?:embed|shorts)\/([^/]+)/)?.[1];
    if (id) return "youtube:" + id + suffix;
  }
  return source.pageUrl + suffix;
}

export function canonicalLegacyKey(key: string): string {
  const match = key.match(/^(https?:\/\/.*)#(\d+):(\d+)$/);
  if (!match) return key;
  try { return documentKey({ pageUrl: match[1], frameId: Number(match[2]), index: Number(match[3]) }); }
  catch { return key; }
}

export function bookmarkStorageKey(key: string): string { return "notes:v2:" + key; }

export function migrateBookmarks(key: string, values: Record<string, unknown>): BookmarkRecord {
  const items: Bookmark[] = [];
  for (const [storedKey, value] of Object.entries(values)) {
    if (!storedKey.startsWith("bookmarks:") || canonicalLegacyKey(storedKey.slice(10)) !== key || !Array.isArray(value)) continue;
    for (const row of value) {
      if (!row || !Number.isFinite(row.start) || row.start < 0 || typeof row.text !== "string" || typeof row.note !== "string") continue;
      const existing = items.find(item => item.start === row.start && item.text === row.text);
      if (!existing) items.push({ start: row.start, text: row.text, note: row.note });
      else if (row.note && existing.note !== row.note)
        existing.note = [existing.note, row.note].filter(Boolean).join("\n\n");
    }
  }
  return { revision: 0, items: items.sort((a, b) => a.start - b.start) };
}

export function applyBookmarkOperation(items: Bookmark[], operation: BookmarkOperation): Bookmark[] {
  const target = operation.kind === "add" ? operation.item : operation;
  if (!Number.isFinite(target.start) || target.start < 0 || typeof target.text !== "string") throw new Error("无效的笔记。");
  const matches = (item: Bookmark) => item.start === target.start && item.text === target.text;
  if (operation.kind === "remove") return items.filter(item => !matches(item));
  if (operation.kind === "note") {
    if (typeof operation.note !== "string") throw new Error("无效的笔记内容。");
    // A delayed edit cannot resurrect a bookmark another panel has deleted.
    return items.map(item => matches(item) ? { ...item, note: operation.note } : item);
  }
  if (operation.kind !== "add" || typeof operation.item.note !== "string") throw new Error("无效的笔记操作。");
  return items.some(matches) ? items : [...items, operation.item].sort((a, b) => a.start - b.start);
}

type Store = { get: (key: string) => Promise<BookmarkRecord | undefined>; all: () => Promise<Record<string, unknown>>; set: (key: string, record: BookmarkRecord) => Promise<void> };
export function createBookmarkStore(store: Store) {
  const queues = new Map<string, Promise<unknown>>();
  return (key: string, operation?: BookmarkOperation, operationId?: string): Promise<BookmarkRecord> => {
    if (!key || key.length > 4096) return Promise.reject(new Error("无效的笔记文档。"));
    const task = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const storageKey = bookmarkStorageKey(key);
      let record = await store.get(storageKey);
      if (!record) {
        record = migrateBookmarks(key, await store.all());
        // Keep legacy values as a backup; the v2 record marks migration complete.
        await store.set(storageKey, record);
      }
      if (operation) {
        if (operationId && record.recentOperations?.includes(operationId)) return { ...record, operationId };
        record = { revision: record.revision + 1, items: applyBookmarkOperation(record.items, operation), operationId,
          recentOperations: operationId ? [...(record.recentOperations ?? []), operationId].slice(-128) : record.recentOperations };
        await store.set(storageKey, record);
      }
      return record;
    });
    queues.set(key, task);
    const clean = () => { if (queues.get(key) === task) queues.delete(key); };
    void task.then(clean, clean);
    return task;
  };
}
