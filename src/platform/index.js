import { getRuntimeKind, isExtensionRuntime, isTauriRuntime } from "./runtime.js";
import { kv } from "./storage.js";
import { assetUrl } from "./assets.js";
import { tabsCreate } from "./extensionApi.js";
import { openInBrowser } from "./native.js";

const kind = getRuntimeKind();

/**
 * Open a URL in a new tab or window.
 * Handles chrome.tabs.create for extensions, falls back to window.open.
 * @param {string} url
 * @returns {Promise<boolean>} true if opened successfully
 */
export async function openUrl(url) {
  if (!url) return false;
  // The app opens it in the phone's browser: window.open would put the site
  // in the wallet's own window, in its place.
  if (isTauriRuntime()) return openInBrowser(url);
  try {
    await tabsCreate({ url });
    if (isExtensionRuntime()) {
      return true;
    }
  } catch {
    // ignore
  }
  try {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  } catch {
    // ignore
  }
  return false;
}

// Capabilities help the UI decide which features to show.
// dApp connections exist in the extension (injected provider) and on standalone
// web (sites connect through its isolated connect window, web/connect.js).
const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

export const platform = {
  kind,
  isExtension: isExtensionRuntime(),
  isTauri: isTauriRuntime(),

  capabilities: Object.freeze({
    dapp: kind === "extension" || (IS_WEB_BUILD && kind === "web"),
  }),

  kv,
  assetUrl,
};
