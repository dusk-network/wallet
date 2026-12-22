// Storage facade used across all platforms.
//
// In the Chrome extension we use chrome.storage.local.
// In Tauri/web we fall back to localStorage.

import { kv } from "../platform/storage.js";
import { migrationKeys } from "../web/legacy/keys.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

// Tests load the storage and reset policies without a Vite target.
export const webStorageKeys = IS_WEB_BUILD || typeof __DUSK_TARGET__ === "undefined" ? migrationKeys : {};

// Keep the existing name to avoid touching call sites.
export const storage = kv;

export const STORAGE_KEYS = {
  VAULT: "dusk_vault_v1", // the one encrypted mnemonic from before VAULT_V2; moved there on unlock (vault.js)
  VAULT_V2: "dusk_vault_v2", // { version: 2, wallets: [{ id, n, data, iv, salt, iterations }] }: every wallet's encrypted mnemonic
  UNLOCK_GUARD: "dusk_unlock_guard_v1", // { failures, nextAllowedAt }
  SETTINGS: "dusk_settings_v1",
  SEND_PASSWORD: "dusk_send_password_v1", // lux, as text: the amount above which a send asks for the password; absent while it's off (sendPassword.js)
  PERMISSIONS: "dusk_permissions_v1", // { [origin]: { profileId, accountIndex, grants, connectedAt, updatedAt } }: one wallet's sites, from before PERMISSIONS_V2; moved there on unlock
  PERMISSIONS_V2: "dusk_permissions_v2", // { [walletId]: { [origin]: { profileId, accountIndex, grants, connectedAt, updatedAt } } }: each wallet's sites (permissions.js)
  SITE_RECORDS: "dusk_site_records_v1", // What each site asked and how it was answered, by wallet (siteRecords.js)
  TXS: "dusk_txs_v1", // { [hash]: { walletId, origin, nodeUrl, kind, submittedAt, status, error? } }
  TXS_EPOCH: "dusk_txs_epoch_v1", // number: how many times TXS was cleared for a wallet reset
  ACCOUNT_NAMES: "dusk_account_names_v1", // { [walletId]: { [profileIndex]: string } }
  ADDRESS_BOOK: "dusk_addressbook_v1", // contacts in plain text, from before CONTACTS; moved there on unlock
  CONTACTS: "dusk_contacts_v2", // { [walletPlace]: { v, iv, data } }: each wallet's contacts, encrypted (contactsCrypto.js)
  ASSETS: "dusk_assets_v1", // { [walletId]: { [networkKey]: { [profileIndex]: { tokens: [], nfts: [] } } } }
  NETWORK_STATUS: "dusk_network_status_v1", // { nodeStatus, proverStatus, archiverStatus, lastChecked, errors }
  REWARD_RATES: "dusk_reward_rates_v1", // { [network]: { at, rate } }: native staking's estimate, read once a day (rewardRate.js)
  MEASURED_RATES: "dusk_measured_rates_v1", // { [key]: { at, text } }: the staking rates last measured from the chain, kept a day (keptMeasures.js)
  AUTO_LOCK_ACTIVITY: "dusk_auto_lock_activity_v1", // { lastActivityAt }
  VERIFIED_NAMES: "dusk_verified_names_v1", // { [network]: { [account]: { name: string|null, at } } }
  BRIDGE_ARRIVALS: "dusk_bridge_arrivals_v1", // { epoch, items: { [depositHash]: { hash, at } } }: one wallet's arrivals, from before BRIDGE_ARRIVALS_V2; moved there on unlock
  BRIDGE_ARRIVALS_V2: "dusk_bridge_arrivals_v2", // { epoch, wallets: { [walletId]: { [depositHash]: { hash, at } } } }: deposits to DuskEVM seen there, per wallet, under TXS_EPOCH (bridgeArrival.js)
  PAYMENT_REQUESTS: "dusk_payment_requests_v1", // { [walletId]: [{ at, id, lux, memo, network, to, paid? }] }: the requests made in Receive, per wallet (paymentRequests.js)
  RESET_PENDING: "dusk_reset_pending_v1", // { at }: a wallet reset that hasn't cleared all the old wallet's data
  WORKER_RELOAD: "dusk_worker_reload_v1", // version: the last one the pages reloaded for an old worker
  WALLETS: "dusk_wallets_v1", // { active: key, wallets: { [key]: { walletId, accounts, name? } } }: what the switcher shows of each wallet (wallets.js)
  NOTICE_TOKENS: "dusk_notice_tokens_v1", // { [hash]: { token, wallet, at } }: the app's arrival notices' tokens, each taken once (noticeTokens.js)
  KEPT_BALANCES: "dusk_kept_balances_v1", // { ["<nodeUrl>\n<account>"]: { balance, balanceAt, shieldedBalance, shieldedBalanceAt, staked, stakedAt } }: the balances read last, shown where they can't be read (keptBalances.js)
  KEPT_STAKING: "dusk_kept_balances_v1_staking",
  KEPT_SOZU: "dusk_kept_balances_v1_sozu",
  LAST_SENDS: "dusk_last_sends_v1", // { ["<walletId>\n<nodeUrl>"]: { hash, at, state } }: each wallet's last payment from its own pages, kept apart from Activity's records, for the tab the wallet runs in (lastSends.js)
  WAITING_SENDS: "dusk_waiting_sends_v1", // { [sendId]: { walletId, nodeUrl, profileIndex, privacy, to, toName?, lux, feeLux, memo, at, ended?, error? } }: payments from Send waiting for the network, or not sent (waitingSends.js)
  WEB_CONNECT_RECEIPTS: "dusk_web_connect_receipts_v1", // { v: 1, entries: [{ k, h, s, r?, hash?, at }] }: standalone web /connect.html post-auth idempotency receipts, bounded (web/connectReceipts.js)
  ...webStorageKeys,
  WEB_SESSION: "dusk_web_session_v1", // { v: 1, epoch, resetEpoch, ownerTabId, sessionId, reason, vaultSig, at }: single-active-tab ownership lease on standalone web (web/session.js)
};
