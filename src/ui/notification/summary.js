// What a site's request asks for, in a title and a line: the approval's own
// title, and for a payment its amount and recipient. The window that opens
// while the wallet is locked shows it above Unlock and Reject, so nobody has
// to type a password to learn what a site wants.

import { bridgeEnvelopeOk } from "@dusk-network/protocols/duskevm";

import { bridgeCallFor, bridgeServiceLine, bridgeServiceTransfer, weiToDusk } from "../../shared/bridgeCalls.js";
import { toBytes } from "../../shared/bytes.js";
import { TX_KIND } from "../../shared/constants.js";
import { formatDuskExact, formatFee, safeBigInt } from "../../shared/amount.js";

/** What choosing a node that isn't a network's own means. */
export const SWITCH_NODE_FACT = "This node sees your activity and can show false balances.";

/** A contract call's arguments as bytes, or null when they aren't any. */
export function callArgs(params) {
  try {
    return toBytes(params?.fnArgs);
  } catch {
    return null;
  }
}

/**
 * The DuskEVM bridge call a site's contract call is, if it is a known one
 * sent as the bridge's route expects (bridgeEnvelopeOk): `own` are the
 * wallet's accounts and addresses, the only ones it may name as `to`.
 */
export function bridgeCallOf(params, { own = [] } = {}) {
  if (String(params?.kind ?? "").toLowerCase() !== TX_KIND.CONTRACT_CALL) return null;
  const call = bridgeCallFor({ nodeUrl: params?.nodeUrl, contractId: params?.contractId, fnName: params?.fnName, args: params?.fnArgs });
  return bridgeEnvelopeOk(call, { amount: params?.amount, deposit: params?.deposit, to: params?.to, own }) ? call : null;
}

/** A withdrawal's amount as `{ value, unit }`. */
export function withdrawalAmount(wei) {
  const { lux, text } = weiToDusk(wei);
  return { value: lux === null ? text : formatDuskExact(lux), unit: "DUSK" };
}

/** The most a request's gas comes to: its limit times its price, or null without both. */
function gasMaxFee(gas) {
  const limit = String(gas?.limit ?? "");
  const price = String(gas?.price ?? "");
  return /^\d+$/.test(limit) && /^\d+$/.test(price) ? BigInt(limit) * BigInt(price) : null;
}

/**
 * What a withdrawal's proof or claim costs, as its head leads with it: at
 * most the fee, "Costs up to 0.051 DUSK", or "—" while it isn't known.
 * @param {bigint|null} feeLux
 */
export function withdrawalCost(feeLux) {
  return feeLux == null
    ? { lead: "Costs up to", value: "—" }
    : { lead: "Costs up to", value: formatFee(feeLux, { max: true }), unit: "DUSK" };
}

/**
 * The start of a text shown safe (safeText.js), cut by its characters: a
 * right-to-left run it cuts through still ends before the "…".
 * @param {string} text
 * @param {number} max
 */
function startOf(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max);
  const open = cut.filter((c) => c === "\u2068").length - cut.filter((c) => c === "\u2069").length;
  return `${cut.join("")}${"\u2069".repeat(Math.max(0, open))}…`;
}

/**
 * The title of a request's approval, and what it is about.
 *
 * - `amount`: `{ value, unit }` for a request that moves DUSK, or a
 *   withdrawal's proof or claim's cost, `{ lead, value, unit }`, which moves
 *   none of the profile's
 * - `to`: `{ address, network, on?, prefix? }` of whom it pays, for the window
 *   to name: `on` says where the address is, "on BNB Smart Chain", and `prefix` what
 *   comes before it in place of "to "
 * - `sub`: a line of small print
 * - `node`: for a switch of network, the host of the node it goes to
 *
 * @param {string} kind - the approval kind (connect, send_tx, sign_message, ...)
 * @param {object} params - the request as rpc.js passes it on
 * @param {{ own?: string[] }} [ctx] - the wallet's accounts and addresses (bridgeCallOf)
 * @returns {{ title: string, amount?: {lead?: string, value: string, unit?: string}, to?: {address: string, network: "dusk"|"contract"|"duskevm"|"evm", on?: string, prefix?: string}, sub?: string, node?: string }}
 */
export function requestSummary(kind, params = {}, { own = [] } = {}) {
  const p = params ?? {};
  switch (String(kind ?? "").trim().toLowerCase()) {
    case "connect":
      if (p.shieldedReceiveAddress) {
        return {
          title: p.currentAccountIndex == null ? "Connect and share your shielded address?" : "Share your shielded address?",
          sub: "It asks for your shielded address.",
        };
      }
      return { title: "Connect this site?", sub: "It asks to see your public account, .dusk name and balance." };
    case "switch_network": {
      // By the node's address (nodeNetwork.js), its host in large type: never
      // a network's name for a node that only says it's on that network.
      const to = String(p.to?.networkName ?? "").trim();
      const custom = !to || to === "Custom" || to === "Unknown";
      return {
        title: custom ? "Switch to a custom node?" : `Switch to ${to}?`,
        node: String(p.to?.host ?? "").trim(),
        sub: custom || to === "Local" ? SWITCH_NODE_FACT : "",
      };
    }
    case "sign_message": {
      const preview = p.messagePreview;
      const text = preview?.kind === "text" ? String(preview.text ?? "") : "";
      return {
        title: "Sign this message?",
        sub: text ? startOf(text, 80) : `${Number(p.messageLen ?? 0) || 0} bytes, not readable text`,
      };
    }
    case "sign_auth":
      return { title: "Sign in to this site?" };
    case "sign_typed_data":
      return { title: "Sign typed data?" };
    case "watch_asset":
      return { title: String(p.type ?? "").toUpperCase() === "DRC721" ? "Import an NFT?" : "Add a token?" };
    case "send_tx":
      return txSummary(p, own);
    default:
      return { title: "Review this request" };
  }
}

function txSummary(p, own) {
  const kind = String(p.kind ?? "").toLowerCase();
  if (kind === TX_KIND.TRANSFER) {
    const amount = { value: formatDuskExact(p.amount), unit: "DUSK" };
    // To the bridge's account, which pays the memo's address on another
    // chain what's left once it takes its fee.
    const service = bridgeServiceTransfer({ nodeUrl: p.nodeUrl, to: p.to, memo: p.memo, amount: p.amount });
    if (service) {
      return {
        title: `Bridge to ${service.chain}`,
        amount,
        to: service.recipientOk
          ? { address: service.recipient, network: "evm", on: `on ${service.chain}` }
          : { address: String(p.to ?? "").trim(), network: "dusk" },
        sub: bridgeServiceLine(service),
      };
    }
    return { title: "Pay", amount, to: { address: String(p.to ?? "").trim(), network: "dusk" } };
  }
  if (kind === TX_KIND.CONTRACT_CALL) {
    const bridge = bridgeCallOf(p, { own });
    if (bridge?.kind === "deposit") {
      return {
        title: "Bridge to DuskEVM",
        amount: { value: formatDuskExact(bridge.amountLux), unit: "DUSK" },
        to: { address: bridge.recipient, network: "duskevm", on: "on DuskEVM" },
      };
    }
    if (bridge) {
      // What it costs leads, as on the bridge's review: it moves no DUSK of
      // the profile's. Then the withdrawal it's for, and whom that pays.
      const { value, unit } = withdrawalAmount(bridge.amountWei);
      const prefix = `for a ${value} ${unit} withdrawal that pays `;
      return {
        title: bridge.kind === "prove" ? "Prove a DuskEVM withdrawal" : "Claim a DuskEVM withdrawal",
        amount: withdrawalCost(gasMaxFee(p.gas)),
        to:
          bridge.recipient.kind === "account"
            ? { address: bridge.recipient.account, network: "dusk", on: "on Dusk", prefix }
            : { address: bridge.recipient.contractId, network: "contract", on: "on Dusk, a contract", prefix },
        sub:
          bridge.kind === "prove"
            ? "Proving moves no DUSK. You claim it once the waiting period ends."
            : "Claiming pays this DUSK to the account above. You pay only the network fee.",
      };
    }
    // The function is under the approval's Details, with the arguments.
    const sends = safeBigInt(p.amount, 0n) + safeBigInt(p.deposit, 0n);
    return {
      title: "Contract call",
      amount: sends > 0n ? { value: formatDuskExact(sends), unit: "DUSK" } : undefined,
    };
  }
  return { title: "Review this transaction" };
}
