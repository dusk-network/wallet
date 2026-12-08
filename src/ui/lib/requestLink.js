import { linkAmount, pastedDuskNames, readPastedLink, readPaymentLink } from "@dusk-network/app-core/payment-links";

import { chainIdFromNodeUrl } from "../../shared/chain.js";
import { chainIdForNode } from "../../shared/nodeNetwork.js";
import { clearWebPaymentLinkIntent, stripWebPaymentParams } from "../../web/paymentLink.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

/**
 * The chain the wallet signs for on a node, by which a request is its network's or not.
 * @param {string} [nodeUrl]
 */
export const walletChainOf = (nodeUrl) => chainIdForNode(String(nodeUrl ?? "")) ?? chainIdFromNodeUrl(String(nodeUrl ?? ""));

/**
 * A request link as Send reads it on the wallet's network, pasted, scanned or
 * opened alike (app-core's readPaymentLink, as the web wallet reads it): what
 * it fills in, or why it fills in nothing, a memo with a line break too, which
 * would go on one line and match no request made with it. Null for what isn't
 * a link, which Send takes as a recipient.
 * @param {string} text
 * @param {string} [nodeUrl] - the wallet's node; without one, any network's
 */
export function readRequestLink(text, nodeUrl) {
  return readPaymentLink(text, nodeUrl === undefined ? {} : { network: walletChainOf(nodeUrl) });
}

/**
 * What's typed or pasted in Send's To, as all three wallets' Send read it
 * (app-core's readPastedLink): a link whole, or a shared request ("… asks you
 * to pay … Pay here: <link>") by its one link at its end, with its line break
 * or without, as a phone's one-line field drops it; refused with two links,
 * or words after the link, or a line that says another amount, memo,
 * network or name than its link: its .dusk names by whose they are
 * (`owners`, pastedRequestNames). Read as readRequestLink reads a link; null
 * for what has no link, which Send takes as a recipient.
 * @param {string} text
 * @param {string} [nodeUrl] - the wallet's node; without one, any network's
 * @param {{ owners?: Map<string, { account?: string, address?: string } | null> }} [opts]
 */
export function readPastedRequest(text, nodeUrl, { owners } = {}) {
  return readPastedLink(text, { ...(nodeUrl === undefined ? {} : { network: walletChainOf(nodeUrl) }), ...(owners ? { owners } : {}) });
}

/**
 * The .dusk names a shared request's line says it's from, to look up on the
 * wallet's network before it's read (readPastedRequest's `owners`), as the
 * web wallet does. None for text that isn't such a request, nor for one its
 * line is refused for already, nor for a request paid on another network,
 * whose names this wallet's name service can't say: it's said to be for
 * that network, as its link alone is.
 * @param {string} text
 * @param {string} [nodeUrl] - the wallet's node
 * @returns {string[]}
 */
export function pastedRequestNames(text, nodeUrl) {
  const options = nodeUrl === undefined ? {} : { network: walletChainOf(nodeUrl) };
  return readPastedLink(text, options)?.reason === "other-network" ? [] : pastedDuskNames(text, options);
}

/**
 * Send's draft of a request link the page was opened with (`full.html?route=send&link=…`,
 * background/requestLinks.js): only a form filled in, which its checks read as any, and
 * Send refuses for another network. One that can't be read fills in nothing and says
 * why. Null for no link, or what isn't one.
 * @param {string} search - the page's query
 * @returns {{ to: string, amountDusk: string, memo: string, requestChainId?: string, refusedProblem?: string, filledFrom?: "link", filledIn?: "link", carried?: string[], carriedTo?: string } | null}
 */
export function requestDraftOf(search) {
  const read = readRequestLink(new URLSearchParams(search).get("link") ?? "");
  if (!read) return null;
  if (!read.link) return { to: "", amountDusk: "", memo: "", refusedProblem: read.problem };
  const { link } = read;
  // Its amount as typing reads it (app-core's linkAmount): a link's 2.125 asks, as typed 2.125 does.
  const amountDusk = linkAmount(link).field;
  // What it put in Amount and Memo is for its recipient alone: another chosen, they go.
  const carried = [amountDusk ? "amount" : "", link.memo ? "memo" : ""].filter(Boolean);
  return { to: link.to, amountDusk, memo: link.memo, requestChainId: link.chainId || undefined, filledFrom: "link", filledIn: "link", carried, carriedTo: link.to };
}

// The pages whose request link went, paid or left (forgetRequestLink).
const linkGone = new WeakSet();

/**
 * Takes the request link the page was opened with off its address, once it's
 * paid or left: a reload, or Firefox for Android bringing the tab back, opens
 * the wallet, not the same payment ready to send again. Off each entry of the
 * page's history it comes to from then on too: the entries the wallet puts up
 * for a phone's Back (systemBack.js) carry the address the page opened with,
 * and Done or Back steps back onto them.
 * @param {Window} [win] - the page
 */
export function forgetRequestLink(win = globalThis.window ?? globalThis) {
  if (IS_WEB_BUILD) {
    clearWebPaymentLinkIntent(win);
    stripWebPaymentParams(win);
    if (win && !linkGone.has(win)) {
      linkGone.add(win);
      win.addEventListener?.("popstate", () => stripWebPaymentParams(win));
    }
    return;
  }
  // Whether the address on now had the link.
  const strip = () => {
    try {
      const where = win?.location ?? globalThis.location;
      const history = win?.history ?? globalThis.history;
      const params = new URLSearchParams(where?.search ?? "");
      if (!params.has("link")) return false;
      params.delete("link");
      params.delete("route");
      const query = params.toString();
      history?.replaceState?.(history.state ?? null, "", `${where.pathname}${query ? `?${query}` : ""}`);
      return true;
    } catch {
      // An address that can't change stays as it is.
      return false;
    }
  };
  if (!strip() || !win || linkGone.has(win)) return;
  linkGone.add(win);
  win.addEventListener?.("popstate", strip);
}
