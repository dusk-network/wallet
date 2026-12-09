// Shared route table and URL helpers for the standalone web target.
// Pure (no DOM globals, pure-annotated) so vite.web.config.js and the web bundle
// share one source of truth while extension and Tauri builds tree-shake it away.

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

const byPath = (path) => WEB_PUBLIC_ROUTES.find((e) => e.path === path);
const byRoute = (route) => WEB_PUBLIC_ROUTES.find((e) => e.route === route);

export const isWebPublicRoute = (route) => Boolean(byRoute(route));

export function normalizeBasePath(raw) {
  const s = String(raw ?? "/").trim().replace(/^\/+|\/+$/g, "");
  return s ? `/${s}/` : "/";
}

export function basePathNoTrailingSlash(base) {
  const norm = normalizeBasePath(base);
  return norm === "/" ? "" : norm.slice(0, -1);
}

// Exact raw pathname allowlist (no decoding; at most one trailing slash).
export function isAllowedWebRoutePath(rawPathname, base = "/") {
  const pathname = String(rawPathname ?? "");
  const normBase = normalizeBasePath(base);
  if (pathname === normBase || (normBase !== "/" && pathname === normBase.slice(0, -1))) return true;
  if (!pathname.startsWith(normBase)) return false;
  const tail = pathname.slice(normBase.length);
  if (!tail || tail.startsWith("/") || tail.includes("//")) return false;
  const rel = tail.endsWith("/") ? tail.slice(0, -1) : tail;
  return !rel.endsWith("/") && Boolean(byPath(rel));
}

export function routeFromPathname(pathname, base = "/") {
  const path = String(pathname ?? "/");
  const normBase = normalizeBasePath(base);
  if (!path.startsWith(normBase)) return "home";
  const rel = path.slice(normBase.length).replace(/\/+$/, "");
  return rel ? (byPath(rel)?.route ?? "home") : "home";
}

const OPTIONS_CHILDREN = /*#__PURE__*/ new Set([
  "wallet_add",
  "wallet_add_phrase",
  "wallet_add_confirm",
  "wallet_add_import",
  "wallet_remove",
  "wallet_reset",
  "change_password",
  "send_password",
  "recovery_phrase",
  "check_words",
]);

export function publicParentRouteOf(route, ctx = {}) {
  const r = String(route ?? "home");
  if (r === "contacts" && ctx.contactsMode === "pick") return "send";
  if (isWebPublicRoute(r)) return r;
  if (r === "confirm") return "send";
  if (r === "sent") return isWebPublicRoute(ctx.sentDoneRoute) ? ctx.sentDoneRoute : "home";
  if (r === "convert_confirm") return "convert";
  if (r === "stake_confirm" || r === "sozu_confirm") return "stake";
  if (r === "tx") return ctx.txDetailFrom === "activity" || ctx.txDetailFrom === "contacts" ? ctx.txDetailFrom : "home";
  if (OPTIONS_CHILDREN.has(r)) return "options";
  if (r.startsWith("onboard_") || r === "restore") return "";
  return "home";
}

export function pathnameForWebRoute(publicRoute, base = "/") {
  const normBase = normalizeBasePath(base);
  const entry = publicRoute ? byRoute(publicRoute) : null;
  return entry ? `${normBase}${entry.path}` : normBase;
}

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
  const label = byRoute(publicParentRouteOf(route, { txDetailFrom, sentDoneRoute, contactsMode }))?.title ?? "";
  return label ? `${label} · Dusk Wallet` : "Dusk Wallet";
}
