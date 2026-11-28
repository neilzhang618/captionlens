import { useEffect, useRef, useState } from "react";
import { isExtension, readLocal, writeLocal } from "./bridge";

export type ReadingTheme = "light" | "dark";
const preferenceKey = "readingTheme";
const normalize = (value: unknown): ReadingTheme => value === "dark" ? "dark" : "light";

export async function readReadingTheme(): Promise<ReadingTheme> {
  return normalize(await readLocal<unknown>(preferenceKey, "light"));
}

export function useReadingTheme(onError: (message: string) => void, initialTheme: ReadingTheme = "light") {
  const [theme, setTheme] = useState<ReadingTheme>(initialTheme);
  const currentTheme = useRef(initialTheme);
  const version = useRef(0);
  const saves = useRef(Promise.resolve());
  const pendingSaves = useRef(0);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let live = true;
    const apply = (value: unknown) => {
      if (!live) return;
      currentTheme.current = normalize(value);
      setTheme(currentTheme.current);
    };
    const sync = () => {
      const request = ++version.current;
      // Local clicks update immediately. Do not let an older storage echo
      // override a newer choice whose write is still queued.
      if (pendingSaves.current) return;
      void readReadingTheme().then(value => {
        if (version.current === request && !pendingSaves.current) apply(value);
      }).catch(() => {
        if (live) onError("读取主题偏好失败，可以重新切换主题。");
      });
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "local" || !(preferenceKey in changes)) return;
      // Notifications can arrive late; read the current preference instead of
      // replaying an obsolete event value in this or another panel.
      sync();
    };
    const storage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage || (event.key !== preferenceKey && event.key !== null)) return;
      sync();
    };
    if (isExtension) chrome.storage.onChanged.addListener(changed);
    else window.addEventListener("storage", storage);
    refresh.current = sync;
    sync();
    return () => {
      live = false;
      refresh.current = () => {};
      if (isExtension) chrome.storage.onChanged.removeListener(changed);
      else window.removeEventListener("storage", storage);
    };
  }, [onError]);

  function toggleTheme() {
    const next = currentTheme.current === "light" ? "dark" : "light";
    currentTheme.current = next;
    version.current++;
    setTheme(next);
    pendingSaves.current++;
    const save = saves.current.then(() => writeLocal(preferenceKey, next));
    saves.current = save.catch(() => {});
    void save.then(() => {
      pendingSaves.current--;
      if (!pendingSaves.current) refresh.current();
    }, () => {
      pendingSaves.current--;
      onError("主题已切换，但保存偏好失败，请重试。");
    });
  }

  return { theme, toggleTheme };
}
