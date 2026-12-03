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
  // Dynamically load the wallet UI only after passing the framed-web guard so
  // an embedded web context never triggers app/localBus module side effects.
  void Promise.all([import("./ui/lib/oldWorker.js"), import("./ui/popup/app.js")]).then(
    ([{ reloadOldWorker }, { mountPopup }]) => {
      reloadOldWorker().catch(() => {});
      mountPopup();
    }
  );
}
