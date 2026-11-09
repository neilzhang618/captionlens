import React from "react";
import { createRoot } from "react-dom/client";
import App from "../App";
import { readReadingTheme } from "../lib/useReadingTheme";

declare const __CAPTIONLENS_CSS__: string;

// Runs in Chrome's isolated world, automatically on supported video sites
// or after an explicit toolbar click on other sites.
// Shadow DOM prevents either site's CSS or our CSS from affecting the other.
const scope = window as unknown as {
  __captionLensEmbedded?: { refresh: () => void; close: () => void };
};
if (scope.__captionLensEmbedded) {
  scope.__captionLensEmbedded.refresh();
} else {
  // An extension reload can leave a disconnected previous runtime's DOM behind.
  document.getElementById("captionlens-embedded")?.remove();
  const host = document.createElement("div");
  host.id = "captionlens-embedded";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = __CAPTIONLENS_CSS__ + `
    :host { all: initial; display: block; min-width: 0; width: 100%;
      margin: 0 0 12px; color: #33343d; font: 14px/1.5 "Microsoft YaHei", sans-serif;
      text-align: left; color-scheme: light; }
  `;
  const container = document.createElement("div");
  shadow.append(style, container);
  const root = createRoot(container);
  let returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  shadow.addEventListener("focusin", (event) => {
    const previous = (event as FocusEvent).relatedTarget;
    if (previous instanceof HTMLElement && previous !== host && !shadow.contains(previous)) returnFocus = previous;
  });
  let generation = 0;
  let renderPending = false;

  function mount() {
    const bili = /(^|\.)bilibili\.com$/.test(location.hostname);
    const youtube = /(^|\.)youtube\.com$/.test(location.hostname);
    // Bilibili hydrates server-rendered markup after document_idle. Inserting
    // our panel before Vue takes over invalidates hydration and can mount its
    // header twice, clearing the navigation. Wait for Vue to remove this marker.
    if (bili && document.querySelector('#app[data-server-rendered="true"]')) return;
    // Bilibili's right column, below the author and above the danmaku list.
    // Other extensions' widgets are left intact.
    const anchor = bili
      ? document.querySelector("#danmukuBox") ?? document.querySelector(".right-container-inner")
      : youtube ? document.querySelector("#secondary-inner") ?? document.querySelector("#secondary") : null;
    if (anchor) {
      host.style.maxWidth = "none";
      if (host.parentElement !== anchor) anchor.prepend(host);
    }
    else if (!host.isConnected) {
      // Generic sites may not have a sidebar; keep the player unobstructed.
      host.style.maxWidth = "480px";
      const video = document.querySelector("video");
      if (video) video.insertAdjacentElement("afterend", host);
      else document.body.prepend(host);
    }
    if (renderPending && host.isConnected) {
      renderPending = false;
      const current = ++generation;
      void readReadingTheme().catch(() => "light" as const).then(initialTheme => {
        // A refresh or close can supersede an in-flight preference read.
        if (current !== generation) return;
        root.render(<App key={current} initialTheme={initialTheme} embedded onClose={close} />);
      });
    }
  }
  const observer = new MutationObserver(mount);
  function close() {
    generation++;
    renderPending = false;
    const hadFocus = document.activeElement === host;
    observer.disconnect();
    root.unmount();
    host.remove();
    delete scope.__captionLensEmbedded;
    if (hadFocus) {
      const target = returnFocus?.isConnected && returnFocus !== document.body
        ? returnFocus : document.querySelector<HTMLVideoElement>("video[controls]");
      target?.focus({ preventScroll: true });
    }
  }
  function refresh() {
    renderPending = true;
    mount();
  }
  scope.__captionLensEmbedded = { refresh, close };
  refresh();
  observer.observe(document.documentElement, {
    childList: true, subtree: true,
    attributes: true, attributeFilter: ["data-server-rendered"],
  });
}
