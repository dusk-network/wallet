import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { networks } from "@dusk-network/networks";
import worker, { HEADERS } from "../deploy/worker.js";
import deployments from "../deploy/deployments.json" with { type: "json" };
import { WEB_PUBLIC_ROUTES } from "../src/web/routes.js";
import { WEB_SECURITY_HEADERS } from "../src/web/site.js";

const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url)));
const vars = config.env.testnet.vars;
const origin = "https://apps.testnet.dusk.network";
const immutable = "public, max-age=31536000, immutable";
const asset = vi.fn(async request => new Response(request.method === "HEAD" ? null : "asset", {
  headers: { "Cross-Origin-Opener-Policy": "same-origin", ETag: '"etag"' },
}));
const ask = (path, method = "GET", env = {}) =>
  worker.fetch(new Request(origin + path, { method }), { ...vars, ASSETS: { fetch: asset }, ...env });

function strict(response, status, cache = "no-store") {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe(cache);
  for (const [key, value] of Object.entries(HEADERS)) expect(response.headers.get(key)).toBe(value);
}

it("runs before every asset with exact HTML handling and registry-backed hosts", () => {
  expect(config.assets).toMatchObject({ run_worker_first: true, html_handling: "none", not_found_handling: "none", binding: "ASSETS" });
  expect(HEADERS).toEqual({ ...WEB_SECURITY_HEADERS, "Strict-Transport-Security": "max-age=31536000" });
  expect(HEADERS["X-Content-Type-Options"]).toBe("nosniff");
  expect(HEADERS["Content-Security-Policy"]).toContain("connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*;");
  for (const [site, settings] of Object.entries(deployments)) {
    const network = settings.DUSK_WEB_DEFAULT_NETWORK;
    const net = networks[network];
    expect(site).toBe(net.apps.wallet + "/");
    expect(config.env[network]).toMatchObject({
      name: "web-wallet-" + network,
      routes: [{ pattern: new URL(net.apps.wallet).host, custom_domain: true }],
      vars: {
        NETWORK: network,
        MAINTENANCE: "false",
        EXPLORER: net.apps.explorer,
        BRIDGE: net.apps.bridge ?? "",
      },
    });
  }
});

it.each(["POST", "PUT", "DELETE", "OPTIONS", "PATCH"])("refuses %s before routing", async method => {
  for (const path of ["/", "/favicon.ico", "/robots.txt", "/wallet/", "/wallet/index.js", "/wallet/connect.html", "/explorer", "/.well-known/assetlinks.json"]) {
    const response = await ask(path, method);
    strict(response, 405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
  }
});

it.each(["GET", "HEAD"])("redirects the root and serves only the two host assets for %s", async method => {
  for (const { vars: env } of Object.values(config.env)) {
    const robots = env.NETWORK === "mainnet" ? null : "noindex";
    for (const query of ["", "?x=a%2Bb&y=1"]) {
      const response = await ask("/" + query, method, env);
      strict(response, 301);
      expect(response.headers.get("Location")).toBe("/wallet/" + query);
      expect(response.headers.get("X-Robots-Tag")).toBe(robots);
      expect(response.body).toBeNull();
    }
    for (const file of ["favicon.ico", "robots.txt"]) {
      const response = await ask("/" + file, method, env);
      strict(response, 200, "no-cache");
      expect(response.headers.get("X-Robots-Tag")).toBe(robots);
      const [req] = asset.mock.lastCall;
      expect(req.url).toBe(origin + "/wallet/" + file);
      expect(req.method).toBe(method);
      expect(await response.text()).toBe(method === "HEAD" ? "" : "asset");
    }
  }
});

it.each(["GET", "HEAD"])("serves only public routes and keeps the query for %s", async method => {
  for (const path of ["", ...WEB_PUBLIC_ROUTES.map(route => "/" + route.path)]) {
    for (const slash of ["", "/"]) {
      const query = "?to=alice.dusk&memo=a%2Bb";
      const response = await ask("/wallet" + path + slash + query, method);
      strict(response, 200, "no-cache");
      const [req] = asset.mock.lastCall;
      expect(req.method).toBe(method);
      expect(req.url).toBe(origin + "/wallet" + path + "/index.html" + query);
      expect(await response.text()).toBe(method === "HEAD" ? "" : "asset");
    }
  }
});

it("sets no-cache on unhashed entries and immutable on hashed bundles and versioned wasm", async () => {
  for (const path of ["index.js", "connect.js", "theme-init.js", "service-worker.js",
    "ui.css", "notification.css", "build-manifest.json",
    "drivers/transfer.wasm", "fonts/inter.woff2", "icons/dusk-32.png"]) {
    strict(await ask("/wallet/" + path), 200, "no-cache");
  }
  for (const path of ["chunks/app-B7W9s4i1.js", "assets/logo-V38N.png", "assets/exu-sandbox-worker-CZ0dWZKn.js", "wallet_core-1.7.1.wasm"]) {
    strict(await ask("/wallet/" + path), 200, immutable);
  }
});

it.each(["mainnet", "testnet", "devnet"])("exempts only the exact connect window on %s", async network => {
  const response = await ask("/wallet/connect.html", "GET", config.env[network].vars);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("asset");
  expect(response.headers.get("ETag")).toBe('"etag"');
  expect(response.headers.get("Cache-Control")).toBe("no-cache");
  expect(response.headers.get("X-Robots-Tag")).toBe(network === "mainnet" ? null : "noindex");
  for (const [key, value] of Object.entries(HEADERS)) {
    expect(response.headers.get(key)).toBe(key === "Cross-Origin-Opener-Policy" ? null : value);
  }
  expect((await ask("/wallet/connect.html", "HEAD")).headers.has("Cross-Origin-Opener-Policy")).toBe(false);
  strict(await ask("/wallet/connect.html", "GET", { ASSETS: { fetch: () => new Response(null, { status: 404 }) } }), 404);
});

it("rejects unknown pages, extension files, aliases and query-bearing connect URLs before asset lookup", async () => {
  asset.mockClear();
  for (const path of ["/favicon.ico/", "/robots.txt/", "/favicon.png", "/index.js", "/explorers", "/walletish", "/wallet/index.html", "/wallet/dashboard/send/index.html",
    "/wallet/connect.html?state=1", "/wallet/connect", "/wallet/connect.html/",
    "/wallet/%63onnect.html", "/wallet//connect.html", "/wallet/dashboard/SEND", "/wallet/dashboard/send//",
    "/wallet/settings/unknown", "/wallet/dashboard/bridges", "/wallet/dashboard/migrate/child", "/wallet/manifest.json",
    "/wallet/popup.html", "/wallet/nope.wasm", "/wallet/nope.css", "/wallet/bad.js", "/wallet/exu-sandbox-worker.js", "/wallet/chunks/file.js.map"]) {
    strict(await ask(path), 404);
  }
  expect(asset).not.toHaveBeenCalled();
  const missing = { ASSETS: { fetch: () => new Response(null, { status: 404 }) } };
  for (const path of ["chunks/lost.js", "assets/lost.css", "drivers/lost.wasm"]) strict(await ask("/wallet/" + path, "GET", missing), 404);
});

it("redirects legacy routes without forwarding wallet parameters, falling back to /wallet/ where no bridge exists", async () => {
  for (const { vars: envVars } of Object.values(config.env)) {
    const bridgeTarget = envVars.BRIDGE ? envVars.BRIDGE + "/" : "/wallet/";
    for (const [location, paths] of [
      [bridgeTarget, ["dashboard/bridge", "dashboard/bridge/in", "dashboard/migrate"]],
      ["/wallet/", ["setup", "setup/create/phrase", "unlock", "forced-logout", "maintenance", "wallets/add"]],
      ["/wallet/settings", ["settings/password", "settings/check-words", "settings/remove-wallet"]],
    ]) {
      for (const path of paths) {
        for (const suffix of ["", "/"]) {
          const response = await ask("/wallet/" + path + suffix + "?to=alice.dusk", "GET", envVars);
          strict(response, 302);
          expect(response.headers.get("Location")).toBe(location);
        }
      }
    }
  }
  // Misconfigured missing EXPLORER fails closed with 404 instead of redirecting to "undefined/...".
  strict(await ask("/explorer", "GET", { EXPLORER: "" }), 404);
});

it("keeps explorer redirects and Android statements live during maintenance", async () => {
  const maintenance = { MAINTENANCE: "true" };
  const root = await ask("/", "GET", maintenance);
  strict(root, 301);
  expect(root.headers.get("Location")).toBe("/wallet/");
  for (const path of ["/favicon.ico", "/robots.txt", "/wallet", "/wallet/", "/wallet/dashboard/bridge", "/wallet/connect.html", "/wallet/index.js"]) {
    const response = await ask(path, "GET", maintenance);
    strict(response, 503);
    expect(response.headers.get("Retry-After")).toBe("300");
    expect(await response.text()).toContain("maintenance");
    expect((await ask(path, "HEAD", maintenance)).body).toBeNull();
  }
  for (const path of ["/explorer", "/explorer/block/32?tx=a%2Bb"]) {
    const response = await ask(path, "HEAD", maintenance);
    strict(response, 302);
    expect(response.headers.get("Location")).toBe(vars.EXPLORER + path);
  }
  const path = "/.well-known/assetlinks.json";
  const response = await ask(path, "GET", maintenance);
  strict(response, 200, "public, max-age=3600");
  expect(await response.json()).toEqual([{
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: "network.dusk.wallet", sha256_cert_fingerprints: [vars.ANDROID_CERTS] },
  }]);
  expect((await ask(path, "HEAD")).body).toBeNull();
  for (const network of ["mainnet", "devnet"]) strict(await ask(path, "GET", config.env[network].vars), 404);
});
