import { describe, expect, it } from "vitest";
import { bookmarkStorageKey, createBookmarkStore, documentKey, migrateBookmarks } from "../src/lib/bookmarks";
import type { BookmarkRecord } from "../src/types";
const source = { pageUrl: "https://www.bilibili.com/video/BVtest/?spm_id_from=first&vd_source=tracking", frameId: 0, index: 0 };
const key = documentKey(source);
const alpha = { start: 0, text: "Alpha", note: "" };
const beta = { start: 2, text: "Beta", note: "" };
function fixture(initial: Record<string, unknown> = {}) {
  const data = structuredClone(initial);
  const run = createBookmarkStore({
    get: async k => structuredClone(data[k]) as BookmarkRecord | undefined,
    all: async () => structuredClone(data),
    set: async (k, record) => { await Promise.resolve(); data[k] = structuredClone(record); },
  });
  return { data, run };
}
describe("笔记身份与并发", () => {
  it("追踪参数和入口域名不影响同一视频，分 P 仍隔离", () => {
    expect(documentKey({ ...source, pageUrl: "https://bilibili.com/video/BVtest/?p=1" })).toBe(key);
    expect(documentKey({ ...source, pageUrl: source.pageUrl + "&p=2" })).not.toBe(key);
    expect(documentKey({ ...source, pageUrl: "https://m.youtube.com/watch?v=abc&t=12" }))
      .toBe(documentKey({ ...source, pageUrl: "https://www.youtube.com/watch?v=abc&list=xyz" }));
  });
  it("合并各旧入口的笔记，保留冲突笔记和旧值备份，删除后不再次迁入", async () => {
    const originalKey = "bookmarks:" + source.pageUrl + "#0:0";
    const original = [alpha, { ...beta, note: "first" }];
    const { run, data } = fixture({ [originalKey]: original, "bookmarks:https://www.bilibili.com/video/BVtest/#0:0": [{ ...beta, note: "second" }] });
    expect((await run(key)).items).toEqual([alpha, { ...beta, note: "first\n\nsecond" }]);
    expect(data[originalKey]).toEqual(original);
    await run(key, { kind: "remove", ...beta }, "remove");
    expect((await run(key)).items).toEqual([alpha]);
  });
  it("两个面板并发添加、编辑不同笔记均不会丢失", async () => {
    const { run } = fixture();
    const records = await Promise.all([
      run(key, { kind: "add", item: alpha }, "A"),
      run(key, { kind: "add", item: beta }, "B"),
      run(key, { kind: "note", ...alpha, note: "edited" }, "C"),
    ]);
    expect(records.map(r => r.revision)).toEqual([1, 2, 3]);
    expect((await run(key)).items).toEqual([{ ...alpha, note: "edited" }, beta]);
  });
  it("重复添加不覆盖已有笔记，延迟编辑不复活已删除的笔记", async () => {
    const { run } = fixture();
    await run(key, { kind: "add", item: { ...alpha, note: "saved" } });
    await run(key, { kind: "add", item: alpha });
    expect((await run(key)).items[0].note).toBe("saved");
    await run(key, { kind: "remove", ...alpha });
    await run(key, { kind: "note", ...alpha, note: "late edit" });
    expect((await run(key)).items).toEqual([]);
  });
  it("重放已完成的保存操作不会覆盖较新的内容", async () => {
    const { run } = fixture();
    await run(key, { kind: "add", item: alpha }, "add");
    const old = { kind: "note", ...alpha, note: "old" } as const;
    await run(key, old, "old");
    await run(key, { kind: "note", ...alpha, note: "new" }, "new");
    expect((await run(key, old, "old")).items[0].note).toBe("new");
  });
  it("损坏的旧数据不进入新记录", () => {
    expect(migrateBookmarks(key, { ["bookmarks:" + source.pageUrl + "#0:0"]: [{ start: "bad", text: "x", note: "" }] }).items).toEqual([]);
    expect(bookmarkStorageKey(key)).toBe("notes:v2:" + key);
  });
});
