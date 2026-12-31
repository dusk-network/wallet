import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, transformWithEsbuild } from "vite";

import { walletChunks } from "./vite.chunks.js";
import { localW3sperAlias, w3sperStreamCompat } from "./vite.local-w3sper.js";
import { exuSandboxWorkerPlugin, w3sperOwnedWorkerPlugin } from "./vite.extension-workers.js";
import { WEB_PUBLIC_ROUTES, isAllowedWebRoutePath } from "./src/web/routes.js";
import { WEB_ONLY_ASSETS, WEB_PUBLIC_ASSETS, WEB_SECURITY_HEADERS, WEB_CONNECT_SECURITY_HEADERS, webConnectPath, isAllowedWebAsset, isAllowedBuiltWebAsset } from "./src/web/site.js";
import { writeWebManifest } from "./scripts/build-web.js";

export * from "./src/web/site.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TAURI_STUB_ID = "\0dusk-web-tauri-stub";

const WEB_BASE_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

const WEB_ASSET_MIME = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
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

function webHtmlAndAssetsPlugin(base, defaultNetwork, mode) {
  const assetRoot = rel => path.resolve(ROOT, WEB_ONLY_ASSETS.includes(rel) ? "src/web/static" : "public");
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
        const publicRoot = assetRoot(rel);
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
    transformIndexHtml(html, ctx) {
      const connect = ctx.path === "/connect.html";
      const title = connect ? "Dusk Wallet · Connect" : "Dusk Wallet";
      const description = connect
        ? "Review a connection request from an app in Dusk Wallet."
        : "Send, receive and stake DUSK with Dusk Wallet in your browser.";
      const notice = connect ? "Enable JavaScript to connect to Dusk Wallet." : "Enable JavaScript to use Dusk Wallet.";
      // Point canonical and og:url at mainnet (matching legacy web-wallet); off mainnet, deploy/worker.js sends noindex.
      const walletMetadata = connect ? "" :
        `    <link rel="canonical" href="https://apps.dusk.network/wallet/" />\n` +
        `    <meta property="og:site_name" content="${title}" />\n` +
        `    <meta property="og:url" content="https://apps.dusk.network/wallet/" />\n` +
        `    <meta property="og:image" content="https://dusk.network/images/social/dusk-social-preview-og.png" />\n` +
        `    <meta name="twitter:card" content="summary_large_image" />\n` +
        `    <meta name="twitter:site" content="@DuskFoundation" />\n` +
        `    <meta name="twitter:title" content="${title}" />\n` +
        `    <meta name="twitter:description" content="${description}" />\n` +
        `    <meta name="twitter:image" content="https://dusk.network/images/social/dusk-social-preview-twitter.png" />\n` +
        `    <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "WebSite",
          "@id": "https://apps.dusk.network/#website",
          name: title,
          alternateName: ["Dusk Web Wallet", "apps.dusk.network"],
          url: "https://apps.dusk.network/",
          inLanguage: "en",
          publisher: { "@id": "https://dusk.network/#organization" },
        })}</script>\n`;
      return html
        .replace(/<!--[\s\S]*?-->\s*/g, "")
        .replace('href="/ui.css"', `href="${base}ui.css"`)
        .replace('href="/notification.css"', `href="${base}notification.css"`)
        .replace('src="/theme-init.js"', `src="${base}theme-init.js"`)
        .replace('src="icons/dusk-glyph.svg"', `src="${base}icons/dusk-glyph.svg"`)
        .replace('<div id="app"></div>', `<div id="app"><noscript>${notice}</noscript></div>`)
        .replace('<main id="app"></main>', `<main id="app"><noscript>${notice}</noscript></main>`)
        .replace(
          "</head>",
          `  <meta name="description" content="${description}" />\n` +
            `    <meta property="og:title" content="${title}" />\n` +
            `    <meta property="og:description" content="${description}" />\n` +
            `    <meta property="og:type" content="website" />\n` +
            `    <link rel="icon" href="${base}favicon.ico" sizes="32x32" />\n` +
            `    <link rel="icon" type="image/png" sizes="48x48" href="${base}favicon.png" />\n` +
            `    <link rel="icon" type="image/svg+xml" sizes="any" href="${base}favicon.svg" />\n` +
            `    <link rel="apple-touch-icon" sizes="180x180" href="${base}apple-touch-icon.png" />\n` +
            walletMetadata +
            `    <meta name="referrer" content="no-referrer" />\n` +
            `  </head>`
        );
    },
    async writeBundle(outputOptions) {
      const outDir = outputOptions.dir || path.resolve(ROOT, "dist-web");
      for (const rel of [...WEB_PUBLIC_ASSETS, ...WEB_ONLY_ASSETS]) {
        const src = path.join(assetRoot(rel), rel);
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
        writeWebManifest(outDir, mode, { DUSK_WEB_BASE: base, DUSK_WEB_DEFAULT_NETWORK: defaultNetwork });
      }
    },
  };
}

export default defineConfig(({ mode = "production" } = {}) => {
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
      exuSandboxWorkerPlugin({ hashed: true }),
      webHtmlAndAssetsPlugin(base, defaultNetwork, mode),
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
