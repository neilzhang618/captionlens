import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { Moon, Sun } from "lucide-react";
import { isExtension } from "../lib/bridge";
import { useReadingTheme, type ReadingTheme } from "../lib/useReadingTheme";

const ThemeContext = createContext<ReturnType<typeof useReadingTheme> | null>(null);

// Keep theme state below App: changing the palette should not render every
// caption, bookmark and summary again. Only the shell and toggle consume it.
export function ReadingThemeShell({ children, embedded, initialTheme, onError }: {
  children: ReactNode;
  embedded: boolean;
  initialTheme: ReadingTheme;
  onError: (message: string) => void;
}) {
  const preference = useReadingTheme(onError, initialTheme);
  const { theme } = preference;
  const shell = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (embedded) return;
    const root = document.documentElement;
    const previous = root.getAttribute("data-captionlens-theme");
    return () => {
      if (previous === null) root.removeAttribute("data-captionlens-theme");
      else root.setAttribute("data-captionlens-theme", previous);
    };
  }, [embedded]);

  useLayoutEffect(() => {
    if (!embedded) document.documentElement.setAttribute("data-captionlens-theme", theme);
    const root = shell.current;
    if (!root) return;
    // A long transcript can otherwise start thousands of color transitions.
    // Apply the palette in one paint, then restore normal hover/follow effects.
    root.setAttribute("data-theme-changing", "");
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => root.removeAttribute("data-theme-changing"));
    });
    return () => {
      cancelAnimationFrame(frame);
      root.removeAttribute("data-theme-changing");
    };
  }, [embedded, theme]);

  return <ThemeContext.Provider value={preference}>
    <div ref={shell} lang="zh-CN" data-theme={theme} role={isExtension && !embedded ? "main" : undefined}
      className={isExtension ? "extension-shell" + (embedded ? " embedded-shell" : "") : "web-shell"}>
      {children}
    </div>
  </ThemeContext.Provider>;
}

export function ReadingThemeToggle() {
  const preference = useContext(ThemeContext);
  if (!preference) throw new Error("ReadingThemeToggle requires ReadingThemeShell");
  const { theme, toggleTheme } = preference;
  return <button className="icon-button theme-toggle" aria-label="暗色模式"
    aria-pressed={theme === "dark"} title={theme === "dark" ? "切换到亮色模式" : "切换到暗色模式"}
    onClick={toggleTheme}>
    {theme === "dark" ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
  </button>;
}
