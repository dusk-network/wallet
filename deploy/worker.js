import { isAllowedWebRoutePath } from "../src/web/routes.js";
import { WEB_SECURITY_HEADERS, isAllowedBuiltWebAsset, webConnectPath } from "../src/web/site.js";

const BASE = "/wallet/";
export const HEADERS = Object.freeze({
  ...WEB_SECURITY_HEADERS,
  "Strict-Transport-Security": "max-age=31536000",
});

// Assets must run after the Worker even for existing files, so maintenance and
// method checks apply to the entire wallet. Disable automatic HTML redirects
// to keep the popup URL exact and serve payment requests in one hop.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const rootAsset = url.pathname === "/favicon.ico" || url.pathname === "/robots.txt";
    if (rootAsset) url.pathname = BASE + url.pathname.slice(1);
    const path = url.pathname;
    const head = request.method === "HEAD";
    const headers = env.NETWORK === "mainnet" ? HEADERS : { ...HEADERS, "X-Robots-Tag": "noindex" };
    const answer = (status, extra, body = null) => new Response(head ? null : body, {
      status, headers: { ...headers, "Cache-Control": "no-store", ...extra },
    });
    const redirect = location => answer(302, { Location: location });

    if (request.method !== "GET" && !head) return answer(405, { Allow: "GET, HEAD" });

    if (path === "/.well-known/assetlinks.json") {
      const certs = (env.ANDROID_CERTS ?? "").split(",").map(cert => cert.trim()).filter(Boolean);
      if (!certs.length) return answer(404);
      return answer(200, {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600",
      }, JSON.stringify([{
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "network.dusk.wallet",
          sha256_cert_fingerprints: certs,
        },
      }]));
    }
    if (/^\/explorer(\/|$)/.test(path)) return env.EXPLORER ? redirect(env.EXPLORER + path + url.search) : answer(404);
    // The host root always points to the wallet, which serves the maintenance response.
    if (path === "/") return answer(301, { Location: BASE + url.search });
    if (path !== "/wallet" && !path.startsWith(BASE)) return answer(404);
    if (env.MAINTENANCE === "true") {
      return answer(503, { "Retry-After": "300", "Content-Type": "text/plain; charset=utf-8" },
        "Dusk Wallet is undergoing maintenance. Please try again in five minutes.");
    }

    const rel = path.slice(BASE.length);
    if (/^dashboard\/(?:bridge(?:\/.*)?|migrate\/?)$/.test(rel)) return redirect(env.BRIDGE ? env.BRIDGE + "/" : BASE);
    if (/^(?:setup(?:\/.*)?|(?:unlock|forced-logout|maintenance|wallets\/add)\/?)$/.test(rel)) return redirect(BASE);
    if (/^settings\/(?:password|check-words|remove-wallet)\/?$/.test(rel)) return redirect(BASE + "settings");

    const connect = path === webConnectPath(BASE);
    const page = isAllowedWebRoutePath(path, BASE);
    if (connect && url.search) return answer(404);
    if (!page && !connect && !isAllowedBuiltWebAsset(rel)) return answer(404);

    if (page) url.pathname = path.replace(/\/?$/, "/index.html");
    const asset = await env.ASSETS.fetch(page || rootAsset ? new Request(url, request) : request);
    if (!asset.ok && asset.status !== 304) return answer(asset.status === 404 ? 404 : 502);

    const response = new Response(asset.body, asset);
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    const immutable = !page && !connect && (/^(?:chunks|assets)\//.test(rel) || /^wallet_core-[A-Za-z0-9._-]+\.wasm$/.test(rel));
    response.headers.set("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
    if (connect) response.headers.delete("Cross-Origin-Opener-Policy");
    return response;
  },
};
