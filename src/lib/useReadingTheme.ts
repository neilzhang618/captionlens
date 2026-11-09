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
  const version = useRef(0);

  useEffect(() => {
    let live = true;
    const apply = (value: unknown) => {
      if (live) setTheme(normalize(value));
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "local" || !(preferenceKey in changes)) return;
      version.current++;
      apply(changes[preferenceKey].newValue);
    };
    const storage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage || (event.key !== preferenceKey && event.key !== null)) return;
      version.current++;
      try { apply(JSON.parse(event.newValue ?? "null")); } catch { apply("light"); }
    };
    if (isExtension) chrome.storage.onChanged.addListener(changed);
    else window.addEventListener("storage", storage);
    // A user click or a newer preference must win over the initial async read.
    const initialVersion = version.current;
    void readReadingTheme().then(value => {
      if (version.current === initialVersion) apply(value);
    }).catch(() => {
      if (live) onError("读取主题偏好失败，可以重新切换主题。");
    });
    return () => {
      live = false;
      if (isExtension) chrome.storage.onChanged.removeListener(changed);
      else window.removeEventListener("storage", storage);
    };
  }, [onError]);

  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    version.current++;
    setTheme(next);
    void writeLocal(preferenceKey, next).catch(() => {
      onError("主题已切换，但保存偏好失败，请重试。");
    });
  }

  return { theme, toggleTheme };
}
