import { isOptionsPage } from "./env.js";
import { requestDraftOf } from "../lib/requestLink.js";
import { routeFromPathname } from "../../web/routes.js";
import { initWebPaymentLink } from "../../web/paymentLink.js";
import { readWebResetEpoch } from "../../web/session.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";
const WEB_BASE = typeof import.meta !== "undefined" && import.meta.env?.BASE_URL ? import.meta.env.BASE_URL : "/";

const initialWebDraft = IS_WEB_BUILD
  ? (() => {
      try {
        return initWebPaymentLink({ win: globalThis.window, base: WEB_BASE, resetEpoch: readWebResetEpoch() });
      } catch {
        return null;
      }
    })()
  : null;

export const ONBOARD_ROUTES = new Set([
  "onboard_welcome",
  "onboard_create_password",
  "onboard_create_phrase",
  "onboard_create_confirm",
  "onboard_import",
]);

/**
 * The address book's state with nothing of any wallet in it: no contacts
 * read, no form filled in.
 */
export function emptyAddressBook() {
  return {
    // "manage" | "pick"
    mode: "manage",
    // route to return to when exiting contacts
    fromRoute: null,
    // When picking, which route to return to after selecting
    pickReturnRoute: null,
    // Prefill values when adding a new contact
    prefillAddress: "",
    prefillName: "",
    // UI state
    view: "list", // "list" | "detail" | "edit"
    query: "",
    loaded: false,
    loading: false,
    error: null,
    items: null,
    detailId: null,
    // edit form
    editId: null,
    editReturnView: "list",
    editName: "",
    editAddress: "",
    editShielded: false,
  };
}

export const state = {
  // home | send | confirm | convert | convert_confirm | stake | stake_confirm | sozu_confirm
  // | asset_add_token | asset_add_nft | asset_token | asset_token_confirm | asset_nft
  // | receive | activity | tx | options | contacts | onboarding_*...
  route: (() => {
    if (IS_WEB_BUILD) {
      if (initialWebDraft) return "send";
      try {
        return routeFromPathname(location.pathname, WEB_BASE);
      } catch {
        return "home";
      }
    }
    if (isOptionsPage) return "options";
    try {
      const r = new URLSearchParams(location.search).get("route");
      const allowed = new Set([
        "home",
        "send",
        "confirm",
        "convert",
        "convert_confirm",
        "stake",
        "stake_confirm",
        "sozu_confirm",
        "asset_add_token",
        "asset_add_nft",
        "asset_token",
        "asset_token_confirm",
        "asset_nft",
        "receive",
        "activity",
        "tx",
        "options",
        "contacts",
      ]);
      if (r && allowed.has(r)) return r;
    } catch {
      // ignore
    }
    return "home";
  })(),
  // Optional dashboard transaction highlight (e.g. opened from notifications)
  highlightTx: (() => {
    if (IS_WEB_BUILD) return null;
    try {
      return new URLSearchParams(location.search).get("tx") || null;
    } catch {
      return null;
    }
  })(),
  // Selected tx hash for the Tx details view
  txDetailHash: (() => {
    if (IS_WEB_BUILD) return null;
    try {
      return new URLSearchParams(location.search).get("hash") || null;
    } catch {
      return null;
    }
  })(),
  // The page a transaction's details were opened from, as an expanded popup passes it on.
  txDetailFrom: (() => {
    if (IS_WEB_BUILD) return null;
    try {
      const from = new URLSearchParams(location.search).get("from");
      return ["activity", "contacts", "home"].includes(from) ? from : null;
    } catch {
      return null;
    }
  })(),
  overview: null,
  // Inline status notice displayed on lockedView after a cross-tab lock/invalidation (web target).
  lockNotice: "",
  // Hide balances as chosen in this popup, once chosen: an overview read
  // before the choice was saved doesn't undo it.
  hideBalances: null,
  // Appearance as chosen on this page, once chosen, likewise.
  theme: null,
  // Send, filled in by a request link the page was opened with, or nothing yet.
  draft: (() => {
    if (IS_WEB_BUILD) return initialWebDraft;
    try {
      return requestDraftOf(location.search);
    } catch {
      return null;
    }
  })(),
  // Watched assets cache (tokens + NFTs)
  assets: null,
  // Selected asset for detail views
  assetTokenContractId: null,
  assetNft: null, // { contractId, tokenId } or null
  // Draft contract call for token actions
  assetTxDraft: null,
  toast: null,
  // { hash: string, kind: "ok"|"bad", at: number }
  txPulse: null,
  onboard: {
    // mode: "create" | "import"
    mode: null,
    mnemonic: null,
    password: "",
    reveal: false,
  },
  receive: {
    // Receive screen state
    tab: "public", // "public" | "shielded"
    amountDusk: "", // Optional amount encoded into receive QR / request link
    memo: "", // Optional memo/message included in request link
  },
  addressBook: emptyAddressBook(),
  // The wallet the address book's state is of: its first public account.
  contactsWallet: "",
  needsRefresh: true,
  lastOrigin: null,
  // A new token when a switch of network, profile or wallet starts (context.js).
  context: null,
};
