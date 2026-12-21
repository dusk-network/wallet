import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, transformWithEsbuild } from "vite";

import { walletChunks } from "./vite.chunks.js";
import { localW3sperAlias, w3sperStreamCompat } from "./vite.local-w3sper.js";
import { exuSandboxWorkerPlugin, w3sperOwnedWorkerPlugin } from "./vite.extension-workers.js";
import { WEB_PUBLIC_ROUTES, isAllowedWebRoutePath } from "./src/web/routes.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TAURI_STUB_ID = "\0dusk-web-tauri-stub";

/** Explicit allowlist of static runtime assets copied from `public/` into `dist-web/`. */
export const WEB_PUBLIC_ASSETS = Object.freeze([
  "ui.css",
  "notification.css",
  "theme-init.js",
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

/** True when a built or public static asset path under `dist-web/` is permitted in preview. */
export function isAllowedBuiltWebAsset(relPath) {
  const clean = String(relPath ?? "");
  if (!clean || clean.startsWith("/") || clean.includes("\\") || clean.includes("\0") || clean.includes("%") || clean.endsWith(".map")) {
    return false;
  }
  if (clean === "index.js" || clean === "connect.js") return true;
  if (/^(?:chunks|assets)\/[A-Za-z0-9._-]+$/.test(clean)) return true;
  return isAllowedWebAsset(clean);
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
        const rawUrl = req.url || "/";
        const qIndex = rawUrl.indexOf("?");
        const rawPath = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
        const search = qIndex >= 0 ? rawUrl.slice(qIndex) : "";

        // The connect window: its exact path only, with its own headers (no COOP), through Vite's HTML pipeline.
        if (rawPath === webConnectPath(base)) {
          if (search) {
            res.statusCode = 404;
            res.end("Not Found");
            return;
          }
          for (const [k, v] of Object.entries(WEB_CONNECT_SECURITY_HEADERS)) res.setHeader(k, v);
          return next();
        }

        // Exact-allowlist rewrite for bookmarkable standalone web routes (delegates to Vite's HTML pipeline).
        if (rawPath !== base && rawPath !== `${base}index.html` && isAllowedWebRoutePath(rawPath, base)) {
          req.url = `${base}index.html${search}`;
          return next();
        }

        if (!rawPath.startsWith(base)) return next();
        let rel;
        try {
          rel = decodeURIComponent(rawPath.slice(base.length));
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
    configurePreviewServer(server) {
      const distRoot = path.resolve(ROOT, "dist-web");
      const send404 = (req, res) => {
        res.statusCode = 404;
        for (const [k, v] of Object.entries(WEB_SECURITY_HEADERS)) {
          res.setHeader(k, v);
        }
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(req.method === "HEAD" ? "" : "Not Found");
      };
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const rawUrl = req.url || "/";
        const qIndex = rawUrl.indexOf("?");
        const rawPath = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
        // The connect window: exactly `${base}connect.html`, no query, with its own headers (no COOP).
        if (rawPath === webConnectPath(base) && qIndex < 0) {
          let body;
          try {
            body = fs.readFileSync(path.join(distRoot, "connect.html"));
          } catch {
            return send404(req, res);
          }
          res.statusCode = 200;
          res.removeHeader("Cross-Origin-Opener-Policy");
          for (const [k, v] of Object.entries(WEB_CONNECT_SECURITY_HEADERS)) {
            res.setHeader(k, v);
          }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Content-Length", body.length);
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          res.end(body);
          return;
        }
        if (isAllowedWebRoutePath(rawPath, base)) {
          const indexFile = path.join(distRoot, "index.html");
          let body;
          try {
            body = fs.readFileSync(indexFile);
          } catch {
            return send404(req, res);
          }
          res.statusCode = 200;
          for (const [k, v] of Object.entries(WEB_SECURITY_HEADERS)) {
            res.setHeader(k, v);
          }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Content-Length", body.length);
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          res.end(body);
          return;
        }
        // Only serve allowlisted built/public static assets under `base`; explicitly 404
        // non-canonical route paths such as `/dashboard/send/index.html`, `/dashboard/send//`,
        // `/%64ashboard`, and extension filenames so Vite's static fallback never serves them.
        if (rawPath.startsWith(base) && isAllowedBuiltWebAsset(rawPath.slice(base.length))) {
          return next();
        }
        return send404(req, res);
      });
    },
    transformIndexHtml(html) {
      return html
        .replace(/<!--[\s\S]*?-->\s*/g, "")
        .replace('href="/ui.css"', `href="${base}ui.css"`)
        .replace('href="/notification.css"', `href="${base}notification.css"`)
        .replace('src="/theme-init.js"', `src="${base}theme-init.js"`)
        .replace('src="icons/dusk-glyph.svg"', `src="${base}icons/dusk-glyph.svg"`)
        .replace(
          "</head>",
          `    <link rel="icon" type="image/png" href="${base}icons/dusk-32.png" />\n` +
            `    <meta name="referrer" content="no-referrer" />\n` +
            `  </head>`
        );
    },
    async writeBundle(outputOptions) {
      const outDir = outputOptions.dir || path.resolve(ROOT, "dist-web");
      for (const rel of WEB_PUBLIC_ASSETS) {
        const src = path.join(publicRoot, rel);
        const dest = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (rel.endsWith(".css")) {
          const { code } = await transformWithEsbuild(fs.readFileSync(src, "utf8"), rel, { loader: "css", minify: true });
          fs.writeFileSync(dest, code);
          continue;
        }
        fs.cpSync(src, dest, { recursive: true, filter: (p) => !p.endsWith(".map") });
      }
      // Emit static per-route index.html copies for allowlisted bookmarkable paths so
      // any static host serves exact routes with 200 while unknown paths/extension files return 404.
      const builtIndex = path.join(outDir, "index.html");
      if (fs.existsSync(builtIndex)) {
        const html = fs.readFileSync(builtIndex);
        for (const entry of WEB_PUBLIC_ROUTES) {
          const routeIndex = path.join(outDir, entry.path, "index.html");
          fs.mkdirSync(path.dirname(routeIndex), { recursive: true });
          fs.writeFileSync(routeIndex, html);
        }
      }
    },
  };
}

export default defineConfig(() => {
  const base = normalizeWebBase(process.env.DUSK_WEB_BASE);
  const defaultNetwork = process.env.DUSK_WEB_DEFAULT_NETWORK ?? "mainnet";
  if (!["mainnet", "testnet", "devnet"].includes(defaultNetwork)) {
    throw new TypeError(`Invalid DUSK_WEB_DEFAULT_NETWORK: ${defaultNetwork}`);
  }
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
      __DUSK_DEFAULT_NETWORK__: JSON.stringify(defaultNetwork),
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
          connect: path.resolve(ROOT, "connect.html"),
        },
        output: {
          ...walletChunks,
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
  };
});
