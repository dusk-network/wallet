// Entry point for popup/full/options/web pages.
// UI implementation lives under src/ui/popup.

import { getRuntimeKind } from "./platform/runtime.js";
import { reloadOldWorker } from "./ui/lib/oldWorker.js";
import { mountPopup } from "./ui/popup/app.js";

function isFramedWebContext() {
  try {
    return typeof window !== "undefined" && Boolean(window.top) && window.top !== window.self;
  } catch {
    return true;
  }
}

if (getRuntimeKind() === "web" && isFramedWebContext()) {
  const host = document.getElementById("app") ?? document.body;
  if (host) {
    const notice = document.createElement("div");
    notice.className = "callout warn";
    notice.setAttribute("role", "alert");
    notice.textContent = "Dusk Wallet cannot run inside an embedded frame. Open it directly in its own browser tab.";
    host.replaceChildren(notice);
  }
} else {
  reloadOldWorker().catch(() => {});
  mountPopup();
}
