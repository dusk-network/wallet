// Standalone web payment-link envelope resolution, tab-local intent persistence,
// and case-insensitive URL parameter cleanup.

import { LINK_UNREADABLE, linkAmount, readPaymentLink } from "@dusk-network/app-core/payment-links";
import { basePathNoTrailingSlash, normalizeBasePath, pathnameForWebRoute, routeFromPathname } from "./routes.js";

export const WEB_LINK_INTENT_KEY = "dusk_web_link_intent_v1";
export const WEB_LINK_WAITS_MS = 10 * 60_000;

const DIRECT_FIELDS = /*#__PURE__*/ new Set(["to", "amount", "amountlux", "memo", "label", "network"]);
const STRIP_PARAMS = /*#__PURE__*/ new Set(["link", "route", "to", "amount", "amountlux", "memo", "label", "network"]);

function newIntentId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch {}
  return `intent-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function draftFromRead(read, linkUrl) {
  if (!read?.link) {
    return {
      to: "",
      amountDusk: "",
      memo: "",
      refusedProblem: read?.problem || LINK_UNREADABLE,
      filledFrom: "link",
      filledIn: "link",
      linkUrl,
    };
  }
  const { link } = read;
  const amountDusk = linkAmount(link).field;
  return {
    to: link.to,
    amountDusk,
    memo: link.memo,
    requestChainId: link.chainId || undefined,
    filledFrom: "link",
    filledIn: "link",
    carried: [amountDusk ? "amount" : "", link.memo ? "memo" : ""].filter(Boolean),
    carriedTo: link.to,
    linkUrl,
  };
}

export function parseWebPaymentLink(href, base = "/") {
  let url;
  try {
    url = new URL(String(href ?? ""));
  } catch {
    return null;
  }

  const linkValues = [];
  let directCount = 0;
  for (const [name, value] of url.searchParams.entries()) {
    const lower = name.toLowerCase();
    if (lower === "link") linkValues.push(value);
    else if (DIRECT_FIELDS.has(lower)) directCount += 1;
  }
  if (!linkValues.length && !directCount) return null;

  const normBase = normalizeBasePath(base);
  const baseNoSlash = basePathNoTrailingSlash(normBase);
  const underBase = normBase === "/" ? url.pathname.startsWith("/") : url.pathname === baseNoSlash || url.pathname.startsWith(normBase);
  if (!underBase) return null;

  const relPath = url.pathname.startsWith(normBase) ? url.pathname.slice(normBase.length).replace(/\/+$/, "") : "";
  const isSendPath = relPath === "dashboard/send";
  const walletUrl = `${url.origin}${baseNoSlash}`;

  // Mixed wrapped + direct fields (could carry two different recipients/amounts): refuse.
  if (linkValues.length && directCount) return draftFromRead(null, url.href);

  if (linkValues.length) {
    const rawLink = linkValues.length === 1 && (relPath === "" || isSendPath) ? String(linkValues[0] ?? "").trim() : "";
    return draftFromRead(rawLink ? readPaymentLink(rawLink, { walletUrl }) : null, url.href);
  }

  if (!isSendPath && routeFromPathname(url.pathname, normBase) !== "send") return null;
  return draftFromRead(readPaymentLink(url.href, { walletUrl }), url.href);
}

export function stripWebPaymentParams(win = globalThis.window) {
  try {
    const loc = win?.location;
    const hist = win?.history;
    if (!loc || !hist?.replaceState) return false;
    const kept = new URLSearchParams();
    let removed = false;
    for (const [name, value] of new URLSearchParams(loc.search ?? "").entries()) {
      if (STRIP_PARAMS.has(name.toLowerCase())) removed = true;
      else kept.append(name, value);
    }
    if (!removed) return false;
    const query = kept.toString();
    hist.replaceState(hist.state ?? null, "", `${loc.pathname}${query ? `?${query}` : ""}${loc.hash ?? ""}`);
    return true;
  } catch {
    return false;
  }
}

function readStoredIntent(win) {
  try {
    const parsed = JSON.parse(win?.sessionStorage?.getItem(WEB_LINK_INTENT_KEY) || "null");
    return parsed && typeof parsed === "object" && typeof parsed.intentId === "string" && parsed.draft ? parsed : null;
  } catch {
    return null;
  }
}

export function clearWebPaymentLinkIntent(win = globalThis.window) {
  try {
    win?.sessionStorage?.removeItem(WEB_LINK_INTENT_KEY);
  } catch {}
}

export function initWebPaymentLink({ win = globalThis.window, base = "/", resetEpoch = 0, now = Date.now() } = {}) {
  const href = String(win?.location?.href ?? "");
  const existing = readStoredIntent(win);
  const parsed = href ? parseWebPaymentLink(href, base) : null;
  const freshExisting =
    existing &&
    existing.resetEpoch === resetEpoch &&
    Number(existing.linkAt) > 0 &&
    now - Number(existing.linkAt) <= WEB_LINK_WAITS_MS;

  if (parsed) {
    const samePending = freshExisting && existing.linkUrl === parsed.linkUrl;
    const intentId = samePending ? existing.intentId : newIntentId();
    const linkAt = samePending ? Number(existing.linkAt) : now;
    const draft = { ...parsed, intentId, linkAt };
    try {
      win?.sessionStorage?.setItem(WEB_LINK_INTENT_KEY, JSON.stringify({ intentId, resetEpoch, linkAt, linkUrl: parsed.linkUrl, draft }));
    } catch {}
    stripWebPaymentParams(win);
    return draft;
  }

  if (!existing) return null;
  if (!freshExisting) {
    clearWebPaymentLinkIntent(win);
    return null;
  }
  // Only rehydrate on the send route or base root; never hijack an explicitly typed route.
  try {
    const pathname = new URL(href || "https://wallet.invalid/").pathname;
    const stripped = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
    const normBase = normalizeBasePath(base);
    if (stripped !== pathnameForWebRoute("send", normBase) && stripped !== (basePathNoTrailingSlash(normBase) || "/")) {
      return null;
    }
  } catch {
    return null;
  }
  return { ...existing.draft, intentId: existing.intentId, linkAt: Number(existing.linkAt) };
}
