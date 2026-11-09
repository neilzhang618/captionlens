import type { SummaryRecord } from "./summary";

let database: Promise<IDBDatabase> | undefined;
export const summaryCacheLimit = 20;
let lastAccess = 0;
type CachedSummary = SummaryRecord & { accessedAt?: number };
const nextAccess = () => lastAccess = Math.max(Date.now(), lastAccess + 1);
function evict(store: IDBObjectStore, records: CachedSummary[]) {
  const cached = records.filter(item => item.status !== "running")
    .sort((a, b) => (b.accessedAt ?? b.updatedAt) - (a.accessedAt ?? a.updatedAt));
  for (const item of cached.slice(summaryCacheLimit)) store.delete(item.key);
}
function open() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("captionlens-summaries", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("summaries", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = undefined; reject(new Error("无法打开总结缓存。")); };
  });
}
export async function getSummary(key: string, touch = false): Promise<SummaryRecord | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("summaries", touch ? "readwrite" : "readonly");
    const store = tx.objectStore("summaries");
    const request = store.get(key);
    let result: CachedSummary | undefined;
    request.onsuccess = () => {
      result = request.result;
      if (touch && result) store.put({ ...result, accessedAt: nextAccess() });
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(new Error("无法读取总结缓存。"));
  });
}
export async function putSummary(record: SummaryRecord) {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("summaries", "readwrite");
    const store = tx.objectStore("summaries");
    store.put({ ...record, accessedAt: nextAccess() });
    const all = store.getAll();
    all.onsuccess = () => {
      // Active tasks are never evicted. Terminal entries are a persistent LRU;
      // background status polling does not count as a user access.
      evict(store, all.result);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(new Error("总结缓存保存失败，请检查磁盘空间。"));
  });
}

// Called once by each new offscreen instance, before accepting any new jobs.
// No task from a previous instance is still live; retaining its "running"
// exemption would let interrupted requests accumulate outside the LRU limit.
export async function recoverInterruptedSummaries() {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("summaries", "readwrite");
    const store = tx.objectStore("summaries");
    const all = store.getAll();
    all.onsuccess = () => {
      const records = (all.result as CachedSummary[]).map(record => {
        if (record.status !== "running") return record;
        const interrupted: CachedSummary = { ...record, status: "error", updatedAt: Date.now(),
          message: "上次总结已中断，请手动重新生成。" };
        store.put(interrupted);
        return interrupted;
      });
      evict(store, records);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(new Error("无法恢复总结缓存，请重新打开扩展。"));
  });
}
