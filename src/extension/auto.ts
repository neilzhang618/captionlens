import { isAutoVideoPage } from "../lib/sites";

// Small, site-scoped bootstrap. The React bundle is loaded only on video pages.
const scope = window as unknown as {
  __captionLensEmbedded?: { refresh: () => void; close: () => void };
};
let observedUrl = location.href;
let activatedUrl = "";
let retryAfter = 0;
async function check() {
  const pageUrl = location.href;
  if (pageUrl !== observedUrl) {
    scope.__captionLensEmbedded?.close();
    observedUrl = pageUrl;
    activatedUrl = "";
    retryAfter = 0;
  }
  if (!isAutoVideoPage(pageUrl)) {
    // A user may explicitly open the panel on /embed, /shorts or other routes.
    // Only navigation above disposes an existing panel, not this idle check.
    return;
  }
  if (activatedUrl === pageUrl || Date.now() < retryAfter || !document.querySelector("video")) return;
  // Closing a panel suppresses it for this video; navigation enables it again.
  activatedUrl = pageUrl;
  if (scope.__captionLensEmbedded) return;
  try {
    const reply = await chrome.runtime.sendMessage({ type: "autoActivate", pageUrl });
    if (!reply?.ok) throw new Error("Activation failed");
  } catch {
    if (!chrome.runtime?.id) clearInterval(timer);
    else if (location.href === pageUrl) {
      activatedUrl = "";
      retryAfter = Date.now() + 3000;
    }
  }
}
const timer = setInterval(() => void check(), 500);
void check();
