import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

import { localW3sperAlias, w3sperStreamCompat } from "./vite.local-w3sper.js";
import { exuSandboxWorkerPlugin, w3sperOwnedWorkerPlugin } from "./vite.extension-workers.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TAURI_STUB_ID = "\0dusk-web-tauri-stub";

/** Explicit allowlist of static runtime assets copied from `public/` into `dist-web/`. */
export const WEB_PUBLIC_ASSETS = Object.freeze([
  "ui.css",
  "exu-sandbox-worker.js",
  "wallet_core-1.7.1.wasm",
  "fonts",
  "drivers",
  "icons/dusk-16.png",
  "icons/dusk-32.png",
  "icons/dusk-48.png",
  "icons/dusk-128.png",
  "icons/dusk-glyph.svg",
]);

/** Strict baseline security headers enforced during `preview:web` (and recommended in prod). */
export const WEB_SECURITY_HEADERS = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Origin-Agent-Cluster": "?1",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* http://[::1]:* ws://127.0.0.1:* ws://localhost:* ws://[::1]:*; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';",
});

const WEB_BASE_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

const WEB_ASSET_MIME = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
});

/**
 * Normalize the optional `DUSK_WEB_BASE` deploy prefix (e.g. `/` or `/wallet/`).
 * Rejects scheme/protocol-relative prefixes, traversal, percent-encoding, and unsafe characters.
 * @param {string | undefined} raw
 * @returns {string}
 */
export function normalizeWebBase(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed === "/") return "/";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//") || trimmed.includes("\\")) {
    throw new TypeError(`Invalid DUSK_WEB_BASE path: ${raw}`);
  }
  const stripped = trimmed.replace(/^\/+|\/+$/g, "");
  if (!stripped) return "/";
  const segments = stripped.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !WEB_BASE_SEGMENT_RE.test(seg)) {
      throw new TypeError(`Invalid DUSK_WEB_BASE path: ${raw}`);
    }
  }
  return `/${segments.join("/")}/`;
}

/** True when a `public/`-relative asset path is permitted in standalone web dev/build. */
export function isAllowedWebAsset(relPath) {
  const clean = String(relPath ?? "").replace(/^\/+/, "");
  if (!clean || clean.includes("\\") || clean.includes("\0") || clean.endsWith(".map")) {
    return false;
  }
  const segments = clean.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return false;
  return WEB_PUBLIC_ASSETS.some((entry) => clean === entry || clean.startsWith(`${entry}/`));
}

/** Stub all `@tauri-apps/*` dynamic imports so web bundles contain zero Tauri code. */
export function stubTauriPlugin() {
  return {
    name: "dusk-web-stub-tauri",
    enforce: "pre",
    resolveId(id) {
      return id.startsWith("@tauri-apps/") ? TAURI_STUB_ID : null;
    },
    load(id) {
      if (id !== TAURI_STUB_ID) return null;
      return [
        'const unavailable = () => { throw new Error("Tauri API unavailable in web build"); };',
        "export const invoke = unavailable;",
        "export const onBackButtonPress = unavailable;",
        "export const appDataDir = unavailable;",
        "export const join = unavailable;",
        "export const openUrl = unavailable;",
        "export const getCurrent = unavailable;",
        "export const onOpenUrl = unavailable;",
        "export const load = unavailable;",
        "export const exists = unavailable;",
        "export const remove = unavailable;",
        "export const copyFile = unavailable;",
        "export const rename = unavailable;",
        "export const BaseDirectory = Object.freeze({ AppData: 0 });",
        "export const Stronghold = { load: unavailable };",
        "export default {};",
      ].join("\n");
    },
  };
}

function webHtmlAndAssetsPlugin(base) {
  const publicRoot = path.resolve(ROOT, "public");
  return {
    name: "dusk-web-html-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const urlPath = (req.url || "/").split("?")[0];
        if (!urlPath.startsWith(base)) return next();
        let rel;
        try {
          rel = decodeURIComponent(urlPath.slice(base.length));
        } catch {
          return next();
        }
        if (!isAllowedWebAsset(rel)) return next();
        const filePath = path.resolve(publicRoot, rel);
        if (!filePath.startsWith(publicRoot + path.sep)) return next();
        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          return next();
        }
        if (!stat.isFile()) return next();
        const ext = path.extname(filePath).toLowerCase();
        res.statusCode = 200;
        res.setHeader("Content-Type", WEB_ASSET_MIME[ext] || "application/octet-stream");
        res.setHeader("Content-Length", stat.size);
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        fs.createReadStream(filePath).pipe(res);
      });
    },
    transformIndexHtml(html) {
      return html
        .replace(/<!--[\s\S]*?-->\s*/g, "")
        .replace('href="/ui.css"', `href="${base}ui.css"`)
        .replace('src="icons/dusk-glyph.svg"', `src="${base}icons/dusk-glyph.svg"`)
        .replace(
          "</head>",
          `    <link rel="icon" type="image/png" href="${base}icons/dusk-32.png" />\n` +
            `    <meta name="referrer" content="no-referrer" />\n` +
            `  </head>`
        );
    },
    writeBundle(outputOptions) {
      const outDir = outputOptions.dir || path.resolve(ROOT, "dist-web");
      for (const rel of WEB_PUBLIC_ASSETS) {
        const src = path.join(publicRoot, rel);
        const dest = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(src, dest, { recursive: true, filter: (p) => !p.endsWith(".map") });
      }
    },
  };
}

export default defineConfig(() => {
  const base = normalizeWebBase(process.env.DUSK_WEB_BASE);
  return {
    appType: "mpa",
    base,
    publicDir: false,
    plugins: [
      stubTauriPlugin(),
      w3sperStreamCompat(),
      w3sperOwnedWorkerPlugin(),
      exuSandboxWorkerPlugin(),
      webHtmlAndAssetsPlugin(base),
    ],
    resolve: {
      alias: localW3sperAlias(),
    },
    define: {
      __DUSK_BACKEND__: JSON.stringify("local"),
      __DUSK_TARGET__: JSON.stringify("web"),
    },
    preview: {
      headers: WEB_SECURITY_HEADERS,
    },
    build: {
      outDir: "dist-web",
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: {
          index: path.resolve(ROOT, "index.html"),
        },
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
  };
});
