// Entry point for popup/full/options/web pages.
// UI implementation lives under src/ui/popup.

import { getRuntimeKind } from "./platform/runtime.js";

function isFramedWebContext() {
  try {
    return typeof window !== "undefined" && Boolean(window.top) && window.top !== window.self;
  } catch {
    return true;
  }
}

function renderFramedWebNotice() {
  const pill = document.getElementById("network-pill");
  if (pill) pill.hidden = true;
  const host = document.getElementById("app") ?? document.body;
  if (!host) return;
  const notice = document.createElement("div");
  notice.className = "callout warn";
  notice.setAttribute("role", "alert");
  const title = document.createElement("div");
  title.className = "callout-title";
  title.textContent = "Open Dusk Wallet in its own tab";
  const body = document.createElement("div");
  body.className = "muted";
  body.textContent = "Dusk Wallet cannot run inside an embedded frame. Open it directly in its own browser tab.";
  notice.append(title, body);
  host.replaceChildren(notice);
}

if (getRuntimeKind() === "web" && isFramedWebContext()) {
  renderFramedWebNotice();
} else {
  if (getRuntimeKind() === "web" && typeof window !== "undefined") {
    // Recover once when a fresh Cloudflare deploy replaces old hashed lazy chunks
    // while a tab stays open; sessionStorage guards against offline reload loops.
    const PRELOAD_RELOAD_KEY = "dusk_web_preload_reloaded";
    window.addEventListener("vite:preloadError", (event) => {
      try {
        const at = window.location.pathname;
        if (window.sessionStorage.getItem(PRELOAD_RELOAD_KEY) === at) return;
        window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, at);
      } catch {
        return;
      }
      event.preventDefault();
      window.location.reload();
    });
  }
  // Dynamically load the wallet UI only after passing the framed-web guard so
  // an embedded web context never triggers app/localBus module side effects.
  // The local backend, which the app's first read asks for (wallet/bus.js),
  // comes alongside it rather than after it.
  if (typeof __DUSK_BACKEND__ !== "undefined" && __DUSK_BACKEND__ === "local") {
    import("./wallet/localBus.js").catch(() => {});
  }
  void Promise.all([import("./ui/lib/oldWorker.js"), import("./ui/popup/app.js")]).then(
    ([{ reloadOldWorker }, { mountPopup }]) => {
      reloadOldWorker().catch(() => {});
      mountPopup();
    }
  );
}
