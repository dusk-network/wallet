// Shared route table and URL helpers for the standalone web target.
// Kept pure (no DOM/browser globals and pure-annotated initializers) so both
// vite.web.config.js and the web bundle share one source of truth while
// extension and Tauri builds tree-shake this module away completely.

/**
 * Bookmarkable top-level routes exposed in standalone web URLs under the deploy base path.
 * Path segments align with @dusk-network/app-core/payment-links (`/dashboard/send`) and existing web URLs.
 */
export const WEB_PUBLIC_ROUTES = /*#__PURE__*/ Object.freeze([
  /*#__PURE__*/ Object.freeze({ route: "home", path: "dashboard", title: "Dashboard" }),
  /*#__PURE__*/ Object.freeze({ route: "activity", path: "dashboard/transactions", title: "Activity" }),
  /*#__PURE__*/ Object.freeze({ route: "send", path: "dashboard/send", title: "Send" }),
  /*#__PURE__*/ Object.freeze({ route: "receive", path: "dashboard/receive", title: "Receive" }),
  /*#__PURE__*/ Object.freeze({ route: "convert", path: "dashboard/allocate", title: "Shield" }),
  /*#__PURE__*/ Object.freeze({ route: "stake", path: "dashboard/stake", title: "Stake" }),
  /*#__PURE__*/ Object.freeze({ route: "contacts", path: "dashboard/contacts", title: "Contacts" }),
  /*#__PURE__*/ Object.freeze({ route: "options", path: "settings", title: "Settings" }),
]);

let routeByPathCache = null;
let entryByRouteCache = null;
let publicNamesCache = null;

function routeByPath() {
  if (!routeByPathCache) routeByPathCache = new Map(WEB_PUBLIC_ROUTES.map((entry) => [entry.path, entry]));
  return routeByPathCache;
}

function entryByRoute() {
  if (!entryByRouteCache) entryByRouteCache = new Map(WEB_PUBLIC_ROUTES.map((entry) => [entry.route, entry]));
  return entryByRouteCache;
}

export function isWebPublicRoute(route) {
  if (!publicNamesCache) publicNamesCache = new Set(WEB_PUBLIC_ROUTES.map((entry) => entry.route));
  return publicNamesCache.has(route);
}

/**
 * Normalize a Vite BASE_URL / deploy base path to start and end with `/`.
 * @param {string | undefined} raw
 * @returns {string}
 */
export function normalizeBasePath(raw) {
  const s = String(raw ?? "/").trim();
  if (!s || s === "/") return "/";
  const stripped = s.replace(/^\/+|\/+$/g, "");
  return stripped ? `/${stripped}/` : "/";
}

/**
 * Remove trailing slash from a normalized base path (`/` -> `""`, `/wallet/` -> `/wallet`).
 * Used when building `walletUrl` for `@dusk-network/app-core/payment-links`.
 * @param {string | undefined} base
 * @returns {string}
 */
export function basePathNoTrailingSlash(base) {
  const norm = normalizeBasePath(base);
  return norm === "/" ? "" : norm.slice(0, -1);
}

/**
 * Check whether a raw HTTP request pathname (no decoding applied) is an exact
 * allowlisted standalone web route under `base` (with at most one trailing slash).
 * Rejects unknown paths, encoded segments, case variants, extra slashes, and extension filenames.
 * @param {string} rawPathname
 * @param {string | undefined} base
 * @returns {boolean}
 */
export function isAllowedWebRoutePath(rawPathname, base = "/") {
  const pathname = String(rawPathname ?? "");
  const normBase = normalizeBasePath(base);
  if (pathname === normBase) return true;
  if (normBase !== "/" && pathname === normBase.slice(0, -1)) return true;
  if (!pathname.startsWith(normBase)) return false;

  const tail = pathname.slice(normBase.length);
  if (!tail || tail.startsWith("/") || tail.includes("//")) return false;
  const rel = tail.endsWith("/") ? tail.slice(0, -1) : tail;
  if (rel.endsWith("/")) return false; // More than one trailing slash.
  return routeByPath().has(rel);
}

/**
 * Resolve a browser `location.pathname` under `base` to an allowlisted public route name.
 * Unknown paths default safely to `"home"` (never to an ephemeral review/confirm route).
 * @param {string} pathname
 * @param {string | undefined} base
 * @returns {string}
 */
export function routeFromPathname(pathname, base = "/") {
  const path = String(pathname ?? "/");
  const normBase = normalizeBasePath(base);
  if (!path.startsWith(normBase)) return "home";
  const rel = path.slice(normBase.length).replace(/\/+$/, "");
  if (!rel) return "home";
  return routeByPath().get(rel)?.route ?? "home";
}

/**
 * Map any internal UI route (including ephemeral sub-flows) to its bookmarkable parent route,
 * or `""` for root onboarding/locked screens.
 * @param {string} route
 * @param {{ txDetailFrom?: string | null, sentDoneRoute?: string | null, contactsMode?: string | null }} [ctx]
 * @returns {string}
 */
export function publicParentRouteOf(route, ctx = {}) {
  const r = String(route ?? "home");
  if (r === "contacts" && ctx.contactsMode === "pick") return "send";
  if (isWebPublicRoute(r)) return r;

  if (r === "confirm") return "send";
  if (r === "sent") {
    return ctx.sentDoneRoute && isWebPublicRoute(ctx.sentDoneRoute) ? ctx.sentDoneRoute : "home";
  }
  if (r === "convert_confirm") return "convert";
  if (r === "stake_confirm" || r === "sozu_confirm") return "stake";
  if (r === "tx") {
    if (ctx.txDetailFrom === "activity") return "activity";
    if (ctx.txDetailFrom === "contacts") return "contacts";
    return "home";
  }
  if (
    r === "asset_add_token" ||
    r === "asset_add_nft" ||
    r === "asset_token" ||
    r === "asset_token_confirm" ||
    r === "asset_nft"
  ) {
    return "home";
  }
  if (
    r === "wallet_add" ||
    r === "wallet_add_phrase" ||
    r === "wallet_add_confirm" ||
    r === "wallet_add_import" ||
    r === "wallet_remove" ||
    r === "wallet_reset" ||
    r === "change_password" ||
    r === "send_password" ||
    r === "recovery_phrase" ||
    r === "check_words"
  ) {
    return "options";
  }
  // Onboarding and restore live at the base root.
  if (r.startsWith("onboard_") || r === "restore") return "";
  return "home";
}

/**
 * Build the clean pathname under `base` for a given public route (or `""` for root).
 * @param {string} publicRoute
 * @param {string | undefined} base
 * @returns {string}
 */
export function pathnameForWebRoute(publicRoute, base = "/") {
  const normBase = normalizeBasePath(base);
  if (!publicRoute) return normBase;
  const entry = entryByRoute().get(publicRoute);
  if (!entry) return normBase;
  return `${normBase}${entry.path}`;
}

/**
 * Derive the document `<title>` strictly from the screen currently shown.
 * @param {{ route: string, hasVault?: boolean, isUnlocked?: boolean, waitingLink?: boolean, txDetailFrom?: string | null, sentDoneRoute?: string | null, contactsMode?: string | null }} screen
 * @returns {string}
 */
export function titleForWebScreen({
  route,
  hasVault = false,
  isUnlocked = false,
  waitingLink = false,
  txDetailFrom = null,
  sentDoneRoute = null,
  contactsMode = null,
} = {}) {
  if ((!hasVault || !isUnlocked) && route !== "options" && route !== "wallet_reset") {
    return waitingLink ? "Payment request · Dusk Wallet" : "Dusk Wallet";
  }
  const parent = publicParentRouteOf(route, { txDetailFrom, sentDoneRoute, contactsMode });
  const label = entryByRoute().get(parent)?.title ?? "";
  return label ? `${label} · Dusk Wallet` : "Dusk Wallet";
}
