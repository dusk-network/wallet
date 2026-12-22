// What a wallet reset clears besides the vault and the site permissions: every
// wallet's transactions, shielded notes, history, deposits' arrivals on
// DuskEVM, contacts, profile labels and tokens, the wallets' names, what sites
// asked, the sends the app on Android looks for while it's away, Send's draft
// kept by the page, payments from Send that waited for the network and
// weren't sent, the balances read last, and the settings, so the network is
// the build's default again and no address stays. And what removing one wallet
// clears of it alone (forgetWalletData).
//
// A reset is noted before the vault goes. If any of these can't be cleared,
// the reset fails and stays noted, and no new wallet is made until another
// reset, or the next one's creation, clears them all: a new wallet never sees
// the old one's data.
//
// A restore after a forgotten password notes the wallet it makes, and stays
// noted until that wallet's vault is: one cut short in between leaves no
// vault, and the next wallet made here keeps those contacts only if it's
// the same wallet. That wallet's profile labels and tokens stay with them, and
// so does the network when it's one of Dusk's own (listedSettings): everything
// else goes as with a reset, a custom node included.

import { forgetMigration } from "../web/legacy/state.js";
import { forgetAccountNames, keepOnlyAccountNamesOf } from "./accountNames.js";
import { clearActivityStore, forgetWalletActivity } from "./activityStore.js";
import { forgetWalletAssets, keepOnlyAssetsOf } from "./assetsStore.js";
import { clearArrivals, forgetWalletArrivals } from "./bridgeArrival.js";
import { clearContacts, forgetWalletContacts, keepOnlyContactsOf } from "./contactsStore.js";
import { clearPermissions } from "./permissions.js";
import { clearSettings } from "./settings.js";
import { clearSiteRecords, forgetWalletSiteRecords } from "./siteRecords.js";
import { clearShieldedStore, forgetWalletNotes } from "./shieldedStore.js";
import { keyedStore } from "./keyedStore.js";
import { storage, STORAGE_KEYS, webStorageKeys } from "./storage.js";
import { clearTxs, forgetWalletTxs } from "./txStore.js";
import { clearWaitingSends, forgetWalletUnsent } from "./waitingSends.js";
import { forgetKeptBalances } from "./keptBalances.js";
import { forgetLastSends } from "./lastSends.js";
import { clearWallets } from "./wallets.js";
import { forgetWalletRequests, keepOnlyRequestsOf } from "./paymentRequests.js";
import { forgetAppArrivals } from "../platform/notices.js";
import { forgetSendDrafts } from "./sendDraftStore.js";
import { forgetNoticeTokens } from "./noticeTokens.js";

// A reset runs every reset action. Removing one wallet runs only forget
// actions, each scoped to its ID or accounts. Permissions are cleared by
// the reset caller before the vault is deleted.
const scoped = forget => ({ reset: () => forget(), forget });

export const storagePolicies = () => [
  { keys: [STORAGE_KEYS.TXS, STORAGE_KEYS.TXS_EPOCH], reset: clearTxs, forget: forgetWalletTxs },
  { reset: clearShieldedStore, forget: forgetWalletNotes },
  { reset: clearActivityStore, forget: (walletId, accounts) => forgetWalletActivity({ walletId, accounts }) },
  { keys: [STORAGE_KEYS.BRIDGE_ARRIVALS, STORAGE_KEYS.BRIDGE_ARRIVALS_V2], reset: clearArrivals, forget: forgetWalletArrivals },
  { keys: [STORAGE_KEYS.ADDRESS_BOOK, STORAGE_KEYS.CONTACTS], reset: id => id ? keepOnlyContactsOf(id) : clearContacts(), forget: forgetWalletContacts },
  { keys: [STORAGE_KEYS.ACCOUNT_NAMES], reset: keepOnlyAccountNamesOf, forget: forgetAccountNames },
  { keys: [STORAGE_KEYS.ASSETS], reset: keepOnlyAssetsOf, forget: forgetWalletAssets },
  { keys: [STORAGE_KEYS.PAYMENT_REQUESTS], reset: keepOnlyRequestsOf, forget: forgetWalletRequests },
  { keys: [STORAGE_KEYS.WALLETS], reset: clearWallets },
  { keys: [STORAGE_KEYS.SETTINGS], reset: clearSettings },
  { keys: [STORAGE_KEYS.SITE_RECORDS], reset: clearSiteRecords, forget: forgetWalletSiteRecords },
  scoped(forgetAppArrivals),
  { keys: [STORAGE_KEYS.NOTICE_TOKENS], ...scoped(forgetNoticeTokens) },
  scoped(forgetSendDrafts),
  { keys: [STORAGE_KEYS.WAITING_SENDS], reset: clearWaitingSends, forget: forgetWalletUnsent },
  {
    keys: [STORAGE_KEYS.KEPT_BALANCES, STORAGE_KEYS.KEPT_STAKING, STORAGE_KEYS.KEPT_SOZU],
    reset: () => forgetKeptBalances(),
    forget: (_, accounts) => forgetKeptBalances(Array.isArray(accounts) ? accounts : []),
  },
  { keys: [STORAGE_KEYS.LAST_SENDS], ...scoped(forgetLastSends) },
  { keys: [STORAGE_KEYS.PERMISSIONS, STORAGE_KEYS.PERMISSIONS_V2], handledBy: "clearAllPermissions", forget: clearPermissions },
  { keys: [STORAGE_KEYS.VAULT, STORAGE_KEYS.VAULT_V2, STORAGE_KEYS.UNLOCK_GUARD], handledBy: "clearVault" },
  { keys: [STORAGE_KEYS.RESET_PENDING], handledBy: "endReset" },
  { keys: [STORAGE_KEYS.WEB_SESSION], handledBy: "beginDestructiveReset" },
  { keys: [STORAGE_KEYS.AUTO_LOCK_ACTIVITY], handledBy: "lockWallet" },
  { keys: [STORAGE_KEYS.WORKER_RELOAD], handledBy: "oldWorker" },
  { keys: [STORAGE_KEYS.WEB_CONNECT_RECEIPTS], reset: keyedStore(STORAGE_KEYS.WEB_CONNECT_RECEIPTS).clear, forget: forgetWalletWebReceipts },
  ...(typeof __DUSK_TARGET__ === "undefined" || __DUSK_TARGET__ === "web"
    ? Object.values(webStorageKeys).map(key => ({ keys: [key], reset: keyedStore(key).clear, forget: forgetMigration }))
    : []),
  ...[STORAGE_KEYS.VERIFIED_NAMES, STORAGE_KEYS.NETWORK_STATUS, STORAGE_KEYS.REWARD_RATES,
    STORAGE_KEYS.MEASURED_RATES, STORAGE_KEYS.SEND_PASSWORD]
    .map(key => ({ keys: [key], reset: keyedStore(key).clear })),
];

async function applyToStores(action, id, accounts) {
  const results = await Promise.allSettled(storagePolicies().map(async store => store[action]?.(id, accounts)));
  return results.every(result => result.status === "fulfilled");
}

/**
 * Note that a reset began, before anything is cleared: for a restore, with
 * the wallet it makes (`keepContactsOf`, its ID).
 * @param {{ keepContactsOf?: string }} [opts]
 */
export async function beginReset({ keepContactsOf } = {}) {
  await storage.set({ [STORAGE_KEYS.RESET_PENDING]: { at: Date.now(), ...(keepContactsOf ? { keepContactsOf } : {}) } });
}

/**
 * Clear the old wallet's data, every store tried. Throws when a store
 * couldn't be cleared, and the reset stays pending. A wallet restored in
 * place of the old one (`keepContactsOf`, its ID) keeps its own contacts.
 * @param {{ keepContactsOf?: string | null }} [opts]
 */
export async function clearWalletData({ keepContactsOf } = {}) {
  if (!await applyToStores("reset", keepContactsOf)) {
    throw new Error("The old wallet's data couldn't be cleared. Try again.");
  }
}

/** End a reset: once all is cleared, or once a new wallet's vault is made. */
export async function endReset() {
  await storage.remove(STORAGE_KEYS.RESET_PENDING);
}

/**
 * Clear the old wallet's data, then end the reset.
 * @param {{ keepContactsOf?: string }} [opts]
 */
export async function finishReset(opts = {}) {
  await clearWalletData(opts);
  await endReset();
}

/**
 * Before a new wallet is made: finish a reset that couldn't clear
 * everything, keeping the contacts of the wallet a restore was making. Throws
 * while it still can't. The reset stays noted until the new wallet's vault is
 * made (endReset), so the caller learns whether there was one, and which
 * wallet a restore was making: its contacts stay only if it's the one made.
 * @returns {Promise<{ pending: boolean, keepContactsOf: string | null }>}
 */
export async function finishPendingReset() {
  const pending = (await storage.get(STORAGE_KEYS.RESET_PENDING))?.[STORAGE_KEYS.RESET_PENDING];
  if (!pending) return { pending: false, keepContactsOf: null };
  const keepContactsOf = typeof pending.keepContactsOf === "string" && pending.keepContactsOf ? pending.keepContactsOf : null;
  await clearWalletData({ keepContactsOf });
  return { pending: true, keepContactsOf };
}

async function forgetWalletWebReceipts(walletId) {
  const stored = (await storage.get(STORAGE_KEYS.WEB_CONNECT_RECEIPTS))?.[STORAGE_KEYS.WEB_CONNECT_RECEIPTS];
  if (!stored || !Array.isArray(stored.entries) || !stored.entries.length) return;
  const kept = stored.entries.filter((entry) => {
    try {
      const tuple = JSON.parse(entry?.k);
      return !(Array.isArray(tuple) && tuple[0] === walletId);
    } catch {
      return false;
    }
  });
  if (kept.length === stored.entries.length) return;
  if (!kept.length) await storage.remove(STORAGE_KEYS.WEB_CONNECT_RECEIPTS);
  else await storage.set({ [STORAGE_KEYS.WEB_CONNECT_RECEIPTS]: { v: 1, entries: kept } });
}

/**
 * Forget a removed wallet's data, and nothing of another's: its sites and
 * what they asked, transactions, arrivals, labels, tokens, contacts, notes,
 * history, web connect receipts, and a payment typed in Send for it. Every
 * store is tried; one that can't be cleared keeps that wallet's data, which
 * no other wallet reads.
 * @param {{ walletId: string, accounts: string[] }} wallet - its first public account, and its profiles' accounts
 * @returns {Promise<boolean>} whether all of it went
 */
export async function forgetWalletData({ walletId, accounts }) {
  const id = String(walletId ?? "").trim();
  if (!id) return false;
  return applyToStores("forget", id, accounts);
}
