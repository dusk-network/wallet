import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isAllowedWebAsset,
  normalizeWebBase,
  stubTauriPlugin,
  WEB_PUBLIC_ASSETS,
  WEB_SECURITY_HEADERS,
} from "../vite.web.config.js";
import { assetUrl } from "./platform/assets.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("standalone build:web config", () => {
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
    for (const forbidden of ["manifest.json", "popup.html", "full.html", "options.html", "notification.html", "offscreen.html", "engine.html", "icons/dusk-extension-icon.svg"]) {
      expect(WEB_PUBLIC_ASSETS).not.toContain(forbidden);
    }
    expect(WEB_PUBLIC_ASSETS).toContain("ui.css");
    expect(WEB_PUBLIC_ASSETS).toContain("wallet_core-1.7.1.wasm");
    expect(WEB_PUBLIC_ASSETS).toContain("exu-sandbox-worker.js");

    const csp = WEB_SECURITY_HEADERS["Content-Security-Policy"];
    expect(WEB_SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(WEB_SECURITY_HEADERS["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("http://[::1]:*");
    expect(csp).toContain("ws://[::1]:*");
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
});
