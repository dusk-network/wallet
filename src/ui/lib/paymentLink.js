import { networks } from "@dusk-network/networks";
import { makePaymentLink, networkMismatch } from "@dusk-network/protocols/payment-links";
import { basePathNoTrailingSlash } from "../../web/routes.js";

// Official wallet URLs imply a chain when read. After a network switch let
// the protocol choose the matching host, or omit HTTPS for an unknown chain.
export function paymentWalletUrl(network, origin, base) {
  const host = Object.values(networks).find(net => net.apps.wallet && new URL(net.apps.wallet).origin === origin);
  if (host && networkMismatch(network, host)) return undefined;
  return origin + basePathNoTrailingSlash(base);
}

export function makeUiPaymentLink(request) {
  if (typeof __DUSK_TARGET__ === "undefined" || __DUSK_TARGET__ !== "web") return makePaymentLink(request);
  const walletUrl = paymentWalletUrl(request.network, window.location.origin, import.meta.env.BASE_URL);
  return makePaymentLink({ ...request, walletUrl });
}
