import { isExtensionRuntime } from "./runtime.js";
import { runtimeGetURL } from "./extensionApi.js";

/**
 * Return a URL that can be used with fetch() to load a bundled static asset.
 *
 * - In the extension, we must use chrome.runtime.getURL
 * - In Tauri/web, assets in /public are served from the web root
 *
 * @param {string} path
 */
export function assetUrl(path) {
  const p = String(path || "").replace(/^\/+/, "");

  if (isExtensionRuntime()) {
    try {
      const url = runtimeGetURL(p);
      if (url) return url;
    } catch {
      // ignore
    }
  }

  // Web / Tauri: resolve against Vite's configured BASE_URL (e.g. "/" or "/wallet/").
  const base = String(import.meta.env?.BASE_URL || "/").replace(/\/?$/, "/");
  const fullPath = `${base}${p}`;
  try {
    if (typeof window !== "undefined" && window.location) {
      return new URL(fullPath, window.location.origin).toString();
    }
  } catch {
    // ignore
  }

  // Last resort
  return fullPath;
}
