import { isAccount, isAddress } from "@dusk-network/primitives";
import { duskNameLookAlike } from "@dusk-network/protocols/names";
import { MAX_MEMO_BYTES, chainLabel, networkMismatch } from "@dusk-network/protocols/payment-links";
import { classifyDuskIdentifier } from "../../shared/duskIdentifiers.js";
import { asDuskName, isDuskName } from "@duskdomains/sdk/names";
import { formatDuskExact } from "../../shared/amount.js";
import { networkTextOf } from "../../shared/nodeNetwork.js";
import { walletChainOf } from "./requestLink.js";
import { whenAtText } from "./time.js";

// A pasted EVM address, which a Dusk transfer can't pay.
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// Base58 of an account's or an address's length that isn't a key: a mistyped one.
export const NOT_AN_ADDRESS_TEXT = "Not a valid address. Check it and try again.";
// The longest a .dusk name can be, with .dusk.
const LONGEST_NAME = 68;
// A transfer on this network needs a Dusk account or address.
export const EVM_ADDRESS_TEXT = "That's an EVM address, not a Dusk account.";
// What reads as an address rather than a name: an EVM one, or a long run of base58.
export const ADDRESS_LIKE = /^(?:0x[0-9a-fA-F]{6,}|[1-9A-HJ-NP-Za-km-z]{30,})$/;
// The longest memo a transaction carries.
export const MEMO_TOO_LONG_TEXT = `That memo is too long: ${MAX_MEMO_BYTES} bytes at most.`;
export const memoTooLong = (memo) => new TextEncoder().encode(String(memo ?? "").trim()).length > MAX_MEMO_BYTES;
// A draft with nothing left of the request that filled it in, or of one refused.
export const NO_REQUEST = Object.freeze({ requestChainId: undefined, refusedChainId: undefined, refusedProblem: undefined, refusedText: undefined, refusedDraft: undefined, filledFrom: undefined });

/**
 * The .dusk name the draft's recipient was resolved from, while the recipient
 * is still the address it resolved to. Contacts can replace the recipient, and
 * the name must not stay with an address it doesn't point to.
 * @param {object} draft
 * @returns {{ name: string, nodeUrl: string, to: string } | undefined}
 */
export function draftDuskName(draft) {
  const name = draft?.duskName;
  return name && typeof draft.to === "string" && name.to === draft.to ? name : undefined;
}

// What a Send kept on purpose says under the recipient: through a reload, a
// lock, or the app ended in the background.
export const KEPT_TEXT = "Your unfinished payment.";

// A profile of yours as Send offers it: "Your Profile 2" where it goes by its
// number, "Your profile Savings" by a name, as the web wallet says it.
export const yourProfile = (name) => (/^Profile \d/.test(name) ? `Your ${name}` : `Your profile ${name}`);

// What a request link or a QR code filled in says under the recipient, until
// it changes, with the network it pays on: a plain link says none.
const FILLED_FROM = Object.freeze({ link: "the link", qr: "the QR code" });
export const filledText = (from, nodeUrl) =>
  FILLED_FROM[from] ? `Filled in from ${FILLED_FROM[from]}, to pay on ${networkTextOf(String(nodeUrl ?? "")) || "this network"}. Check it before you send.` : "";

// Who the same payment went to, which makes it a double payment: yourself,
// for the paying profile's own account or address; else its name, as the
// form or Review has it (another profile's, a contact's, a .dusk name); else
// "them", the recipient in To.
function againWho(ov, to, name) {
  const idx = Number(ov?.selectedAccountIndex ?? 0) || 0;
  const own = to === String(ov?.accounts?.[idx] ?? "") || to === String(ov?.addresses?.[idx] ?? "");
  return own ? "yourself" : name || "them";
}

// "Already sent to Alice: 0.02 DUSK with this memo at 08:53." On Review,
// under the amount, "same amount and memo". A payment waiting for the
// network has its creation time, as it has yet to go out.
export function againWords(ov, { lux, to, memo }, { waiting, made, name, review = false }) {
  if (!waiting && (!made || made.time === null)) return "";
  const who = againWho(ov, to, name);
  const amount = review ? "same amount" : `${formatDuskExact(lux)} DUSK`;
  const detail = memo.trim() ? (review ? " and memo" : " with this memo") : "";
  return waiting
    ? `Already waiting to go to ${who}: ${amount}${detail}, made ${whenAtText(Number(waiting.at))}.`
    : `Already sent to ${who}: ${amount}${detail} ${whenAtText(made.time)}.`;
}

/**
 * A draft with its request refused: no recipient, and the network the request
 * was for, to say so. What else it holds stays.
 * @param {object} draft
 * @returns {object}
 */
export const refusedRequest = (draft, problem = "") => ({ ...draft, to: "", duskName: undefined, requestChainId: undefined, refusedChainId: draft?.requestChainId, refusedProblem: problem || undefined, refusedDraft: undefined, filledFrom: undefined, kept: undefined });

/**
 * "This request is for Mainnet. You are on Testnet." for a request link of
 * another network than the wallet's, else "".
 * @param {string} [reqChain] - the request's chain ID, "dusk:1"
 * @param {string} [nodeUrl] - the wallet's node
 * @returns {string}
 */
export function chainMismatchText(reqChain, nodeUrl) {
  const node = String(nodeUrl ?? "");
  // The chain the wallet signs for on this node, by which a request is the same network or not.
  const current = walletChainOf(node);
  if (!networkMismatch(reqChain, current)) return "";
  // The wallet by its node's name: a custom node is never called a network.
  return `This request is for ${chainLabel(reqChain)}. You are on ${networkTextOf(node) || chainLabel(current)}.`;
}

/**
 * What a public send shows everyone, for Review, under "Public transfer":
 * "Anyone can see the amount, memo, your name alice.dusk and the recipient."
 * Without a memo it leaves memo out, and without a verified name it says
 * "both accounts". `memoAs` names the memo by what it is, as the recipient
 * on another chain a bridge pays: then "your account" where there's no name.
 * @param {{ memo?: string, name?: string|null, memoAs?: string }} parts
 * @returns {string}
 */
export function publicSendLine({ memo, name, memoAs = "memo" } = {}) {
  // Sent to the bridge, what shows of the recipient is the memo.
  const bridge = memoAs !== "memo";
  const items = ["the amount", memo ? memoAs : "", ...(name ? [`your name ${name}`, bridge ? "" : "the recipient"] : [bridge ? "your account" : "both accounts"])].filter(Boolean);
  const list = items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0];
  return `Anyone can see ${list}.`;
}

// Give a pasted request priority. Refuse a look-alike .dusk name before
// offering suggestions, including one written with another point, a
// look-alike letter or something unseen. A sentence-ending dot is allowed.
export function recipientKind(value, { names, isRequest, suggestions }) {
  if (!value) return {};
  if (isRequest(value)) return { badge: { kind: "request", icon: "request", label: "Request", title: "Request link" } };
  const alike = names && asDuskName(value) ? null : duskNameLookAlike(value);
  if (alike) return { error: alike.words };
  if (isDuskName(value)) return { name: value };
  const type = classifyDuskIdentifier(value);
  if ((type === "account" && !isAccount(value)) || (type === "address" && !isAddress(value))) return { error: NOT_AN_ADDRESS_TEXT };
  if (type === "account" || type === "address") return { type };
  if (EVM_ADDRESS.test(value)) return { error: EVM_ADDRESS_TEXT };

  // Your profiles and contacts come before a guess that might pay someone else.
  const { profiles, contacts, guessDusk } = suggestions(value);
  if (profiles.length || contacts.length) return { profiles, contacts };
  const bare = names && guessDusk ? asDuskName(value) : null;
  if (bare) return { bare };
  if (value.length > LONGEST_NAME) return { error: NOT_AN_ADDRESS_TEXT };
  return { badge: { kind: "unknown", icon: "?", label: "Unknown", title: "Unknown address format" } };
}
