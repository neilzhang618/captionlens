import type { Transcription } from "./transcribe";

let database: Promise<IDBDatabase> | undefined;
function open() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("captionlens-transcripts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("transcripts", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = undefined; reject(new Error("无法打开字幕缓存。")); };
  });
}
export async function getTranscription(key: string): Promise<Transcription | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction("transcripts").objectStore("transcripts").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("无法读取字幕缓存。"));
  });
}
export async function putTranscription(record: Transcription) {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("transcripts", "readwrite");
    tx.objectStore("transcripts").put(record);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(new Error("字幕缓存保存失败，请检查磁盘空间。"));
  });
}
