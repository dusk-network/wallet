import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { transformWithEsbuild } from "vite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import webConfigFactory, {
  isAllowedBuiltWebAsset,
  isAllowedWebAsset,
  normalizeWebBase,
  stubTauriPlugin,
  WEB_CONNECT_SECURITY_HEADERS,
  WEB_PUBLIC_ASSETS,
  WEB_SECURITY_HEADERS,
} from "../vite.web.config.js";
import { assetUrl } from "./platform/assets.js";
import { WEB_PUBLIC_ROUTES } from "./web/routes.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("standalone build:web config", () => {
  it.each(["mainnet", "testnet", "devnet"])("starts and resets on the %s deployment, respecting saved choices", async (name) => {
    vi.stubEnv("DUSK_WEB_DEFAULT_NETWORK", name);
    const defined = webConfigFactory().define.__DUSK_DEFAULT_NETWORK__;
    expect(JSON.parse(defined)).toBe(name);
    vi.stubGlobal("__DUSK_DEFAULT_NETWORK__", JSON.parse(defined));
    const store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: key => store.get(key),
      setItem: (key, value) => store.set(key, value),
      removeItem: key => store.delete(key),
    });
    vi.resetModules();
    const { networks } = await import("@dusk-network/networks");
    const { urls, chainId } = networks[name];
    const expected = { nodeUrl: urls.node, proverUrl: urls.prover, archiverUrl: urls.archive };
    const { DEFAULT_SETTINGS, getSettings, setSettings } = await import("./shared/settings.js");
    expect(DEFAULT_SETTINGS).toMatchObject(expected);
    expect(await getSettings()).toMatchObject({ ...expected, chainId });
    const nodeUrl = "https://node.example";
    await setSettings({ nodeUrl });
    expect(await getSettings()).toMatchObject({ nodeUrl });
    const { storagePolicies } = await import("./shared/walletReset.js");
    const { STORAGE_KEYS } = await import("./shared/storage.js");
    await storagePolicies().find(store => store.keys?.includes(STORAGE_KEYS.SETTINGS)).reset();
    expect(await getSettings()).toMatchObject({ ...expected, chainId });
  });

  it("defaults only an absent deployment network to mainnet", () => {
    vi.stubEnv("DUSK_WEB_DEFAULT_NETWORK", undefined);
    expect(webConfigFactory().define.__DUSK_DEFAULT_NETWORK__).toBe('"mainnet"');
    for (const bad of ["", " testnet", "Mainnet", "local", "constructor"]) {
      vi.stubEnv("DUSK_WEB_DEFAULT_NETWORK", bad);
      expect(() => webConfigFactory()).toThrow(TypeError);
    }
  });

  it("normalizes DUSK_WEB_BASE and rejects schemes, traversal, percent-encoding, HTML/quote chars, and whitespace", () => {
    expect(normalizeWebBase(undefined)).toBe("/");
    expect(normalizeWebBase("")).toBe("/");
    expect(normalizeWebBase("/")).toBe("/");
    expect(normalizeWebBase("/wallet")).toBe("/wallet/");
    expect(normalizeWebBase("/wallet/")).toBe("/wallet/");
    expect(normalizeWebBase("apps/wallet")).toBe("/apps/wallet/");

    for (const bad of [
      "https://evil.example/wallet",
      "javascript:alert(1)",
      "//evil.example/wallet",
      "../escape",
      "/wallet/./sub",
      "/wallet/%2e%2e/",
      '/wallet/"onload=1/',
      "/wallet/<script>/",
      "/wallet//sub",
      "/wallet?x=1",
      "/wallet#hash",
      "/bad path",
    ]) {
      expect(() => normalizeWebBase(bad), bad).toThrow(TypeError);
    }
  });

  it("enforces the explicit web asset allowlist and blocks extension files, traversal, and sourcemaps", () => {
    expect(isAllowedWebAsset("ui.css")).toBe(true);
    expect(isAllowedWebAsset("wallet_core-1.7.1.wasm")).toBe(true);
    expect(isAllowedWebAsset("fonts/soehne-mono-buch.woff2")).toBe(true);
    expect(isAllowedWebAsset("drivers/drc20_data_driver.wasm")).toBe(true);
    expect(isAllowedWebAsset("icons/dusk-32.png")).toBe(true);

    for (const blocked of [
      "manifest.json",
      "popup.html",
      "index.html",
      "icons/dusk-extension-icon.svg",
      "drivers/foo.wasm.map",
      "../package.json",
      "fonts/../manifest.json",
      "ui.css.map",
    ]) {
      expect(isAllowedWebAsset(blocked), blocked).toBe(false);
    }
  });

  it.each(["index.html", "connect.html"])("adds standalone page metadata to %s", async file => {
    vi.stubEnv("DUSK_WEB_BASE", "/wallet/");
    const plugin = webConfigFactory().plugins.find(p => p.name === "dusk-web-html-assets");
    const html = plugin.transformIndexHtml(await readFile(file, "utf8"), { path: "/" + file });
    const title = file === "connect.html" ? "Dusk Wallet · Connect" : "Dusk Wallet";
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(`property="og:title" content="${title}"`);
    expect(html).toContain('property="og:type" content="website"');
    expect(html).toContain('name="description"');
    expect(html).toContain('property="og:description"');
    expect(html).toContain("<noscript>Enable JavaScript");
    for (const tag of [
      '<link rel="canonical" href="https://apps.dusk.network/wallet/" />',
      '<meta property="og:site_name" content="Dusk Wallet" />',
      '<meta property="og:url" content="https://apps.dusk.network/wallet/" />',
      '<meta property="og:image" content="https://dusk.network/images/social/dusk-social-preview-og.png" />',
      '<meta name="twitter:image" content="https://dusk.network/images/social/dusk-social-preview-twitter.png" />',
      '<meta name="twitter:site" content="@DuskFoundation" />',
      '<meta name="twitter:title" content="Dusk Wallet" />',
    ]) expect(html.includes(tag), tag).toBe(file === "index.html");
    const schema = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    if (file === "index.html") {
      expect(JSON.parse(schema[1])).toEqual({
        "@context": "https://schema.org",
        "@type": "WebSite",
        "@id": "https://apps.dusk.network/#website",
        name: title,
        alternateName: ["Dusk Web Wallet", "apps.dusk.network"],
        url: "https://apps.dusk.network/",
        inLanguage: "en",
        publisher: { "@id": "https://dusk.network/#organization" },
      });
    } else {
      expect(schema).toBeNull();
    }
    // The extension suppresses its payment-link offer when this marker exists.
    expect(html).not.toContain("dusk-wallet-request-handoff");
  });

  it("stubs every @tauri-apps/* specifier and throws if invoked on web", () => {
    const plugin = stubTauriPlugin();
    const resolved = plugin.resolveId("@tauri-apps/plugin-stronghold");
    expect(resolved).toBeTruthy();
    expect(plugin.resolveId("@dusk/w3sper")).toBeNull();

    const stubCode = plugin.load(resolved);
    expect(stubCode).toContain("Tauri API unavailable in web build");
    for (const symbol of ["invoke", "openUrl", "load", "exists", "remove", "copyFile", "rename", "BaseDirectory", "Stronghold"]) {
      expect(stubCode).toContain(`export const ${symbol}`);
    }
  });

  it("excludes extension-only files from WEB_PUBLIC_ASSETS and enforces strict web CSP/COOP headers", async () => {
    for (const forbidden of ["manifest.json", "popup.html", "full.html", "options.html", "notification.html", "offscreen.html", "engine.html", "icons/dusk-extension-icon.svg", "exu-sandbox-worker.js"]) {
      expect(WEB_PUBLIC_ASSETS).not.toContain(forbidden);
    }
    expect(WEB_PUBLIC_ASSETS).toContain("service-worker.js");
    expect(isAllowedBuiltWebAsset("build-manifest.json")).toBe(true);
    expect(WEB_PUBLIC_ASSETS).toContain("ui.css");
    expect(WEB_PUBLIC_ASSETS).toContain("wallet_core-1.7.1.wasm");

    const csp = WEB_SECURITY_HEADERS["Content-Security-Policy"];
    expect(WEB_SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(WEB_SECURITY_HEADERS["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("http://127.0.0.1:*");
    expect(csp).toContain("ws://127.0.0.1:*");
    expect(csp).not.toContain("[::1]");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp.match(/script-src[^;]+/)?.[0]).not.toContain("blob:");
    expect(csp.match(/worker-src[^;]+/)?.[0]).not.toContain("blob:");

    const webConfig = await readFile(path.resolve(process.cwd(), "vite.web.config.js"), "utf8");
    expect(webConfig).toContain('appType: "mpa"');
    expect(webConfig).toContain("publicDir: false");
    expect(webConfig).toContain('__DUSK_BACKEND__: JSON.stringify("local")');
    expect(webConfig).toContain('__DUSK_TARGET__: JSON.stringify("web")');
    expect(webConfig).toContain("sourcemap: false");
  });

  it("forces single-threaded ownership scanning in walletEngine for web builds (matching w3sperOwnedWorkerPlugin)", async () => {
    vi.stubGlobal("__DUSK_BACKEND__", "local");
    vi.stubGlobal("__DUSK_TARGET__", "web");
    vi.resetModules();
    const webEngine = await import("./shared/walletEngine.js");
    expect(webEngine.ADDRESS_SYNCER_OPTIONS).toEqual({ ownershipWorkers: 1 });

    vi.stubGlobal("__DUSK_BACKEND__", "local");
    vi.stubGlobal("__DUSK_TARGET__", "tauri");
    vi.resetModules();
    const tauriEngine = await import("./shared/walletEngine.js");
    expect(tauriEngine.ADDRESS_SYNCER_OPTIONS).toEqual({});
  });

  it("keeps popup.js framed-web check ahead of dynamic UI imports so framed contexts trigger zero app side effects", async () => {
    const popupEntry = await readFile(path.resolve(process.cwd(), "src/popup.js"), "utf8");
    expect(popupEntry).not.toMatch(/^\s*import\s+.*["']\.\/ui\/popup\/app\.js["']/m);
    expect(popupEntry).not.toMatch(/^\s*import\s+.*["']\.\/ui\/lib\/oldWorker\.js["']/m);
    expect(popupEntry).toContain('import("./ui/popup/app.js")');
    expect(popupEntry).toContain("pill.hidden = true");
  });

  it("resolves assetUrl against Vite BASE_URL for subpath web deployments", () => {
    vi.stubGlobal("window", { location: { origin: "https://apps.dusk.network" } });
    vi.stubEnv("BASE_URL", "/wallet/");
    expect(assetUrl("wallet_core-1.7.1.wasm")).toBe("https://apps.dusk.network/wallet/wallet_core-1.7.1.wasm");
    expect(assetUrl("/drivers/drc20_data_driver.wasm")).toBe("https://apps.dusk.network/wallet/drivers/drc20_data_driver.wasm");

    vi.stubEnv("BASE_URL", "/");
    expect(assetUrl("wallet_core-1.7.1.wasm")).toBe("https://apps.dusk.network/wallet_core-1.7.1.wasm");
  });

  it("rewrites only exact allowlisted web routes in dev/preview middleware across /, /wallet/, and /apps/wallet/ while 404ing disallowed paths", async () => {
    for (const base of ["/", "/wallet/", "/apps/wallet/"]) {
      vi.stubEnv("DUSK_WEB_BASE", base);
      const cfg = webConfigFactory();
      const plugin = cfg.plugins.find((p) => p?.name === "dusk-web-html-assets");
      expect(plugin).toBeTruthy();

      const html = plugin.transformIndexHtml(await readFile("index.html", "utf8"), { path: "/index.html" });
      for (const [file, size] of [
        ["favicon.ico", "32x32"], ["favicon.png", "48x48"], ["favicon.svg", "any"], ["apple-touch-icon.png", "180x180"],
      ]) {
        const link = html.split("\n").find(line => line.includes(`href="${base}${file}"`));
        expect(link).toContain(`sizes="${size}"`);
        expect(link).toContain(file === "apple-touch-icon.png" ? 'rel="apple-touch-icon"' : 'rel="icon"');
      }

      // Test dev middleware route rewrites.
      let devMw;
      plugin.configureServer({ middlewares: { use: (fn) => { devMw = fn; } } });
      expect(typeof devMw).toBe("function");

      for (const entry of WEB_PUBLIC_ROUTES) {
        for (const suffix of ["", "/"]) {
          const req = { method: "GET", url: `${base}${entry.path}${suffix}?to=alice.dusk` };
          const next = vi.fn();
          devMw(req, { setHeader: vi.fn(), end: vi.fn() }, next);
          expect(next).toHaveBeenCalledTimes(1);
          expect(req.url).toBe(`${base}index.html?to=alice.dusk`);
        }
        // HEAD also rewrites cleanly.
        const headReq = { method: "HEAD", url: `${base}${entry.path}` };
        const headNext = vi.fn();
        devMw(headReq, { setHeader: vi.fn(), end: vi.fn() }, headNext);
        expect(headReq.url).toBe(`${base}index.html`);
      }

      // Disallowed methods, encoded, case-variant, extra-segment, and extension files are NOT rewritten.
      for (const [method, badUrl] of [
        ["POST", `${base}dashboard/send`],
        ["GET", `${base}%64ashboard`],
        ["GET", `${base}dashboard/SEND`],
        ["GET", `${base}dashboard/send/extra`],
        ["GET", `${base}dashboard/confirm`],
        ["GET", `${base}manifest.json`],
        ["GET", `${base}popup.html`],
        ["GET", `${base}nope.wasm`],
      ]) {
        const req = { method, url: badUrl };
        const next = vi.fn();
        devMw(req, { setHeader: vi.fn(), end: vi.fn() }, next);
        expect(req.url, `${method} ${badUrl}`).toBe(badUrl);
        expect(next).toHaveBeenCalledTimes(1);
      }

      // Test writeBundle emits static per-route index.html copies for every public route.
      const outDir = mkdtempSync(path.join(tmpdir(), "dusk-web-bundle-"));
      try {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>ok</body></html>");
        await plugin.writeBundle({ dir: outDir });
        for (const name of ["favicon.ico", "favicon.png", "favicon.svg", "apple-touch-icon.png", "robots.txt"]) {
          expect(isAllowedBuiltWebAsset(name)).toBe(true);
          expect(await readFile(path.join(outDir, name))).toEqual(await readFile(path.join("src/web/static", name)));
        }
        for (const name of ["ui.css", "notification.css"]) {
          const source = await readFile(path.join("public", name), "utf8");
          const css = await readFile(path.join(outDir, name), "utf8");
          const parsed = await transformWithEsbuild(css, name, { loader: "css", minify: true });
          expect(parsed.warnings).toEqual([]);
          expect(css).toEqual((await transformWithEsbuild(source, name, { loader: "css", minify: true })).code);
          expect(gzipSync(css).length).toBeLessThan(gzipSync(source).length);
        }
        for (const entry of WEB_PUBLIC_ROUTES) {
          const copy = path.join(outDir, entry.path, "index.html");
          expect(await readFile(copy, "utf8")).toContain("<body>ok</body>");
        }
        expect(existsSync(path.join(outDir, "manifest.json"))).toBe(false);
        expect(existsSync(path.join(outDir, "popup.html"))).toBe(false);
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
  });

  it("enforces exact route & asset allowlists in configurePreviewServer with security headers on both 200 and 404", () => {
    expect(isAllowedBuiltWebAsset("index.js")).toBe(true);
    expect(isAllowedBuiltWebAsset("chunks/app-Ab12_3.js")).toBe(true);
    expect(isAllowedBuiltWebAsset("ui.css")).toBe(true);
    expect(isAllowedBuiltWebAsset("dashboard/send/index.html")).toBe(false);
    expect(isAllowedBuiltWebAsset("chunks/app.js.map")).toBe(false);
    expect(isAllowedBuiltWebAsset("%64ashboard")).toBe(false);

    vi.stubEnv("DUSK_WEB_BASE", "/wallet/");
    const cfg = webConfigFactory();
    const plugin = cfg.plugins.find((p) => p?.name === "dusk-web-html-assets");

    let previewMw;
    plugin.configurePreviewServer({ middlewares: { use: (fn) => { previewMw = fn; } } });
    expect(typeof previewMw).toBe("function");

    const invoke = (method, url) => {
      const headers = {};
      let body = null;
      const res = {
        statusCode: 0,
        setHeader: (k, v) => { headers[k] = v; },
        end: (chunk) => { body = chunk; },
      };
      const next = vi.fn();
      previewMw({ method, url }, res, next);
      return { res, headers, body, next };
    };

    // Allowed static/built assets delegate cleanly to Vite's static server.
    for (const assetUrlPath of [
      "/wallet/index.js",
      "/wallet/chunks/app-B7W9s4i1.js",
      "/wallet/ui.css",
      "/wallet/wallet_core-1.7.1.wasm",
      "/wallet/icons/dusk-32.png",
    ]) {
      const { next, res } = invoke("GET", assetUrlPath);
      expect(next, assetUrlPath).toHaveBeenCalledTimes(1);
      expect(res.statusCode, assetUrlPath).toBe(0);
    }

    // Disallowed/non-canonical paths return explicit 404 with WEB_SECURITY_HEADERS and NEVER call next().
    for (const badPath of [
      "/wallet/dashboard/send/index.html",
      "/wallet/dashboard/send//",
      "/wallet/%64ashboard",
      "/wallet/dashboard/SEND",
      "/wallet/index.html",
      "/wallet/manifest.json",
      "/wallet/popup.html",
      "/wallet/chunks/app.js.map",
      "/outside",
    ]) {
      const { res, headers, next } = invoke("GET", badPath);
      expect(next, badPath).not.toHaveBeenCalled();
      expect(res.statusCode, badPath).toBe(404);
      expect(headers["X-Frame-Options"], badPath).toBe("DENY");
      expect(headers["Cross-Origin-Opener-Policy"], badPath).toBe("same-origin");
      expect(headers["Content-Security-Policy"], badPath).toContain("frame-ancestors 'none'");
    }
  });

  it("serves only the exact connect.html path, with every security header except COOP", () => {
    const { "Cross-Origin-Opener-Policy": coop, ...rest } = WEB_SECURITY_HEADERS;
    expect(coop).toBe("same-origin");
    expect(WEB_CONNECT_SECURITY_HEADERS).toEqual(rest);
    expect(isAllowedBuiltWebAsset("connect.js")).toBe(true);
    expect(isAllowedBuiltWebAsset("connect.html")).toBe(false);
    expect(WEB_PUBLIC_ASSETS).toContain("notification.css");

    for (const base of ["/", "/wallet/"]) {
      vi.stubEnv("DUSK_WEB_BASE", base);
      const plugin = webConfigFactory().plugins.find((p) => p?.name === "dusk-web-html-assets");
      let devMw;
      plugin.configureServer({ middlewares: { use: (fn) => { devMw = fn; } } });

      const headers = {};
      const res = { statusCode: 0, setHeader: (k, v) => { headers[k] = v; }, end: vi.fn() };
      const next = vi.fn();
      devMw({ method: "GET", url: `${base}connect.html` }, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(headers).toEqual(WEB_CONNECT_SECURITY_HEADERS);

      const qRes = { statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
      const qNext = vi.fn();
      devMw({ method: "GET", url: `${base}connect.html?x=1` }, qRes, qNext);
      expect(qNext).not.toHaveBeenCalled();
      expect(qRes.statusCode).toBe(404);

      let previewMw;
      plugin.configurePreviewServer({ middlewares: { use: (fn) => { previewMw = fn; } } });
      for (const bad of [`${base}connect.html?x=1`, `${base}connect.html/`, `${base}%63onnect.html`, `${base}Connect.html`]) {
        const h = {};
        const r = { statusCode: 0, setHeader: (k, v) => { h[k] = v; }, end: vi.fn(), removeHeader: vi.fn() };
        const n = vi.fn();
        previewMw({ method: "GET", url: bad }, r, n);
        expect(n, bad).not.toHaveBeenCalled();
        expect(r.statusCode, bad).toBe(404);
        expect(h["Cross-Origin-Opener-Policy"], bad).toBe("same-origin");
      }
    }
  });
});
