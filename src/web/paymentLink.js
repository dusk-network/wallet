// Standalone web payment-link envelope resolution, tab-local intent persistence,
// and case-insensitive URL parameter cleanup.
//
// Uses @dusk-network/app-core/payment-links's published API to parse both:
// - Wrapped links: `<base>?link=dusk:...` or `<base>dashboard/send?link=dusk:...`
// - Direct https links: `<base>dashboard/send?to=...&amount=...&memo=...&network=...`

import { LINK_UNREADABLE, linkAmount, readPaymentLink } from "@dusk-network/app-core/payment-links";
import { basePathNoTrailingSlash, normalizeBasePath, pathnameForWebRoute, routeFromPathname } from "./routes.js";

export const WEB_LINK_INTENT_KEY = "dusk_web_link_intent_v1";
export const WEB_LINK_WAITS_MS = 10 * 60_000;

const DIRECT_FIELD_SET = /*#__PURE__*/ new Set(["to", "amount", "amountlux", "memo", "label", "network"]);
const STRIP_PARAM_SET = /*#__PURE__*/ new Set(["link", "route", "to", "amount", "amountlux", "memo", "label", "network"]);

function newIntentId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch {
    // fallback below
  }
  return `intent-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function draftFromRead(read, originalHref) {
  if (!read || !read.link) {
    return {
      to: "",
      amountDusk: "",
      memo: "",
      refusedProblem: read?.problem || LINK_UNREADABLE,
      filledFrom: "link",
      filledIn: "link",
      linkUrl: originalHref,
    };
  }
  const { link } = read;
  const amountDusk = linkAmount(link).field;
  const carried = [amountDusk ? "amount" : "", link.memo ? "memo" : ""].filter(Boolean);
  return {
    to: link.to,
    amountDusk,
    memo: link.memo,
    requestChainId: link.chainId || undefined,
    filledFrom: "link",
    filledIn: "link",
    carried,
    carriedTo: link.to,
    linkUrl: originalHref,
  };
}

/**
 * Inspect a standalone web URL and resolve its payment-link envelope BEFORE
 * delegating to app-core's `readPaymentLink()`.
 *
 * Returns `null` for an ordinary navigation URL with no payment link parameters.
 * Returns a draft object (either populated or carrying `refusedProblem`) whenever
 * a wrapped `?link=` or direct `/dashboard/send?...` payment request is present.
 *
 * @param {string} href
 * @param {string | undefined} base
 * @returns {object | null}
 */
export function parseWebPaymentLink(href, base = "/") {
  let url;
  try {
    url = new URL(String(href ?? ""));
  } catch {
    return null;
  }

  const rawEntries = [...url.searchParams.entries()];
  const linkValues = [];
  let directCount = 0;

  for (const [name, value] of rawEntries) {
    const lower = name.toLowerCase();
    if (lower === "link") linkValues.push(value);
    else if (DIRECT_FIELD_SET.has(lower)) directCount += 1;
  }

  if (linkValues.length === 0 && directCount === 0) return null;

  const normBase = normalizeBasePath(base);
  const baseNoSlash = basePathNoTrailingSlash(normBase);
  const underBase =
    normBase === "/"
      ? url.pathname.startsWith("/")
      : url.pathname === baseNoSlash || url.pathname.startsWith(normBase);
  if (!underBase) return null;

  const route = routeFromPathname(url.pathname, normBase);
  const relPath = url.pathname.startsWith(normBase)
    ? url.pathname.slice(normBase.length).replace(/\/+$/, "")
    : "";
  const isSendPath = relPath === "dashboard/send";
  const isRootOrSend = relPath === "" || isSendPath;

  // Mixed wrapped + direct fields (could carry two different recipients/amounts): refuse.
  if (linkValues.length > 0 && directCount > 0) {
    return draftFromRead(null, url.href);
  }

  // Wrapped `?link=...` envelope.
  if (linkValues.length > 0) {
    if (!isRootOrSend) {
      // Conflicting route (e.g. `/settings?link=...`): refuse rather than silently rerouting or dropping.
      return draftFromRead(null, url.href);
    }
    if (linkValues.length > 1) {
      return draftFromRead(null, url.href);
    }
    const rawLink = String(linkValues[0] ?? "").trim();
    if (!rawLink) {
      return draftFromRead(null, url.href);
    }
    const walletUrl = `${url.origin}${basePathNoTrailingSlash(normBase)}`;
    const read = readPaymentLink(rawLink, { walletUrl });
    // Present wrapper that isn't a valid payment link (e.g. `?link=garbage`): explicit refusal.
    if (!read) {
      return draftFromRead(null, url.href);
    }
    return draftFromRead(read, url.href);
  }

  // Direct https-form payment link (`<base>dashboard/send?to=...&amount=...`).
  if (!isSendPath) {
    // Non-Send path with direct fields (e.g. `/settings?to=...`): ignore if not on Send.
    if (route !== "send") return null;
  }

  const walletUrl = `${url.origin}${basePathNoTrailingSlash(normBase)}`;
  // Pass the original href intact so app-core validates case-insensitive duplicate fields,
  // confusable param names, userinfo, and amount encoding.
  const read = readPaymentLink(url.href, { walletUrl });
  if (!read) {
    return draftFromRead(null, url.href);
  }
  return draftFromRead(read, url.href);
}

/**
 * Strip all payment-link parameters (`link`, `route`, `to`, `amount`, `amountLux`,
 * `memo`, `label`, `network`, case-insensitive) from the current window URL via
 * `history.replaceState`, preserving unrelated query parameters and any hash fragment.
 *
 * @param {Window} [win]
 * @returns {boolean} true if any parameter was removed
 */
export function stripWebPaymentParams(win = globalThis.window) {
  try {
    const loc = win?.location;
    const hist = win?.history;
    if (!loc || !hist?.replaceState) return false;
    const raw = new URLSearchParams(loc.search ?? "");
    const kept = new URLSearchParams();
    let removed = false;
    for (const [name, value] of raw.entries()) {
      if (STRIP_PARAM_SET.has(name.toLowerCase())) {
        removed = true;
      } else {
        kept.append(name, value);
      }
    }
    if (!removed) return false;
    const query = kept.toString();
    const hash = loc.hash ?? "";
    hist.replaceState(hist.state ?? null, "", `${loc.pathname}${query ? `?${query}` : ""}${hash}`);
    return true;
  } catch {
    return false;
  }
}

function readStoredIntent(win = globalThis.window) {
  try {
    const raw = win?.sessionStorage?.getItem(WEB_LINK_INTENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.intentId !== "string" || !parsed.draft) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredIntent(intent, win = globalThis.window) {
  try {
    win?.sessionStorage?.setItem(WEB_LINK_INTENT_KEY, JSON.stringify(intent));
  } catch {
    // Session storage unavailable; intent stays in memory only.
  }
}

/** Clear any pending tab-local web payment-link intent. */
export function clearWebPaymentLinkIntent(win = globalThis.window) {
  try {
    win?.sessionStorage?.removeItem(WEB_LINK_INTENT_KEY);
  } catch {
    // ignore
  }
}

/**
 * Initialize a web payment link at page load:
 * - If the current URL contains a payment link envelope, parse it, preserve original
 *   receipt time if matching the stored intent, persist to tab-local `sessionStorage`
 *   tagged with `resetEpoch`, and strip the payment parameters from the URL bar
 *   before any history entries are pushed.
 * - Otherwise, if an unexpired tab-local intent exists for the same `resetEpoch`,
 *   rehydrate it with its original `linkAt` (so reload behind lock/onboarding cannot
 *   extend `WEB_LINK_WAITS_MS` or drop the link after URL stripping).
 *
 * @param {{ win?: Window, base?: string, resetEpoch?: number, now?: number }} [opts]
 * @returns {object | null}
 */
export function initWebPaymentLink({
  win = globalThis.window,
  base = "/",
  resetEpoch = 0,
  now = Date.now(),
} = {}) {
  const href = String(win?.location?.href ?? "");
  const existing = readStoredIntent(win);
  const parsed = href ? parseWebPaymentLink(href, base) : null;

  if (parsed) {
    const samePending =
      existing &&
      existing.resetEpoch === resetEpoch &&
      existing.linkUrl === parsed.linkUrl &&
      Number(existing.linkAt) > 0 &&
      now - Number(existing.linkAt) <= WEB_LINK_WAITS_MS;
    const intentId = samePending ? existing.intentId : newIntentId();
    const linkAt = samePending ? Number(existing.linkAt) : now;
    const draft = { ...parsed, intentId, linkAt };
    writeStoredIntent({ intentId, resetEpoch, linkAt, linkUrl: parsed.linkUrl, draft }, win);
    stripWebPaymentParams(win);
    return draft;
  }

  if (!existing) return null;
  if (existing.resetEpoch !== resetEpoch || !(Number(existing.linkAt) > 0) || now - Number(existing.linkAt) > WEB_LINK_WAITS_MS) {
    clearWebPaymentLinkIntent(win);
    return null;
  }
  // Only rehydrate a stored intent when loading on the send route or base root
  // (e.g. reload behind lock or onboarding); never hijack an explicitly typed URL
  // such as `/settings` or `/dashboard/stake`.
  try {
    const pathname = new URL(href || "https://wallet.invalid/").pathname;
    const normBase = normalizeBasePath(base);
    const sendPath = pathnameForWebRoute("send", normBase);
    const stripped = pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
    const normBaseNoSlash = normBase.length > 1 ? normBase.slice(0, -1) : normBase;
    const onSendOrRoot = stripped === sendPath || stripped === normBaseNoSlash;
    if (!onSendOrRoot) return null;
  } catch {
    return null;
  }
  return { ...existing.draft, intentId: existing.intentId, linkAt: Number(existing.linkAt) };
}
