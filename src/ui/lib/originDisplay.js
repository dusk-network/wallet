import { parse } from "tldts";

import { h, hostBreakNodes } from "./dom.js";

const SCHEME_RE = /^([a-z][a-z0-9+.-]*:\/\/)/i;
const PORT_RE = /(:\d+)$/;
const TRAILING_DOTS_RE = /(\.+)$/;

function extractHostname(originOrHost) {
  const raw = String(originOrHost ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(SCHEME_RE.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return raw.replace(SCHEME_RE, "").replace(PORT_RE, "").replace(/^\[|\]$/g, "");
  }
}

/**
 * True when any DNS label of an origin or display host uses Punycode (`xn--`),
 * including Unicode origins that URL parsing converts to A-labels.
 * @param {string} originOrHost
 * @returns {boolean}
 */
export function hasPunycodeHost(originOrHost) {
  const hostname = extractHostname(originOrHost);
  if (!hostname) return false;
  return hostname.split(".").some((label) => label.toLowerCase().startsWith("xn--"));
}

/**
 * Split a display host (as returned by `siteName()`) into muted leading
 * scheme/subdomains (`prefix`), emphasized registrable owner (`owner`), and
 * muted trailing dots/`:port` (`suffix`) such that `prefix + owner + suffix === displayHost`.
 * @param {string} displayHost
 * @returns {{ prefix: string, owner: string, suffix: string, hasPunycode: boolean }}
 */
export function splitSiteHost(displayHost) {
  const raw = String(displayHost ?? "");
  if (!raw) return { prefix: "", owner: "", suffix: "", hasPunycode: false };

  const schemeMatch = raw.match(SCHEME_RE);
  const scheme = schemeMatch ? schemeMatch[1] : "";
  const afterScheme = raw.slice(scheme.length);

  const portMatch = afterScheme.match(PORT_RE);
  const port = portMatch ? portMatch[1] : "";
  const hostWithDots = port ? afterScheme.slice(0, -port.length) : afterScheme;

  const dotsMatch = hostWithDots.match(TRAILING_DOTS_RE);
  const trailingDots = dotsMatch ? dotsMatch[1] : "";
  const host = trailingDots ? hostWithDots.slice(0, -trailingDots.length) : hostWithDots;
  const suffix = trailingDots + port;

  if (!host) {
    return { prefix: scheme, owner: "", suffix, hasPunycode: false };
  }

  const hasPunycode = host.split(".").some((label) => label.toLowerCase().startsWith("xn--"));

  // IPv4/IPv6 literals (including bracketed `[::1]`) and bare `localhost` highlight the whole host.
  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const parsed = parse(bareHost, { allowPrivateDomains: true, detectIp: true });

  if (parsed.isIp || !parsed.domain) {
    return { prefix: scheme, owner: host, suffix, hasPunycode };
  }

  const domain = parsed.domain.toLowerCase();
  const lowerHost = host.toLowerCase();

  if (lowerHost === domain) {
    return { prefix: scheme, owner: host, suffix, hasPunycode };
  }

  if (lowerHost.endsWith(`.${domain}`)) {
    const splitAt = host.length - domain.length;
    return {
      prefix: scheme + host.slice(0, splitAt),
      owner: host.slice(splitAt),
      suffix,
      hasPunycode,
    };
  }

  return { prefix: scheme, owner: host, suffix, hasPunycode };
}

/**
 * Render a display host with soft label wrap points (`<wbr>`) and visual
 * emphasis on the registrable owner (`eTLD+1`) while preserving exact
 * `textContent` / copy-paste fidelity.
 * @param {string} displayHost
 * @returns {Array<string | HTMLElement>}
 */
export function siteHostNodes(displayHost) {
  const { prefix, owner, suffix } = splitSiteHost(displayHost);
  const nodes = [];
  if (prefix) {
    nodes.push(h("span", { class: "site-host__muted" }, hostBreakNodes(prefix)));
    if (prefix.endsWith(".") && owner) nodes.push(h("wbr"));
  }
  if (owner) {
    nodes.push(h("span", { class: "site-host__owner" }, hostBreakNodes(owner)));
  }
  if (suffix) {
    if (owner && suffix.startsWith(":")) nodes.push(h("wbr"));
    nodes.push(h("span", { class: "site-host__muted" }, hostBreakNodes(suffix)));
  }
  return nodes;
}
