import { useEffect, useRef, useState } from "react";
import type { BookmarkOperation, BookmarkRecord } from "../types";
import { applyBookmarkOperation, bookmarkStorageKey, createBookmarkStore } from "./bookmarks";
import { isExtension, send } from "./bridge";
import { randomId } from "./id";

const localStore = createBookmarkStore({
  get: async key => JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined,
  all: async () => Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith("bookmarks:")).map(key => {
    try { return [key, JSON.parse(localStorage.getItem(key) ?? "null")]; } catch { return [key, null]; }
  })),
  set: async (key, value) => { localStorage.setItem(key, JSON.stringify(value)); },
});

let localOrder = 0;
async function request(key: string, operation?: BookmarkOperation, operationId?: string): Promise<BookmarkRecord> {
  if (isExtension) return send({ type: "bookmarks", key, operation, operationId });
  // Persist the intent synchronously: navigation can destroy a waiting Web Lock.
  // Replaying the outbox under a lock is safe because operation IDs deduplicate.
  if (operation && operationId) localStorage.setItem("notes:outbox:" + operationId,
    JSON.stringify({ key, operation, operationId, at: Date.now(), order: ++localOrder }));
  return navigator.locks.request("captionlens-notes:" + key, async () => {
    const pending = Object.keys(localStorage).filter(k => k.startsWith("notes:outbox:"))
      .map(k => ({ storageKey: k, ...JSON.parse(localStorage.getItem(k)!) }))
      .filter(item => item.key === key)
      .sort((a, b) => a.at - b.at || a.order - b.order || a.operationId.localeCompare(b.operationId));
    for (const item of pending) {
      await localStore(key, item.operation, item.operationId);
      localStorage.removeItem(item.storageKey);
    }
    return { ...await localStore(key), ...(operationId ? { operationId } : {}) };
  });
}

export function useBookmarks(key: string, onError: (message: string) => void) {
  const [view, setView] = useState<{ key: string; items: BookmarkRecord["items"]; ready: boolean }>({ key, items: [], ready: false });
  const session = useRef<{ key: string; base: BookmarkRecord; pending: { id: string; operation: BookmarkOperation }[]; live: boolean; accept: (record: BookmarkRecord) => void } | null>(null);
  useEffect(() => {
    const current = { key, base: { revision: -1, items: [] } as BookmarkRecord, pending: [] as { id: string; operation: BookmarkOperation }[], live: true, accept: (_record: BookmarkRecord) => {} };
    const render = () => setView({ key, ready: current.base.revision >= 0, items: current.pending.reduce((items, item) => applyBookmarkOperation(items, item.operation), current.base.items) });
    current.accept = record => {
      if (!current.live) return;
      current.pending = current.pending.filter(item => item.id !== record.operationId);
      if (record.revision >= current.base.revision) current.base = record;
      render();
    };
    session.current = current;
    render();
    const storageKey = bookmarkStorageKey(key);
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && changes[storageKey]?.newValue) current.accept(changes[storageKey].newValue);
    };
    const localChanged = (event: StorageEvent) => {
      if (event.key === storageKey && event.newValue) current.accept(JSON.parse(event.newValue));
    };
    if (isExtension) chrome.storage.onChanged.addListener(changed);
    else window.addEventListener("storage", localChanged);
    void request(key).then(current.accept).catch(error => { if (current.live) onError(String(error.message ?? error)); });
    return () => {
      current.live = false;
      if (isExtension) chrome.storage.onChanged.removeListener(changed);
      else window.removeEventListener("storage", localChanged);
    };
  }, [key, onError]);

  function mutate(operation: BookmarkOperation) {
    const current = session.current;
    if (!current?.live || current.key !== key || current.base.revision < 0) return;
    const id = randomId();
    current.pending.push({ id, operation });
    current.accept(current.base);
    void request(key, operation, id).then(current.accept).catch(error => {
      if (!current.live) return;
      current.pending = current.pending.filter(item => item.id !== id);
      current.accept(current.base);
      onError(String(error.message ?? error));
    });
  }
  return { bookmarks: view.key === key ? view.items : [], ready: view.key === key && view.ready, mutate };
}
