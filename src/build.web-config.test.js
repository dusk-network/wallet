import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeWebBase, stubTauriPlugin, WEB_PUBLIC_ASSETS, WEB_SECURITY_HEADERS } from "../vite.web.config.js";
import { assetUrl } from "./platform/assets.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("standalone build:web config", () => {
  it("normalizes DUSK_WEB_BASE and rejects schemes, traversal, queries, and whitespace", () => {
    expect(normalizeWebBase(undefined)).toBe("/");
    expect(normalizeWebBase("")).toBe("/");
    expect(normalizeWebBase("/")).toBe("/");
    expect(normalizeWebBase("/wallet")).toBe("/wallet/");
    expect(normalizeWebBase("/wallet/")).toBe("/wallet/");
    expect(normalizeWebBase("apps/wallet")).toBe("/apps/wallet/");

    for (const bad of ["https://evil.example/wallet", "javascript:alert(1)", "../escape", "/wallet?x=1", "/wallet#hash", "/bad path"]) {
      expect(() => normalizeWebBase(bad), bad).toThrow(TypeError);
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

    expect(WEB_SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(WEB_SECURITY_HEADERS["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(WEB_SECURITY_HEADERS["Content-Security-Policy"]).toContain("worker-src 'self'");
    expect(WEB_SECURITY_HEADERS["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(WEB_SECURITY_HEADERS["Content-Security-Policy"]).not.toContain("blob:");

    const webConfig = await readFile(path.resolve(process.cwd(), "vite.web.config.js"), "utf8");
    expect(webConfig).toContain('__DUSK_BACKEND__: JSON.stringify("local")');
    expect(webConfig).toContain('__DUSK_TARGET__: JSON.stringify("web")');
    expect(webConfig).toContain("sourcemap: false");
    expect(webConfig).toContain('publicDir: command === "serve" ? "public" : false');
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
