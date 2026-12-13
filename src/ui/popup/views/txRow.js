// Activity's rows, on Home and in the full Activity view: a direction icon,
// the other side's name first, a contact's own before its .dusk name (else
// its short address in mono, with Copy on hover or focus), "Sent · 14:32"
// under it, and the amount with DUSK on the right. Known contract calls say
// what they did: "Registered a .dusk name". A status word shows only while
// its outcome isn't known. One that failed or was dropped says so under the
// name, "Failed · nothing sent · fee 0.0037 DUSK paid", and its amount shows
// muted, without a sign: nothing left. Hide balances hides that fee too.

import { formatDusk, formatDuskExact, formatFee, groupThousands, safeBigInt } from "../../../shared/amount.js";
import { TX_KIND } from "../../../shared/constants.js";
import { safeText } from "../../../shared/safeText.js";
import { isEvmAddress } from "../../../shared/bridgeCalls.js";
import { ARRIVAL_WINDOW_MS, depositTime, keptArrivals, payoutOf } from "../../../shared/bridgeArrival.js";
import { listAddressBook } from "../../../shared/addressBook.js";
import { labelForNode } from "../../../shared/nodeNetwork.js";
import { explorerTxUrl } from "../../../shared/explorer.js";
import { openUrl } from "../../../platform/index.js";
import { h } from "../../lib/dom.js";
import { shortAddress, shortEvmAddress } from "../../lib/strings.js";
import { iconSvg } from "../../components/ActionIcon.js";
import { copyButton as copyIconButton } from "../../components/CopyButton.js";
import { HIDDEN_BALANCE, balance } from "../../components/Balance.js";
import { ownProfileName } from "../../components/ProfileName.js";
import { contactAlikeOf, contactNameText } from "../../lib/contactNames.js";
import { MONTHS, clockText, dateText } from "../../lib/time.js";
import { txStatusTone, txStatusWord } from "./txDisplay.js";
import { sendersMemo } from "@dusk-network/app-core/activity";

export const MINUS = "−";

/** Activity's filters, in order. */
export const ACTIVITY_FILTERS = Object.freeze([
  { id: "all", label: "All" },
  { id: "sent", label: "Sent" },
  { id: "received", label: "Received" },
  { id: "staking", label: "Staking" },
  { id: "bridge", label: "Bridge" },
]);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_MS = 24 * 60 * 60 * 1000;

// "14:32", and a transaction's Date row in full with its time zone, "Mon 26
// Oct 2026, 14:32 CET".
export { clockText, dateText };

const startOfDay = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/**
 * A day group's title: "Today", "Yesterday", "Fri 24 Oct", or with its year
 * when it isn't this one, in the words a full date has (dateText).
 */
export function dayLabel(ms, now = Date.now()) {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  const d = new Date(ms);
  const year = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/** On which day and when, in a sentence, today's too: "on Mon 16 Nov at 14:32". */
export function onDayAtText(ms, now = Date.now()) {
  const d = new Date(ms);
  const year = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `on ${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year} at ${clockText(ms)}`;
}

/** When, in a sentence: "at 14:32", "yesterday at 14:32", "on Thu 5 Nov at 14:32". */
export function whenAtText(ms, now = Date.now(), { seconds = false } = {}) {
  const day = dayLabel(ms, now);
  const at = `at ${clockText(ms, { seconds })}`;
  return day === "Today" ? at : day === "Yesterday" ? `yesterday ${at}` : `on ${day} ${at}`;
}

/**
 * " Last read at 14:32.", for a note that figures may be out of date: when
 * they were read last, the oldest of them, where each one's is known; else "".
 * @param {...unknown} times - when each was read, in ms
 * @returns {string}
 */
export function lastReadText(...times) {
  const at = times.map(Number);
  return at.length && at.every((t) => Number.isFinite(t) && t > 0) ? ` Last read ${whenAtText(Math.min(...at))}.` : "";
}

/** When, on Home's short list: "Just now", "5 min ago", "14:32", "Yesterday", "24 Oct". */
export function recentText(ms, now = Date.now()) {
  const ago = now - ms;
  if (ago < 60_000) return "Just now";
  if (ago < 60 * 60_000) return `${Math.floor(ago / 60_000)} min ago`;
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);
  if (days <= 0) return clockText(ms);
  if (days === 1) return "Yesterday";
  const d = new Date(ms);
  const year = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/**
 * When, exactly and the same way on every row of a desktop page: "Today,
 * 14:32", "Yesterday, 09:05", "Fri 24 Oct, 14:32" (with its year when it
 * isn't this one); never "5 min ago".
 */
export function stampText(ms, now = Date.now()) {
  return `${dayLabel(ms, now)}, ${clockText(ms)}`;
}

/**
 * Who can see a row on chain, as a desktop page's column says it: "Public",
 * "Shielded", or both for a move between the two.
 * @param {object} tx - an Activity row
 * @returns {string}
 */
export function visibilityText(tx) {
  if (tx?.kind === TX_KIND.SHIELD) return "Public → Shielded";
  if (tx?.kind === TX_KIND.UNSHIELD) return "Shielded → Public";
  return tx?.privacy === "shielded" ? "Shielded" : "Public";
}

/** What a synced row says in place of its time until its outcome comes. */
export const SYNCING = "Syncing…";

/**
 * When a row happened, for the line under its name, through `format`: its
 * own time, or its block's, as activityRows gives it. A synced row whose
 * outcome isn't looked up yet gets its time with it: "Syncing…" meanwhile.
 * @param {object} row - an Activity row (activity.js activityRows)
 * @param {(ms: number) => string} format
 * @returns {string}
 */
export const whenText = (row, format) => (row?.time ? format(row.time) : row?.source === "public" && !row?.detailsAt ? SYNCING : "");

// A token's amount: at most 6 decimals for a row, every one (`exact`) for its details.
function tokenUnits(units, decimals, { exact = false } = {}) {
  const u = safeBigInt(units, 0n).toString();
  const d = Math.min(64, Math.max(0, Math.floor(Number(decimals) || 0)));
  if (!d) return u;
  const pad = u.padStart(d + 1, "0");
  const all = pad.slice(-d).replace(/0+$/, "");
  const frac = exact ? all : all.slice(0, 6).replace(/0+$/, "");
  return frac ? `${pad.slice(0, -d)}.${frac}` : pad.slice(0, -d);
}

// What a Dusk Domains call did, by what it is.
const NAME_CALLS = Object.freeze({
  reservation: "Name reservation (step 1 of 2)",
  registration: "Registered a .dusk name",
  renewal: "Renewed a .dusk name",
  issue: "Issued a reserved .dusk name",
  subname: "Created a .dusk subname",
  "primary-set": "Set a primary .dusk name",
  "primary-cleared": "Cleared the primary .dusk name",
  records: "Changed a .dusk name's records",
});

/**
 * Everything a row says about a transaction.
 * @param {object} tx - an Activity row (activity.js activityRows): what the
 *   transaction did, as @dusk-network/app-core/activity says it
 * @param {{ contactName?: (address: string) => string, nodeUrl?: string }} [ctx] - `nodeUrl`:
 *   the overview's network
 * @returns {{
 *   icon: "out"|"in"|"stake"|"bridge"|"shield"|"call",
 *   category: "sent"|"received"|"staking"|"bridge"|"other",
 *   lead: string, name: string, alias: string, address: string|null, isAddress: boolean, generic: boolean,
 *   word: string, note: string,
 *   amount: { sign: string, value: string, exact?: string, unit: string } | null,
 *   status: string, tone: "ok"|"bad"|"pending"|"neutral", statusWord: string|null,
 *   failed: boolean, unsent: boolean, fee: string|null, arrival: string|null, arrivedAt: number|null,
 *   payout: { fee: bigint, received: bigint }|null,
 *   recipient: string|null, evmChain: string, via: { name: string, address: string|null, isAddress: boolean } | null,
 * }} `amount`: `value` as a row shows it, `exact` as its details do; `recipient`: the
 *   address on another chain, `evmChain`, a bridge transfer paid, which `evm` rows are
 *   named by; `via`: the bridge's account on Dusk it went through
 */
export function describeTx(tx, { contactName, nodeUrl } = {}) {
  const dir = tx?.direction;
  const value = tx?.value ?? 0n;
  const asset = tx?.sent?.asset && typeof tx.sent.asset === "object" ? tx.sent.asset : null;
  // A function's name as whoever called it chose it: what reorders text shows as its code.
  const fn = safeText(String(tx?.fnName ?? asset?.action ?? "")).text;
  // The other side: a saved contact's own name, with its .dusk name (as
  // verified, else as typed when sending) beside it; else the .dusk name;
  // else what the network's file calls it; else its short address.
  const party = (address, typed = "") => {
    const addr = String(address ?? "").trim();
    const contact = String((addr && contactName?.(addr)) ?? "").trim();
    const dusk = [tx?.counterpartyName, typed].map((s) => String(s ?? "").trim()).find(Boolean) ?? "";
    if (contact) {
      const alias = dusk && dusk.toLowerCase() !== contact.toLowerCase() ? dusk : "";
      // One whose name looks like another's: its address beside it, and the mark.
      const alike = (addr && contactName?.alike?.(addr)) || "";
      return alike
        ? { name: contact, alias: [alias, shortAddress(addr)].filter(Boolean).join(" · "), duskAlias: alias, address: addr, isAddress: false, alike }
        : { name: contact, alias, address: addr || null, isAddress: false };
    }
    if (dusk) return { name: dusk, address: addr || null, isAddress: false };
    const label = labelForNode(nodeUrl, addr);
    if (label) return { name: label, address: addr, isAddress: false };
    if (addr) return { name: shortAddress(addr), address: addr, isAddress: true };
    return null;
  };
  const dusk = (lux, sign) => (lux > 0n ? { sign, value: formatDusk(lux), exact: formatDuskExact(lux), unit: "DUSK" } : null);

  let d;
  if (tx?.bridge) {
    // DuskEVM's bridge: DUSK sent to DuskEVM, at the address its call names
    // there; DUSK a withdrawal paid back; or a withdrawal's proof or claim.
    const { step, to: evm } = tx.bridge;
    d =
      step === "deposit"
        ? {
            icon: "bridge",
            lead: evm ? "Bridge to DuskEVM" : "Bridge",
            name: evm ? `To ${shortEvmAddress(evm)}` : "To DuskEVM",
            word: evm ? "Bridge to DuskEVM" : "Bridge",
            address: evm,
            evm: Boolean(evm),
            recipient: evm,
            evmChain: "DuskEVM",
            amount: dusk(value, MINUS),
          }
        : step === "withdrawal"
        ? { icon: "bridge", lead: "Bridge", name: "From DuskEVM", word: "Bridge", amount: dusk(value, "+") }
        : {
            icon: "bridge",
            lead: "Bridge",
            name: step === "proof" ? "Prove withdrawal" : step === "claim" ? "Finalize withdrawal" : "DuskEVM bridge",
            word: "Bridge",
            amount: null,
          };
  } else if (tx?.route) {
    // To or from another chain, by the route's name for it, under Bridge,
    // with the bridge's account it went through; to one, the address there
    // is the memo the bridge pays out to.
    const chain = tx.route.chain.name;
    const memo = String(tx?.memo ?? "").trim();
    d =
      tx.route.kind === "service"
        ? {
            icon: "bridge",
            lead: `Bridge to ${chain}`,
            name: `To ${chain}`,
            word: "Bridge",
            recipient: isEvmAddress(memo) ? memo : null,
            evmChain: chain,
            via: party(tx?.counterparty, tx?.toName),
            amount: dusk(value, MINUS),
          }
        : { icon: "bridge", lead: "Bridge", name: `From ${chain}`, word: "Bridge", via: party(tx?.counterparty), amount: dusk(value, "+") };
  } else if (tx?.sozu) {
    const stake = tx.sozu === "stake";
    d = {
      icon: "stake",
      lead: "Liquid staking",
      name: stake ? "Staked with Sozu" : "Unstaked from Sozu",
      word: "Staking",
      // One that failed moved nothing back: what it asked for shows, muted, where it's known.
      amount: stake ? dusk(value, MINUS) : dir === "in" || tx?.status === "failed" ? dusk(value, "+") : null,
    };
  } else if (tx?.kind === TX_KIND.TRANSFER) {
    if (dir === "in") {
      const p = party(tx?.counterparty);
      d = { icon: "in", lead: p ? "Received from" : "", ...(p ?? { name: "Received", generic: true }), word: "Received", amount: dusk(value, "+") };
    } else if (dir === "self") {
      d = { icon: "out", lead: "Sent", name: "To yourself", word: "Sent", amount: dusk(value, "") };
    } else {
      const p = party(tx?.counterparty, tx?.toName);
      d = { icon: "out", lead: p ? "Sent to" : "", ...(p ?? { name: "Sent", generic: true }), word: "Sent", amount: dusk(value, MINUS) };
    }
  } else if (tx?.kind === TX_KIND.SHIELD || tx?.kind === TX_KIND.UNSHIELD) {
    // A shield sent from this wallet or read from the chain: one that failed was only an attempt.
    const shield = tx.kind === TX_KIND.SHIELD;
    d = {
      icon: "shield",
      name: shield ? (tx.status === "failed" ? "Shield attempt (failed)" : "Shield") : "Unshield",
      word: shield ? "Public to shielded" : "Shielded to public",
      amount: dusk(value, ""),
    };
  } else if (tx?.kind === TX_KIND.STAKE) {
    d = { icon: "stake", lead: "Native staking", name: "Stake", word: "Staking", amount: dusk(value, MINUS) };
  } else if (tx?.kind === TX_KIND.UNSTAKE) {
    d = { icon: "stake", lead: "Native staking", name: "Unstake", word: "Staking", amount: dusk(value, "+") };
  } else if (tx?.kind === TX_KIND.WITHDRAW_REWARD) {
    d = { icon: "stake", lead: "Native staking", name: "Claim rewards", word: "Staking", amount: dusk(value, "+") };
  } else if (asset && String(asset.type ?? "") === "DRC20") {
    const sym = String(asset.symbol ?? "").trim() || "Token";
    const op = String(asset.op ?? "").toLowerCase();
    const units = tokenUnits(asset.valueUnits ?? asset.value ?? "0", asset.decimals);
    const exact = groupThousands(tokenUnits(asset.valueUnits ?? asset.value ?? "0", asset.decimals, { exact: true }));
    if (op === "transfer") {
      const p = party(asset.to);
      d = {
        icon: "out",
        lead: p ? "Sent to" : "",
        ...(p ?? { name: `Sent ${sym}`, generic: true }),
        word: "Sent",
        amount: units !== "0" ? { sign: MINUS, value: groupThousands(units), exact, plain: units, unit: sym } : null,
      };
    } else if (op === "approve") {
      // Whom it lets spend the token, as a counterparty; an allowance of 0 takes it back.
      const p = party(asset.spender);
      const revoke = !asset.isMax && units === "0" && (asset.valueUnits ?? asset.value) != null;
      d = {
        icon: "call",
        ...(p ? { ...p, lead: revoke ? `Revoked ${sym} for` : `Approved ${sym} for` } : { name: `${revoke ? "Revoke" : "Approve"} ${sym}` }),
        word: revoke ? "Revoke" : "Approval",
        amount: asset.isMax
          ? { sign: "", value: "Unlimited", unit: sym, text: true }
          : units !== "0" || revoke
          ? { sign: "", value: groupThousands(units), exact, plain: units, unit: sym }
          : null,
      };
    } else {
      d = { icon: "call", name: `${sym} ${fn || "call"}`, word: "Contract", amount: null };
    }
  } else if (asset && String(asset.type ?? "") === "DRC721") {
    const sym = String(asset.symbol ?? "").trim() || "NFT";
    const id = asset.tokenId != null ? ` #${asset.tokenId}` : "";
    d = { icon: "call", name: `${sym}${id}`, word: "NFT", amount: null };
  } else if (tx?.nameCall) {
    // A call to Dusk Domains, by what it did: a registration and a
    // reservation by their name, once read.
    const { kind, name } = tx.nameCall;
    d = {
      icon: value > 0n ? "out" : "call",
      lead: "Dusk Domains",
      name: kind === "registration" && name ? `Registered ${name}` : kind === "reservation" && name ? `Reserved ${name}` : NAME_CALLS[kind] ?? "Dusk Domains",
      word: "Dusk Domains",
      amount: dusk(value, dir === "in" ? "+" : MINUS),
    };
  } else if (tx?.kind === TX_KIND.CONTRACT_CALL) {
    // The contract by what the network's file calls it, where it does, as
    // a known contract's call names its app.
    const label = labelForNode(nodeUrl, tx?.contractId);
    d = {
      icon: value > 0n ? "out" : "call",
      ...(label ? { lead: label } : {}),
      name: fn ? `Call ${fn}` : "Contract call",
      word: label ?? "Contract",
      amount: dusk(value, dir === "in" ? "+" : MINUS),
    };
  } else {
    d = { icon: "call", name: "Transaction", word: "", amount: dusk(value, "") };
  }

  // Its status in the words of a transaction's details (txDisplay.js): one
  // the chain's history has is final, its outcome looked up after.
  const status = tx?.dropped ? "removed" : tx?.status === "pending" ? "submitted" : String(tx?.status ?? "");
  const final = tx?.source !== "sent";
  const tone = txStatusTone(status, { final });
  const failed = tx?.status === "failed";
  // Failed, dropped before it ran, or never reached the network: the amount stayed in the wallet.
  const unsent = failed || Boolean(tx?.dropped) || status === "unsent" || status === "not_sent";
  const amount = d.amount && unsent ? { ...d.amount, sign: "", muted: true } : d.amount;
  // A deposit to DuskEVM that arrived there: its transaction there, and when (bridgeArrival.js).
  const payout = unsent ? null : payoutOf(tx);
  const arrival = d.evm ? tx.bridge.arrival : payout ? (keptArrivals().get(String(tx?.hash)) ?? null) : null;
  const sentAt = depositTime(tx);
  const sentAgo = Date.now() - sentAt;
  // Gone through on Dusk, on its way to another chain: Completed isn't the end
  // of it. Past the week it's looked for, nothing more is known.
  const onItsWay = Boolean(payout) && !arrival && status === "executed" && (!sentAt || sentAgo < ARRIVAL_WINDOW_MS);
  const isLate = onItsWay && sentAt > 0 && sentAgo > 2 * Number(tx.route.typicalSeconds ?? Infinity) * 1000;
  // Gone out after the person chose not to send it, and not opened since:
  // said so till it is (Lena's: a plain Sent row, and she thought her "no"
  // had been ignored).
  const afterAll = status === "executed" && afterAllUnseen(tx);
  return {
    lead: "",
    alias: "",
    address: null,
    isAddress: false,
    evm: false,
    recipient: null,
    evmChain: "",
    via: null,
    generic: false,
    ...d,
    category: tx?.category,
    note: tx?.privacy === "shielded" && tx?.kind !== TX_KIND.SHIELD && tx?.kind !== TX_KIND.UNSHIELD ? "Shielded" : "",
    status: String(tx?.status ?? ""),
    tone: onItsWay ? "pending" : tone,
    amount,
    statusWord: arrival
      ? "Arrived"
      : isLate
        ? "Taking longer than usual"
        : onItsWay
          ? "On its way"
          : tone === "ok"
            ? null
            : txStatusWord(status, { final }),
    payout: onItsWay || arrival ? payout : null,
    // Whichever way it moved, as its amount says before a failure mutes it.
    flow: d.amount?.sign === MINUS ? "out" : d.amount?.sign === "+" ? "in" : null,
    failed,
    unsent,
    afterAll,
    fee: tx?.fee != null ? formatFee(tx.fee) : null,
    arrival: arrival?.hash ?? null,
    arrivedAt: arrival?.at || null,
  };
}

/** What a payment says that went out after the person chose not to send it, till it's opened once. */
export const AFTER_ALL_TEXT = "Sent after you chose not to send";

/**
 * Whether a row is a payment of the wallet's own that went out after the
 * person chose not to send it (Don't send, txStore.js `wentAfterAll`), not
 * opened since (`afterAllSeen`).
 * @param {object} tx - an Activity row
 */
export const afterAllUnseen = (tx) => Boolean(tx?.sent?.wentAfterAll) && !tx?.sent?.afterAllSeen;

/** Whether a row shows under an Activity filter: All, or its own. */
export function inFilter(desc, filter) {
  if (!filter || filter === "all") return true;
  if (desc.category === filter) return true;
  // What's bridged was sent or received too, so Sent never looks as if it's gone.
  if (desc.category !== "bridge") return false;
  return filter === "sent" ? desc.flow === "out" : filter === "received" && desc.flow === "in";
}

/**
 * A row's name for h(): a deposit to DuskEVM's "To 0x5A3d…8a01", its
 * address in mono, else the name as it is.
 */
export function nameParts(desc) {
  return desc.evm ? ["To ", h("span", { class: "mono", text: shortEvmAddress(desc.address) })] : [desc.name];
}

/** The amount as text, "−25 DUSK", or "•••• DUSK" while balances are hidden. */
export function amountText(amount, hidden) {
  if (!amount) return "";
  if (hidden && !amount.text) return `${HIDDEN_BALANCE} ${amount.unit}`;
  return `${amount.sign}${amount.value} ${amount.unit}`;
}

/**
 * The amount for h(): the number (hidden with Hide balances), then its unit,
 * muted. Short as a row shows it, or `exact`, as its details do.
 */
export function amountEl(amount, hidden, className = "tx-amount", { exact = false } = {}) {
  if (!amount) return null;
  const value = `${amount.sign}${exact ? amount.exact ?? amount.value : amount.value}`;
  return h("div", { class: amount.muted ? `${className} is-muted` : className }, [
    amount.text ? value : balance(hidden, value),
    h("span", { class: "tx-unit", text: ` ${amount.unit}` }),
  ]);
}

/** A direction icon's SVG. */
export function txIconSvg(icon) {
  const name = { out: "arr-out", in: "arr-in", stake: "stake", bridge: "bridge", shield: "shield", call: "call" }[icon] ?? "call";
  return iconSvg(name);
}

/**
 * The line under the name: "Sent · Shielded · 14:32", or for one that failed,
 * "Failed · nothing sent · fee 0.0037 DUSK paid". With Hide balances on
 * (`hidden`), the fee is hidden as amounts are, "fee •••• DUSK paid", and
 * `spoken` says so in words for a screen reader: "fee hidden".
 * @param {object} desc - describeTx's
 * @param {string} when
 * @param {{ hidden?: boolean, spoken?: boolean }} [opts]
 */
export function subText(desc, when, opts) {
  if (desc.unsent) return [desc.statusWord, ...unsentParts(desc, opts)].join(" · ");
  return [desc.generic ? "" : desc.word, desc.note, when].filter(Boolean).join(" · ");
}

function unsentParts(desc, { hidden = false, spoken = false, compact = false } = {}) {
  const paid = desc.failed && desc.fee && desc.fee !== "0";
  const fee = !paid ? "no fee" : !hidden ? `fee ${desc.fee} DUSK paid` : spoken ? "fee hidden" : `fee ${HIDDEN_BALANCE} DUSK paid`;
  // A narrow rail's: its muted amount says nothing went, and the fee is said whole.
  return compact ? [fee] : ["nothing sent", fee];
}

// The line under the name, its status word in the status colour. In Home's
// rail (`compact`), one that failed says "Failed · fee 0.05 DUSK paid",
// wrapping rather than cut at "fee 0.05 D…" (Joost's and Priya's, round 14).
function subEl(desc, when, hidden, { compact = false } = {}) {
  if (!desc.unsent) return h("div", { class: "row-sub tx-sub", "aria-hidden": "true", text: subText(desc, when) });
  return h("div", { class: "row-sub tx-sub tx-sub--wrap", "aria-hidden": "true" }, [
    h("span", { class: `tx-status--${desc.tone}`, text: desc.statusWord }),
    ` · ${unsentParts(desc, { hidden, compact }).join(" · ")}`,
  ]);
}

/**
 * A copy button for an address: an icon with its name, at least 24 by 24,
 * that says Copied on itself; a copy that fails says so in a toast.
 * @param {string} address
 * @param {{ label?: string, showToast?: Function, className?: string }} [opts]
 */
export function copyButton(address, { label = "Copy address", showToast, className = "copy-ico" } = {}) {
  return copyIconButton({
    value: address,
    label,
    className,
    failText: "Couldn't copy the address",
    onFail: showToast,
    stopPropagation: true,
  });
}

/**
 * Saved contacts' names by address, loading the address book the first time,
 * and this wallet's own profiles' names: your other profile is no stranger.
 * @returns {(address: string) => string}
 */
export function contactNames(state, actions, ov) {
  const byAddress = new Map();
  const ab = state?.addressBook;
  // A contact whose name looks like another's says so wherever it shows.
  const alike = contactAlikeOf(ov, ab?.loaded ? ab.items : []);
  if (ab?.loaded && Array.isArray(ab.items)) {
    for (const entry of ab.items) {
      const addr = String(entry?.address ?? "").trim().toLowerCase();
      // As the wallet shows a name: what can't be seen in it as its codes.
      const name = contactNameText(entry?.name);
      if (addr && name) byAddress.set(addr, name);
    }
  } else if (state && !ab?.loading) {
    state.addressBook = { ...(ab || {}), loading: true };
    listAddressBook()
      .then((items) => {
        state.addressBook = { ...(state.addressBook || {}), loaded: true, loading: false, error: null, items };
        actions?.render?.()?.catch?.(() => {});
      })
      .catch(() => {
        state.addressBook = { ...(state.addressBook || {}), loading: false };
      });
  }
  const named = (address) => byAddress.get(String(address ?? "").trim().toLowerCase()) ?? ownProfileName(ov, address);
  // The wallet's profiles, every wallet's here, and its contacts, as a stranger's memo is told from theirs (sendersMemo).
  const among = {
    profiles: [
      ...(Array.isArray(ov?.accounts) ? ov.accounts : []).map((account, i) => ({ account, address: ov?.addresses?.[i] })),
      ...(Array.isArray(ov?.wallets) ? ov.wallets : []).flatMap((wallet) => (Array.isArray(wallet?.accounts) ? wallet.accounts.map((account) => ({ account })) : [])),
    ],
    contacts: ab?.loaded && Array.isArray(ab.items) ? ab.items.map((entry) => ({ address: entry?.address })) : [],
  };
  return Object.assign(named, { alike: (address) => (byAddress.has(String(address ?? "").trim().toLowerCase()) ? alike(address) : ""), among });
}

/**
 * A payment's memo where it's the sender's own words, not the wallet's: one
 * that came in from an address that isn't one of the wallet's profiles or
 * contacts (app-core's sendersMemo, as the web wallet tells it), said as
 * theirs, marked "Not a contact", which a .dusk name doesn't change: anyone
 * can register one. Who it's from is the name the row and the details' head
 * show already; with no one to name, app-core's words say it. Null for any
 * other memo.
 * @param {object} tx - an Activity row
 * @param {{ among?: object }} [contactName] - contactNames', with the profiles and contacts
 * @returns {{ memo: string, from: string } | null}
 */
export function theirMemo(tx, contactName) {
  if (tx?.route || tx?.bridge || tx?.sozu || tx?.entry?.memoBinary === true) return null;
  const received = tx?.direction === "in" && tx?.kind === TX_KIND.TRANSFER;
  const row = { category: received ? "received" : "sent", memo: String(tx?.memo ?? ""), counterparty: tx?.counterparty, counterpartyName: tx?.counterpartyName || null };
  const said = sendersMemo(row, contactName?.among ?? {});
  if (!said) return null;
  const named = Boolean(row.counterpartyName || row.counterparty);
  return { memo: said.memo, from: named ? "Not a contact" : said.from };
}

/**
 * A row's memo as it shows under its name, as web History shows it: what can't
 * be seen in it as its codes, line breaks too (safeText.js); "" for none, for a
 * memo of bytes, and for a bridge transfer's, which is an address or a hash.
 * @param {object} tx - an Activity row
 */
function rowMemo(tx) {
  if (tx?.route || tx?.entry?.memoBinary === true) return "";
  const memo = String(tx?.memo ?? "").trim();
  return memo ? safeText(memo).text : "";
}

function pulseClass(state, hash) {
  const p = state?.txPulse;
  if (!p || !hash || String(p.hash) !== hash || Date.now() - Number(p.at || 0) > 2500) return "";
  return p.kind === "bad" ? "is-pulse-bad" : "is-pulse-ok";
}

/**
 * One Activity row. Opening it shows the transaction's details.
 * @param {object} tx
 * @param {{
 *   state: object, actions: object, hidden: boolean, nodeUrl?: string,
 *   contactName: (address: string) => string,
 *   when: (tx: object) => string,
 *   context?: string,
 *   columns?: "rail" | "ledger",
 * }} ctx - `context`: the activity a row found past its page is of, for its
 *   details to show it from (`txDetailRow`), as Receive's requests hand theirs;
 *   `columns`: a desktop page's, who can see it on chain beside the amount
 *   ("rail"), or in a column of its own with the fee paid ("ledger")
 */
export function txRowEl(tx, { state, actions, hidden, nodeUrl, contactName, when, context, columns }) {
  const said = describeTx(tx, { contactName, nodeUrl });
  // Who can see it is said beside the amount ("Public", "Shielded"), or in a
  // ledger's column of its own, on every surface: not in the line under the name.
  const desc = { ...said, note: "" };
  const hash = String(tx?.hash ?? "");
  const sub = subText(desc, when(tx), { hidden, spoken: true });
  const memo = rowMemo(tx);
  // A stranger's memo is theirs, said so: in quotes, under who it's from.
  const theirs = memo ? theirMemo(tx, contactName) : null;
  // What the row says, for the button that opens it.
  const spoken = !desc.amount ? "" : hidden && !desc.amount.text ? "amount hidden" : amountText(desc.amount, false);
  const label = [desc.alias ? `${desc.name} · ${desc.alias}` : desc.name, desc.alike, desc.afterAll ? AFTER_ALL_TEXT : "", sub, visibilityText(tx), spoken, desc.unsent ? "" : desc.statusWord, memo ? (theirs ? `memo “${memo}”, ${theirs.from}` : `memo ${memo}`) : ""].filter(Boolean).join(", ");

  const open = () => {
    if (!state || !hash) return;
    // A fresh look: what was marked till it's opened is marked once more, this time.
    state.afterAllOpen = null;
    if (context) state.txDetailRow = { context, hash, reading: false, row: tx };
    state.txDetailHash = hash;
    // Back from the details returns here: Activity, a contact's page, or Home.
    state.txDetailFrom = ["activity", "contacts"].includes(state.route) ? state.route : "home";
    state.route = "tx";
    actions?.render?.()?.catch?.(() => {});
  };

  const cls = [
    "tx-row",
    desc.tone === "pending" ? "is-pending" : "",
    desc.failed ? "is-failed" : "",
    state?.highlightTx && String(state.highlightTx).toLowerCase() === hash ? "is-highlight" : "",
    pulseClass(state, hash),
  ].filter(Boolean);

  return h("li", { class: cls.join(" ") }, [
    h("span", { class: "row-icon tx-icon", "aria-hidden": "true", html: txIconSvg(desc.icon) }),
    h("div", { class: "row-main" }, [
      h("div", { class: "tx-name-line" }, [
        h("button", { class: "tx-open", type: "button", "aria-label": label, onclick: open }, [
          h("span", { class: desc.isAddress ? "tx-name mono" : "tx-name", title: desc.isAddress || desc.evm ? desc.address : undefined }, [
            ...nameParts(desc),
            desc.alias ? h("span", { class: "tx-alias", text: ` · ${desc.alias}` }) : null,
          ]),
        ]),
        desc.isAddress || desc.evm
          ? copyButton(desc.address, {
              label: desc.evm ? `Copy ${desc.evmChain} address` : "Copy address",
              showToast: actions?.showToast,
              className: "copy-ico tx-copy",
            })
          : null,
      ].filter(Boolean)),
      // The button's name says these already.
      desc.afterAll ? h("div", { class: "row-sub tx-after-all", "aria-hidden": "true", text: AFTER_ALL_TEXT }) : null,
      sub ? subEl(desc, when(tx), hidden, { compact: columns === "rail" }) : null,
      // A ledger's transaction ID, short, to check against the explorer's at a glance.
      columns === "ledger" && hash ? h("div", { class: "row-sub tx-hash mono", "aria-hidden": "true", title: hash, text: shortHash(hash) }) : null,
      desc.alike ? h("div", { class: "row-sub tx-alike", "aria-hidden": "true", text: desc.alike }) : null,
      // A stranger's: who it's from first, then their words, small, muted and in quotes, one line.
      memo && theirs
        ? h("div", { class: "row-sub tx-memo tx-memo--theirs", "aria-hidden": "true" }, [h("span", { class: "tx-memo__from", text: theirs.from }), h("span", { class: "tx-memo__text", text: `“${memo}”` })])
        : memo
          ? h("div", { class: "row-sub tx-memo", "aria-hidden": "true", text: memo })
          : null,
    ].filter(Boolean)),
    columns === "ledger" ? h("div", { class: "tx-cell tx-cell--vis", "aria-hidden": "true", text: visibilityText(tx) }) : null,
    columns === "ledger" ? h("div", { class: "tx-cell tx-cell--fee", "aria-hidden": "true" }, feeCell(desc, hidden)) : null,
    h("div", { class: "tx-right", "aria-hidden": "true" }, [
      // A ledger's Amount column is never blank: one that failed with nothing
      // known of what it would have moved says so, muted.
      amountEl(desc.amount, hidden) ?? (columns === "ledger" && desc.unsent ? h("div", { class: "tx-amount is-muted", text: "—" }) : null),
      desc.statusWord && !desc.unsent ? h("div", { class: `tx-status tx-status--${desc.tone}`, text: desc.statusWord }) : null,
      columns !== "ledger" && !(desc.statusWord && !desc.unsent) ? h("div", { class: "tx-vis", text: visibilityText(tx) }) : null,
    ].filter(Boolean)),
    columns === "ledger" ? quickActions(tx, desc, { nodeUrl, actions }) : null,
  ].filter(Boolean));
}

/**
 * A transaction ID by its first and last six characters: "a1b2c3…d4e5f6".
 * @param {string} hash
 * @returns {string}
 */
export const shortHash = (hash) => (hash.length > 14 ? `${hash.slice(0, 6)}…${hash.slice(-6)}` : hash);

/**
 * What an explorer link's tooltip says: that it leaves the wallet, and for where.
 * @param {string} url
 * @returns {string}
 */
export function explorerTitle(url) {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {}
  return host ? `Open in external explorer (${host})` : "Open in external explorer";
}

// A ledger row's own Copy transaction ID and Open in explorer, small, beside
// its amount: a press on either doesn't open the row. One that never reached
// the network has no page in the explorer.
function quickActions(tx, desc, { nodeUrl, actions }) {
  const hash = String(tx?.hash ?? "");
  if (!hash) return h("div", { class: "tx-cell tx-cell--actions" });
  const onChain = !(desc.unsent && !desc.failed);
  const url = onChain ? explorerTxUrl(String(tx?.sent?.nodeUrl ?? nodeUrl ?? ""), hash) : null;
  // Each named with its row's own short ID, told apart from every other row's.
  const id = shortHash(hash);
  return h("div", { class: "tx-cell tx-cell--actions" }, [
    copyIconButton({
      value: hash,
      label: `Copy transaction ID ${id}`,
      className: "copy-ico tx-copy tx-quick",
      failText: "Couldn't copy the transaction ID",
      onFail: actions?.showToast,
      stopPropagation: true,
      attrs: { title: "Copy transaction ID" },
    }),
    url
      ? h("button", {
          class: "copy-ico tx-copy tx-quick",
          type: "button",
          title: explorerTitle(url),
          "aria-label": `Open transaction ${id} in explorer`,
          html: iconSvg("ext"),
          onclick: async (e) => {
            e?.stopPropagation?.();
            const ok = await openUrl(url);
            if (!ok) actions?.showToast?.("Couldn't open the explorer");
          },
        })
      : null,
  ].filter(Boolean));
}

// The fee a row's own transaction paid, failed ones' too: "0.0037 DUSK". A
// row has a fee only where this account paid it (app-core's history: a
// payment that came in was paid for by its sender), so an unstake or a Sozu
// unstake, whose DUSK comes back, still shows the gas it paid.
function feeCell(desc, hidden) {
  if (!desc.fee || desc.fee === "0") return ["—"];
  return [balance(hidden, desc.fee), h("span", { class: "tx-unit", text: " DUSK" }), desc.failed ? h("span", { class: "tx-cell__note", text: " paid" }) : null].filter(Boolean);
}
