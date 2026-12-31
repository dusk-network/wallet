/** Web-only files kept outside the public directory shared with the extensions. */
export const WEB_ONLY_ASSETS = Object.freeze([
  "favicon.ico",
  "favicon.png",
  "favicon.svg",
  "apple-touch-icon.png",
  "robots.txt",
]);

/** Explicit allowlist of static runtime assets copied from `public/` into `dist-web/`. */
export const WEB_PUBLIC_ASSETS = Object.freeze([
  "ui.css",
  "notification.css",
  "theme-init.js",
  "service-worker.js",
  "wallet_core-1.7.1.wasm",
  "fonts",
  "drivers",
  "icons/dusk-16.png",
  "icons/dusk-32.png",
  "icons/dusk-48.png",
  "icons/dusk-128.png",
  "icons/dusk-glyph.svg",
]);

/** Strict baseline security headers shared by preview and the production edge. */
export const WEB_SECURITY_HEADERS = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Origin-Agent-Cluster": "?1",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';",
});

/**
 * Headers for the isolated cross-origin `/connect.html` window: the same strict set,
 * WITHOUT Cross-Origin-Opener-Policy (`unsafe-none`), so a dApp serving
 * `COOP: same-origin-allow-popups` keeps `window.opener` to talk to it. Every other
 * web route keeps `COOP: same-origin`.
 */
export const WEB_CONNECT_SECURITY_HEADERS = Object.freeze(
  Object.fromEntries(Object.entries(WEB_SECURITY_HEADERS).filter(([k]) => k !== "Cross-Origin-Opener-Policy"))
);

/** The connect window's one exact URL path under the deploy base: no trailing slash, query or variant. */
export const webConnectPath = (base) => `${base}connect.html`;

/** True when a static asset path is permitted in standalone web dev/build. */
export function isAllowedWebAsset(relPath) {
  const clean = String(relPath ?? "").replace(/^\/+/, "");
  if (!clean || clean.includes("\\") || clean.includes("\0") || clean.endsWith(".map")) {
    return false;
  }
  const segments = clean.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return false;
  return WEB_ONLY_ASSETS.includes(clean) || WEB_PUBLIC_ASSETS.some((entry) => clean === entry || clean.startsWith(`${entry}/`));
}

/** True when a built or public static asset path under `dist-web/` is permitted in preview. */
export function isAllowedBuiltWebAsset(relPath) {
  const clean = String(relPath ?? "");
  if (!clean || clean.startsWith("/") || clean.includes("\\") || clean.includes("\0") || clean.includes("%") || clean.endsWith(".map")) {
    return false;
  }
  if (clean === "index.js" || clean === "connect.js" || clean === "build-manifest.json") return true;
  if (/^(?:chunks|assets)\/[A-Za-z0-9._-]+$/.test(clean)) return true;
  return isAllowedWebAsset(clean);
}
