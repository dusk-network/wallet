// Local (in-process) message handler implementing a subset of the extension
// background message API.
//
// This lets the same UI (popup/full) run without chrome.runtime messaging,
// which is how we reuse it in Tauri desktop/mobile.

import { armVaultClearCheck, checkResetPassword, checkVaultPassword, clearVault, committedVaultRecord, loadVault, unlockVault } from "../shared/vault.js";
import { getSettings, normalizeAutoLock, rememberNodeChain, setSettings } from "../shared/settings.js";
import { getAccountNames, setAccountName } from "../shared/accountNames.js";
import { rememberRequest } from "../shared/paymentRequests.js";
import { clearAllPermissions } from "../shared/permissions.js";
import { SITE_COMMANDS, handleSiteCommand } from "./siteCommands.js";
import { walletOverview } from "./overview.js";
import { handleSendCommand, recoveredPayment, waitingEngine } from "./sendCommands.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../shared/storageLock.js";
import { chainIdForChoice, readChainId } from "../shared/networkStatus.js";
import { WALLET_MESSAGE_EVENT } from "../shared/constants.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { serializeError } from "../shared/transport.js";
import { getTxEpoch, getTxMeta, listTxs, onTxSettled, patchTxMeta, putTxMeta, setTxWriteGuard } from "../shared/txStore.js";
import { typedRecipientName } from "../shared/txRecord.js";
import { beginReset, finishReset } from "../shared/walletReset.js";
import { followTransaction } from "../engine/txFollower.js";
import { isShieldedTxMeta, recheckTx, recordTxEvent } from "../shared/txReconcile.js";
import { assertScreenWallet, engineContactsVault, handleUiCommand, networkChoice, saveNetwork } from "./uiCommands.js";
import { clearSendPasswordTickets, setSendPasswordLimit } from "../shared/sendPassword.js";
import { handleWalletCommand, installWallet, keepWalletShown } from "./walletCommands.js";
import { activeWalletId, getWalletDirectory } from "../shared/wallets.js";
import { arrivalNotice, askForNotices, mayNotify, noticesState, saidNoticesOff, waitingNotice } from "../shared/phoneNotices.js";
import { appNoticesAllowed, askAppNotices, hideAppAmounts, settleAppArrival, showAppNotice, waitAppSend, watchAppArrival } from "../platform/notices.js";
import { incomingNoticeToken, isIncomingNoticeToken, noticeTokenFor, takeNoticeToken } from "../shared/noticeTokens.js";
import { isPhone } from "../ui/lib/device.js";
import { contactsStore, moveLegacyContacts } from "../shared/contactsStore.js";
import { formatDusk } from "../shared/amount.js";
import { shortAddress } from "../ui/lib/strings.js";
import { dropLocalWaitingQueue, followHandedOver, noteHandingOver, setWaitingWriteGuard, stopWaitingSends, waitingForNetwork, waitingSendsOf } from "../shared/waitingSends.js";
import { TX_KIND } from "../shared/constants.js";
import { callEngine, engineStatus as readEngineStatus, unlockedNow } from "../engine/methods.js";
import {
  abortShieldedSync,
  configure,
  getAccounts,
  getAddresses,
  isUnlocked,
  lock,
  seedMoonlightNonces,
  setHandOverHook,
  setPendingNullifierFence,
  setPrePropagateFence,
  setShieldedWriteFence,
  startShieldedSync,
  unlockWallets,
  removeWallet,
  walletIdOf,
} from "../shared/walletEngine.js";
import { createWebSessionController } from "../web/session.js";

// Build-time target guard so web multi-tab coordination tree-shakes cleanly out of Tauri/extension builds.
const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

function withLifecycleLock(fn, { timeout = true } = {}) {
  return IS_WEB_BUILD && timeout
    ? withStorageLock(WALLET_LIFECYCLE_LOCK, fn, { timeoutMs: webSession.lockTimeoutMs })
    : withStorageLock(WALLET_LIFECYCLE_LOCK, fn);
}

function runWebOwner(fn, { notify = false, expectedSessionId = null } = {}) {
  if (!IS_WEB_BUILD) return fn();
  return withLifecycleLock(async () => {
    assertWebOwner(expectedSessionId);
    const res = await fn();
    if (notify) webSession.notifyOtherTabs();
    return res;
  });
}

let webRevokeDrain = Promise.resolve();
const webSession = IS_WEB_BUILD
  ? createWebSessionController({
      onRevoked: (reason) => {
        // Synchronously abort shielded sync, drop in-memory tickets and queued retries
        // (zero shared storage writes), notify the UI immediately, and drain any in-flight
        // critical section under WALLET_LIFECYCLE_LOCK before calling engine lock().
        abortShieldedSync();
        clearSendPasswordTickets();
        dropLocalWaitingQueue("locked");
        tellPage({ type: "DUSK_UI_LOCK_STATE", isUnlocked: false, reason, fromOtherTab: true });
        webRevokeDrain = webRevokeDrain
          .then(() =>
            withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
              if (!webSession?.isCurrentOwner() && isUnlocked()) {
                lock();
                tellWaitingForApp();
              }
            })
          )
          .catch(() => {});
      },
      onExternalChange: ({ hasVault, resetEpoch, reason, settingsChanged, walletsChanged }) => {
        if (settingsChanged) {
          tellPage({ type: "DUSK_UI_NETWORK_CHANGED", fromOtherTab: true, settingsChanged: true });
        }
        if (walletsChanged) {
          tellPage({ type: "DUSK_UI_WALLETS_CHANGED", fromOtherTab: true, hasVault, resetEpoch, reason });
        }
      },
    })
  : null;

if (IS_WEB_BUILD && webSession) {
  webSession.start();
  setPrePropagateFence(() => webSession.isCurrentOwner());
  setShieldedWriteFence(() => webSession.isCurrentOwner());
  setPendingNullifierFence(() => {
    const startResetEpoch = webSession.resetEpoch();
    return () => webSession.hasRawVault() && webSession.resetEpoch() === startResetEpoch;
  });
  setTxWriteGuard({
    fence: () => webSession.isCurrentOwner(),
    // Independent txStore writers always acquire WALLET_LIFECYCLE_LOCK (with no 15s
    // interactive timeout); awaited nested writers that already hold WALLET_LIFECYCLE_LOCK
    // pass `lock: false` explicitly so unrelated concurrent writes can never skip locking.
    lock: (fn) => withStorageLock(WALLET_LIFECYCLE_LOCK, fn),
  });
  setWaitingWriteGuard({
    fence: () => webSession.isCurrentOwner(),
    lock: (fn) => withStorageLock(WALLET_LIFECYCLE_LOCK, fn),
  });
}

const WEB_OWNER_UI_COMMANDS = /*#__PURE__*/ new Set([
  "DUSK_UI_SET_CUSTOM_GAS",
  "DUSK_UI_SET_NFT_SETTINGS",
  "DUSK_UI_SET_HIDE_BALANCES",
  "DUSK_UI_SET_LOCK_ON_LEAVE",
  "DUSK_UI_SET_THEME",
]);

function requireScreenWalletId(message) {
  const status = engineStatus();
  if (!status.isUnlocked) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
  if (!String(message.walletId ?? "").trim()) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet ID required");
  assertScreenWallet(message, status);
  return String(status.accounts?.[0] ?? "").trim();
}

function assertWebLifecycleReady(entryLifecycleGen) {
  if (!IS_WEB_BUILD) return;
  webSession.requireCapabilities();
  if (webSession.lifecycleGen() !== entryLifecycleGen) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
}

function assertWebVaultRevision(message, actionWord) {
  if (!IS_WEB_BUILD) return;
  const expectedRevision = typeof message.expectedVaultRevision === "string" ? message.expectedVaultRevision.trim() : "";
  if (!expectedRevision || expectedRevision !== webSession.currentVaultRevision()) {
    throw rpcError(ERROR_CODES.UNAUTHORIZED, `Your wallet changed in another tab. Refresh and try ${actionWord} again.`);
  }
}

// Recheck the authorized keys inside the vault lock, at the actual deletion.
async function clearAuthorizedVault(authorizedKeys, action) {
  if (!IS_WEB_BUILD) return clearVault();
  armVaultClearCheck(() => {
    const liveKeys = webSession.vaultKeysSignature();
    if (liveKeys === "unavailable" || liveKeys !== authorizedKeys) {
      throw rpcError(ERROR_CODES.UNAUTHORIZED, `Your wallet changed in another tab. Refresh and try ${action} again.`);
    }
  });
  try {
    await clearVault();
  } finally {
    armVaultClearCheck(null);
  }
}

async function claimAndUnlockWallets({ wallets, walletKey, claimOpts, failReason }) {
  if (IS_WEB_BUILD) webSession.claim(claimOpts);
  try {
    await unlockWallets({ wallets, walletKey });
  } catch (err) {
    lock();
    if (IS_WEB_BUILD) webSession.release({ reason: failReason });
    throw err;
  }
  if (IS_WEB_BUILD && !webSession.isCurrentOwner()) {
    lock();
    webSession.reconcile();
    throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
  }
}

function assertWebOwner(expectedSessionId = null) {
  if (!IS_WEB_BUILD) return;
  if (webSession.isCurrentOwner(expectedSessionId)) return;
  webSession.reconcile();
  throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
}

async function seedPendingMoonlightNonces(walletId, nodeUrl) {
  if (!IS_WEB_BUILD || !walletId || !nodeUrl) return;
  try {
    const [txs, waiting] = await Promise.all([
      listTxs({ walletId, nodeUrl }).catch(() => []),
      waitingSendsOf({ walletId, nodeUrl }).catch(() => []),
    ]);
    const handedOverWaiting = waiting
      .filter((r) => r && r.hash && r.nonce && r.privacy !== "shielded" && !r.ended)
      .map((r) => ({ ...r, status: r.went ? "submitted" : "unknown" }));
    seedMoonlightNonces([...txs, ...handedOverWaiting]);
  } catch {
    // best-effort
  }
}

// A node's chain ID being asked for again: the app has no status checks, so
// a node whose chain ID couldn't be read when it was chosen is asked as the
// wallet draws, once at a time and at most every 30 seconds, as the
// extension's checks do. Once read, the page draws again (popup/app.js).
let askingChain = null;
let chainAskedAt = -Infinity;

// A notice's tap is anyone's to send: Android opens the app for any other
// app, with what it likes in the tap. The wallet's own notice carries a token
// made for its send and kept on the phone (shared/noticeTokens.js): only a
// tap with it opens the send, and only its news goes on the send's record
// (DUSK_UI_TX_NOTICED). One token a send, whichever notice asks first.
const noticeTokenOf = (hash, walletId) => noticeTokenFor(hash, String(walletId ?? "")).catch(() => "");

// What a payment's notice says of it, as Activity does: how much, but not
// while balances are hidden (`hidden`, else as the settings say now), and to
// whom: the contact's name, a profile's of this wallet, the .dusk name it was
// sent to, else its short address.
async function paymentOf({ kind, to, amount, toName, walletId, memo }, { hidden = null } = {}) {
  if (String(kind ?? "") !== TX_KIND.TRANSFER || !to) return {};
  if (hidden === null) hidden = (await getSettings().catch(() => null))?.hideBalances === true;
  const address = String(to);
  const contacts = await contactsStore(engineContactsVault(localEngineCall))
    .list()
    .catch(() => []);
  const own = isUnlocked() ? [getAccounts(), getAddresses()].map((list) => (Array.isArray(list) ? list.indexOf(address) : -1)).find((i) => i >= 0) : undefined;
  const label = own === undefined ? "" : String((await getAccountNames(String(walletId ?? getAccounts()[0] ?? "")).catch(() => ({})))?.[String(own)] ?? "").trim() || `Profile ${own + 1}`;
  const name = contacts.find((contact) => contact?.address === address)?.name || label || typedRecipientName(toName) || shortAddress(address);
  return { amount: hidden || !amount ? "" : formatDusk(String(amount)), to: name, memo: String(memo ?? "") };
}

// A payment's arrival as a notice, in the app on a phone: once the person
// asked for notices (phoneNotices.js) and while Android lets the app show
// them, read each time, and only while they're away from it: what came of
// it, how much and to whom, but on a locked phone that hides what notices
// say, only what came of it. Heard here, Android stops looking for it
// (watchArrival); each send's notice shows once.
async function noticeArrival({ hash, ok, tx }) {
  if (!isPhone()) return;
  heardHere.add(hash);
  settleAppArrival(hash).catch(() => {});
  if (globalThis.document?.visibilityState !== "hidden") return;
  if (!(await mayNotify(appNoticesAllowed))) return;
  const { title, network, body } = arrivalNotice({ kind: tx.kind, ok, nodeUrl: tx.nodeUrl, ...(await paymentOf(tx)) });
  await showAppNotice({ title, body, publicBody: network, hash, token: await noticeTokenOf(hash, tx.walletId) }).catch(() => {});
}

// However a send's outcome is learned, while the app is away.
onTxSettled((hash, tx) => {
  noticeArrival({ hash, ok: tx.status === "executed", tx }).catch(() => {});
});

// The sends whose outcome the wallet heard in this run, which Android was told
// to stop looking for (noticeArrival).
const heardHere = new Set();

// A send the person asked to hear of, for Android to look for once the app
// leaves the screen, when it cuts the page's network (android/ArrivalJob.kt):
// its notice, for either outcome, comes from there. Its words with its amount
// and without, from one look-up: Android takes the one balances being hidden
// or not says as it posts the notice (hideAppAmounts), so it's told of the
// send once. One whose outcome was heard while that was looked up isn't
// told at all: Android has let it go.
async function watchArrival(hash, tx) {
  if (!hash || !isPhone() || !(await mayNotify(appNoticesAllowed))) return;
  const { kind, nodeUrl, walletId } = tx;
  const payment = await paymentOf(tx, { hidden: false });
  const went = arrivalNotice({ kind, ok: true, nodeUrl, ...payment });
  const failed = arrivalNotice({ kind, ok: false, nodeUrl, ...payment });
  const hidden = arrivalNotice({ kind, ok: true, nodeUrl, ...payment, amount: "" });
  const token = await noticeTokenOf(hash, walletId);
  if (heardHere.has(hash)) return;
  await watchAppArrival({
    hash,
    nodeUrl,
    title: went.title,
    failTitle: failed.title,
    body: went.body,
    hiddenBody: hidden.body,
    publicBody: went.network,
    wallet: String(walletId ?? ""),
    token,
  });
}

// Whether balances are hidden, kept where Android reads it as it posts a
// send's notice: as the app starts, and as it's turned on or off.
const tellAppAmounts = async () => {
  if (isPhone()) await hideAppAmounts((await getSettings().catch(() => null))?.hideBalances === true);
};
tellAppAmounts().catch(() => {});

// A send handed to the node, followed as each one is: Android looks for it
// once the app leaves the screen, where the person asked for notices
// (watchArrival); one found on the node after a hand-over with no clear
// answer (`found`) is looked up at once; and the wallet waits for its block,
// or for it to drop out, keeping what came of it on its record.
function followSent(hash, { record, txEpoch, found = false, originSession = null }) {
  const fence = IS_WEB_BUILD ? () => webSession.isCurrentOwner(originSession) : undefined;
  watchArrival(hash, record).catch(() => {});
  if (found) {
    recheckTx(hash, { fence })
      .then(({ event }) => {
        if (!IS_WEB_BUILD || webSession.isCurrentOwner(originSession)) {
          tellPage({ type: "DUSK_UI_TX_STATUS", ...event });
        }
      })
      .catch(() => {});
  }

  followTransaction(hash, txEpoch, event => recordTxEvent(event, { epoch: txEpoch, fence }))
    .then(async () => {
      const current = txEpoch === undefined || (await getTxEpoch().catch(() => -1)) === txEpoch;
      if (current && (!fence || fence()) && engineStatus().isUnlocked) {
        await startShieldedSync({ force: false });
      }
    }).catch(() => {});
}

// A payment from Send waiting for the network, told to Android for the app's
// time away (android/ArrivalJob.kt's Waiting): the app signs and sends only
// while it's open, so the notice says it goes out once the app's opened
// again, and once the network's back, to open it to send it. Told as one
// starts or stops waiting, wherever Android lets the app show notices, as
// for money coming in, whether or not the person asked to hear of arrivals
// (Tell me when it arrives): a payment that hasn't gone out is said so
// either way (Chen's, filmed: never asked, the app put away, no notice
// came). None for none.
let waitingTold = Promise.resolve("");
function tellWaitingForApp() {
  if (!isPhone()) return waitingTold;
  waitingTold = waitingTold
    .then(async (said) => {
      const [first] = waitingForNetwork();
      const setup =
        first && (await appNoticesAllowed().catch(() => false))
          ? { wallet: first.walletId, nodeUrl: first.nodeUrl, ...waitingNotice(await paymentOf({ kind: TX_KIND.TRANSFER, to: first.to, amount: first.lux, toName: first.toName, walletId: first.walletId })) }
          : null;
      const key = JSON.stringify(setup);
      if (key !== said) await waitAppSend(setup).catch(() => {});
      return key;
    })
    .catch(() => "");
  return waitingTold;
}

// How the payments from Send that wait for the network reach the wallet, as
// the extension's background has them: the node asked whether it answers and
// where one handed over stands, the engine to call one off or forget one that
// never went, the page told whether one waits (waitingSends.js).
const waitingHost = {
  ...waitingEngine(localEngineCall),
  session: IS_WEB_BUILD ? () => webSession.currentSessionId() : undefined,
  canRecover: (expectedSession = null) => !IS_WEB_BUILD || Boolean(webSession?.isCurrentOwner(expectedSession)),
  // Handed to the node: kept as a sent one, from when it was made, and looked
  // up by its ID at once; `unclear`, as a send with no clear answer.
  follow: async ({ record, hash, unclear = false, txEpoch, session = null }) => {
    const originSession = IS_WEB_BUILD ? (session ?? webSession.currentSessionId()) : null;
    if (IS_WEB_BUILD && !originSession) return false;
    const fence = IS_WEB_BUILD ? () => webSession.isCurrentOwner(originSession) : undefined;
    const epoch = txEpoch !== undefined ? txEpoch : await getTxEpoch();
    const meta = recoveredPayment(record, unclear);
    const persisted = await putTxMeta(hash, meta, { epoch, fence });
    if (!persisted) return false;
    if (IS_WEB_BUILD && record.privacy !== "shielded" && record.nonce) {
      seedMoonlightNonces([{ ...meta, hash }]);
    }
    if (!unclear && (!IS_WEB_BUILD || webSession?.isCurrentOwner(originSession))) {
      recheckTx(hash, { fence })
        .then(({ event }) => {
          if (!IS_WEB_BUILD || webSession?.isCurrentOwner(originSession)) {
            tellPage({ type: "DUSK_UI_TX_STATUS", ...event });
          }
        })
        .catch(() => {});
    }
    return true;
  },
  tell: (message) => {
    tellPage(message);
    if (message?.type === "DUSK_UI_SEND_WAITING") tellWaitingForApp();
  },
  // A payment began its first try: Android's told, as the app may be left before it's through.
  changed: () => {
    tellWaitingForApp();
  },
};

// A payment from Send is kept with its transaction's ID and nonce before the
// engine hands it to the node, on every try (waitingSends.js): one that can't
// be kept isn't handed over. Those being handed over as the app stopped are
// looked up on the node.
setHandOverHook(async ({ sendId, hash, nonce }) => {
  // Always invoked inside DUSK_UI_SEND_TX's WALLET_LIFECYCLE_LOCK attempt.
  if (!(await noteHandingOver(sendId, { hash, nonce }, waitingHost, { lock: false }))) throw new Error("Not kept");
});
// On standalone web, only the lease-owning tab reconciles handed-over payments
// (opening a second locked tab must never mark another tab's in-flight send "not sent").
if (!IS_WEB_BUILD) {
  followHandedOver(waitingHost).catch(() => {});
}

// As the app starts, nothing waits here: the payments waiting for the network
// live in this page, and one that waited as Android ended the app, or as the
// page went, is said not sent (waitingSends.js). What Android was told of it
// goes, its notice and its looks for the network with it (Astra's: started
// again, leaving the app said once more that a payment waits). Told again as
// the wallet's read, should this first word not reach it.
tellWaitingForApp();

// The wallet locks: a payment waiting for the network goes out only while its wallet is open.
async function lockWallet() {
  clearSendPasswordTickets();
  // Always invoked inside WALLET_LIFECYCLE_LOCK (DUSK_UI_LOCK, lockIfIdle, Reset, Restore, removeWallet).
  await stopWaitingSends("locked", waitingHost, { lock: false }).catch(() => {});
  lock();
  tellWaitingForApp();
}

// Auto-lock in the app, as the extension's background does it: the wallet
// locks once it's gone this long without a press or a key in it (the page's
// DUSK_UI_ACTIVITY), looked at every half minute while the page runs, and as
// the page asks for anything, as when the app comes back to the front after
// Android stopped its timers. Immediately is the page's (popup/app.js).
const AUTO_LOCK_CHECK_MS = 30_000;
let lastActivity = Date.now();

async function lockIfIdle() {
  if (!engineStatus().isUnlocked) return false;
  const minutes = Number((await getSettings())?.autoLockTimeoutMinutes ?? 0);
  if (!(minutes > 0) || Date.now() - lastActivity < minutes * 60_000) return false;
  return withLifecycleLock(async () => {
    if (!engineStatus().isUnlocked) return false;
    const latestMinutes = Number((await getSettings())?.autoLockTimeoutMinutes ?? 0);
    if (!(latestMinutes > 0) || Date.now() - lastActivity < latestMinutes * 60_000) return false;
    await lockWallet();
    if (IS_WEB_BUILD) webSession.release({ reason: "auto_lock" });
    tellPage({ type: "DUSK_UI_LOCK_STATE", isUnlocked: false, reason: "auto_lock" });
    return true;
  });
}

try {
  setInterval(() => lockIfIdle().catch(() => {}), AUTO_LOCK_CHECK_MS);
} catch {
  // No timers here.
}

function tellPage(message) {
  try {
    globalThis.window?.dispatchEvent(new CustomEvent(WALLET_MESSAGE_EVENT, { detail: message }));
  } catch {
    // no page to tell
  }
}

async function ensureEngineConfigured() {
  const settings = await getSettings();
  configure({
    nodeUrl: settings.nodeUrl,
    proverUrl: settings.proverUrl,
    archiverUrl: settings.archiverUrl,
    chainId: settings.chainId,
    accountCount: settings.accountCount,
    selectedAccountIndex: settings.selectedAccountIndex,
  });
  if (settings.chainId === null && !askingChain && Date.now() - chainAskedAt >= 30_000) {
    chainAskedAt = Date.now();
    askingChain = readChainId(settings.nodeUrl)
      .then((chainId) => rememberNodeChain(settings.nodeUrl, chainId))
      .then((changed) => {
        if (changed) tellPage({ type: "DUSK_UI_NETWORK_CHANGED" });
      })
      .catch(() => false)
      .finally(() => {
        askingChain = null;
      });
  }
  return settings;
}

const engineStatus = () => readEngineStatus(!IS_WEB_BUILD || Boolean(webSession?.isCurrentOwner()));

function localEngineCall(method, params) {
  if (IS_WEB_BUILD && (method === "engine_contactsOpen" || method === "engine_contactsSeal")) assertWebOwner();
  return callEngine("local", method, params);
}

// The wallet sites are connected to now: the one unlocked, or, while locked,
// the one the next unlock opens (background/siteWallet.js).
async function webSiteWalletId(status = engineStatus()) {
  if (status.isUnlocked) return String(status.accounts?.[0] ?? "");
  return await activeWalletId().catch(() => "");
}

/**
 * What standalone web's isolated connect window (web/connectHost.js) reads of
 * this page's wallet: the engine's status as this tab's lease allows it, its
 * configuration, and the lease's tab coordination. Null outside the web build.
 */
export const webConnectBackend = IS_WEB_BUILD
  ? /*#__PURE__*/ Object.freeze({
      status: () => engineStatus(),
      ensureEngineConfigured: () => ensureEngineConfigured(),
      siteWalletId: (status) => webSiteWalletId(status ?? engineStatus()),
      isCurrentOwner: () => webSession.isCurrentOwner(),
      hasRawVault: () => webSession.hasRawVault(),
      vaultRevision: () => webSession.currentVaultRevision(),
      notifyOtherTabs: () => webSession.notifyOtherTabs(),
    })
  : null;

/**
 * Synchronous web pagehide teardown: clears local ownership, bumps the page
 * lifecycle generation, aborts shielded sync, drops in-memory send-password
 * tickets and waiting-send retries, and wipes unlocked key material before
 * `pagehide` returns (zero localStorage writes).
 */
export function teardownWebPageSync() {
  if (!IS_WEB_BUILD) return;
  webSession.revokeLocally();
  abortShieldedSync();
  clearSendPasswordTickets();
  dropLocalWaitingQueue("closed");
  lock();
}

/**
 * @param {any} message
 */
export async function localSend(message) {
  try {
    // Capture page lifecycle generation synchronously before ANY await (including lockIfIdle)
    // so a pagehide firing at any point during unlock/create/restore/reset aborts cleanly.
    const entryLifecycleGen = IS_WEB_BUILD ? webSession.lifecycleGen() : null;
    // Web tab lifecycle hooks (reconcile on visibility/pageshow; in-memory teardown on pagehide).
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_WEB_RECONCILE") {
      webSession.reconcile();
      await lockIfIdle().catch(() => {});
      return { ok: true, isUnlocked: engineStatus().isUnlocked };
    }
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_WEB_PAGEHIDE") {
      teardownWebPageSync();
      return { ok: true };
    }
    // On web, check idle expiry BEFORE accepting resumed activity (prevents a woken tab
    // from extending an expired session). On non-web, preserve original DUSK_UI_ACTIVITY ordering.
    if (message?.type === "DUSK_UI_ACTIVITY") {
      if (IS_WEB_BUILD && (await lockIfIdle().catch(() => false))) {
        return { ok: true };
      }
      lastActivity = Date.now();
      return { ok: true };
    }
    // Gone long enough without one: locked before anything is answered.
    await lockIfIdle().catch(() => {});
    if (message?.type === "DUSK_UI_SET_AUTO_LOCK") {
      return await runWebOwner(
        async () => {
          const next = await setSettings({ autoLockTimeoutMinutes: normalizeAutoLock(message.autoLockTimeoutMinutes ?? 0) });
          lastActivity = Date.now();
          return { ok: true, autoLockTimeoutMinutes: next.autoLockTimeoutMinutes };
        },
        { notify: true }
      );
    }
    const uiCtx = { engineCall: localEngineCall, ensureEngineConfigured, getEngineStatus: engineStatus };
    // Fenced wallet-private writes from Settings/Receive on standalone web.
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_SET_ACCOUNT_NAME") {
      return await runWebOwner(
        async () => ({ ok: true, result: await setAccountName(requireScreenWalletId(message), Number(message.index) || 0, message.name) }),
        { notify: true }
      );
    }
    if (IS_WEB_BUILD && SITE_COMMANDS.has(message?.type)) {
      return await handleSiteCommand(message, {
        lifecycle: withLifecycleLock, ownerWrite: runWebOwner,
        getEngineStatus: engineStatus, getEngineStatusStrict: engineStatus,
        siteWalletId: webSiteWalletId, changed: () => webSession.notifyOtherTabs(),
      });
    }
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_REMEMBER_REQUEST") {
      return await runWebOwner(async () => ({ ok: true, result: await rememberRequest(requireScreenWalletId(message), message.request) }));
    }
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_SET_SEND_PASSWORD") {
      const originSession = webSession.currentSessionId();
      assertWebOwner(originSession);
      return await runWebOwner(
        async () => {
          const status = engineStatus();
          if (!status.isUnlocked) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
          const limit = message.limitLux === null ? null : String(message.limitLux ?? "");
          if (limit !== null && !/^\d+$/.test(limit)) throw rpcError(ERROR_CODES.INVALID_PARAMS, "That isn't an amount.");
          await checkVaultPassword(message.password, status.walletKey);
          assertWebOwner(originSession);
          await setSendPasswordLimit(limit);
          return { ok: true };
        },
        { notify: true, expectedSessionId: originSession }
      );
    }
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_SEND_PASSWORD_PROVE") {
      const originSession = webSession.currentSessionId();
      assertWebOwner(originSession);
      return await runWebOwner(
        async () => {
          const res = await handleUiCommand(message, uiCtx);
          if (!webSession.isCurrentOwner(originSession)) {
            clearSendPasswordTickets();
            webSession.reconcile();
            throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
          }
          return res;
        },
        { expectedSessionId: originSession }
      );
    }
    if (IS_WEB_BUILD && WEB_OWNER_UI_COMMANDS.has(message?.type)) {
      return await runWebOwner(
        async () => {
          const res = await handleUiCommand(message, uiCtx);
          if (message?.type === "DUSK_UI_SET_HIDE_BALANCES") {
            await Promise.all([tellWaitingForApp(), tellAppAmounts().catch(() => {})]);
          }
          return res;
        },
        { notify: true }
      );
    }
    if (IS_WEB_BUILD && message?.type === "DUSK_UI_CONTACTS") {
      assertWebOwner();
      // uiCommands.js acquires WALLET_LIFECYCLE_LOCK when op === "clear" or message.walletId is set.
      if (message.op !== "list" && message.op !== "clear" && !message.walletId) {
        return await runWebOwner(() => handleUiCommand(message, uiCtx));
      }
    }
    const common = await handleUiCommand(message, uiCtx);
    // Balances hidden or shown: a waiting payment's notice says its amount,
    // or not, from now on, the app put away next included (round 40's
    // second review: it kept the amount, balances hidden); and Android's
    // told, for the notice of a payment on its way, which it words as it
    // posts it.
    if (message?.type === "DUSK_UI_SET_HIDE_BALANCES") {
      await Promise.all([tellWaitingForApp(), tellAppAmounts().catch(() => {})]);
    }
    if (IS_WEB_BUILD && common && message?.type === "DUSK_UI_SET_ACCOUNT_INDEX") {
      webSession.notifyOtherTabs();
    }
    if (common) return common;
    // Switch, add, remove and rename wallets, and change the password.
    const wallets = await handleWalletCommand(message, {
      engineCall: localEngineCall,
      ensureEngineConfigured,
      getEngineStatus: async () => engineStatus(),
      // Locked as the extension's background locks it: the page is told,
      // and shows the unlock form (a switch that failed, a removal cut short).
      lock: async (reason = "remove") => {
        await lockWallet();
        if (IS_WEB_BUILD) webSession.release({ reason });
        tellPage({ type: "DUSK_UI_LOCK_STATE", isUnlocked: false, reason });
      },
      // Another wallet: what waited to go out on the one before doesn't.
      beforeSwitch: () => stopWaitingSends("switched", waitingHost, { lock: false }).catch(() => {}),
      afterSwitch: IS_WEB_BUILD
        ? async () => {
            const settings = await getSettings().catch(() => null);
            await seedPendingMoonlightNonces(String(getAccounts()?.[0] ?? ""), settings?.nodeUrl);
          }
        : undefined,
      withVaultMutation: IS_WEB_BUILD ? (reason, fn) => webSession.withVaultMutation(reason, fn) : undefined,
      walletsChanged: () => {
        tellPage({ type: "DUSK_UI_WALLETS_CHANGED" });
        if (IS_WEB_BUILD) webSession.notifyOtherTabs();
      },
    });
    if (wallets) return wallets;
    // Wallet lifecycle operations share one lock so persisted and in-memory
    // identities cannot be changed independently.
    if (message?.type === "DUSK_UI_UNLOCK") {
      return await withLifecycleLock(async () => {
        if (engineStatus().isUnlocked) return { ok: true, accounts: getAccounts() };
        if (isUnlocked()) lock();
        let preVault = null;
        if (IS_WEB_BUILD) {
          assertWebLifecycleReady(entryLifecycleGen);
          if (!webSession.hasRawVault()) throw rpcError(ERROR_CODES.UNAUTHORIZED, "No wallet found");
          preVault = webSession.snapshotVault();
        }
        // Password verification runs BEFORE touching WEB_SESSION so a wrong password never revokes the owner tab.
        const unlocked = await unlockVault(message.password);
        const { wallets } = unlocked;
        let expectedVaultSig = null;
        if (IS_WEB_BUILD) {
          if (webSession.lifecycleGen() !== entryLifecycleGen) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
          if (!webSession.hasRawVault()) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet vault is missing or was cleared.");
          const verified = webSession.resolveExpectedVaultState(preVault, committedVaultRecord(unlocked));
          if (!verified) {
            throw rpcError(ERROR_CODES.UNAUTHORIZED, "Your wallet changed in another tab. Refresh and try again.");
          }
          expectedVaultSig = verified.sig;
        }
        lastActivity = Date.now();
        await ensureEngineConfigured();
        await claimAndUnlockWallets({
          wallets,
          walletKey: (await getWalletDirectory().catch(() => ({}))).active,
          claimOpts: { reason: "unlock", expectedLifecycleGen: entryLifecycleGen, expectedVaultSig },
          failReason: "unlock_failed",
        });
        await keepWalletShown(unlockedNow());
        // Contacts kept in plain text before they were encrypted move into
        // this wallet's record (background/index.js does the same).
        await moveLegacyContacts(engineContactsVault(localEngineCall)).catch(() => {});
        if (IS_WEB_BUILD) {
          const settings = await getSettings().catch(() => null);
          await seedPendingMoonlightNonces(String(getAccounts()?.[0] ?? ""), settings?.nodeUrl);
          followHandedOver(waitingHost).catch(() => {});
        }
        return { ok: true, accounts: getAccounts() };
      });
    }

    if (message?.type === "DUSK_UI_LOCK") {
      return await withLifecycleLock(
        async () => {
          await lockWallet();
          if (IS_WEB_BUILD) webSession.release({ reason: "manual_lock" });
          if (isUnlocked()) throw new Error("Wallet lock did not complete");
          return { ok: true };
        },
        { timeout: false }
      );
    }

    if (message?.type === "DUSK_UI_RESET_WALLET") {
      return await withLifecycleLock(async () => {
        const existingVault = await loadVault();
        assertWebLifecycleReady(entryLifecycleGen);
        if (existingVault) assertWebVaultRevision(message, "resetting");
        const preVault = IS_WEB_BUILD ? webSession.snapshotVault() : null;
        // The password first, as for removing a wallet: a reset wipes them all.
        const resetCheck = existingVault ? await checkResetPassword(message.password) : null;
        let authorizedVaultKeys = null;
        if (IS_WEB_BUILD) {
          if (existingVault) {
            const verified = webSession.resolveExpectedVaultState(preVault, committedVaultRecord(resetCheck));
            if (!verified) {
              throw rpcError(ERROR_CODES.UNAUTHORIZED, "Your wallet changed in another tab. Refresh and try resetting again.");
            }
            authorizedVaultKeys = verified.keysSig;
          } else {
            const emptyKeys = webSession.vaultKeysSignatureForV2(null);
            if (!preVault || preVault.sig === "unavailable" || preVault.keysSig !== emptyKeys || webSession.hasRawVault()) {
              throw rpcError(ERROR_CODES.UNAUTHORIZED, "Your wallet changed in another tab. Refresh and try resetting again.");
            }
            authorizedVaultKeys = emptyKeys;
          }
          // Advance durable resetEpoch and clear ownership BEFORE the first destructive write,
          // re-validating entryLifecycleGen so a pagehide during password verification aborts cleanly.
          webSession.beginDestructiveReset({ reason: "reset", expectedLifecycleGen: entryLifecycleGen });
        }
        await lockWallet();
        if (isUnlocked()) throw new Error("Wallet lock did not complete");
        await beginReset();
        await clearAllPermissions();
        await clearAuthorizedVault(authorizedVaultKeys, "resetting");
        // Nothing of the old wallet stays: its transactions, shielded notes
        // and history, its names and addresses, and the node it was on. A
        // store that can't be cleared fails the reset and keeps it pending
        // (walletReset.js).
        await finishReset();
        // On the default network from now on.
        await ensureEngineConfigured();
        // Balances shown again, as the reset left them: Android's told, as a toggle tells it.
        await tellAppAmounts().catch(() => {});
        if (IS_WEB_BUILD) webSession.notifyOtherTabs();
        return { ok: true };
      });
    }

    if (message?.type === "DUSK_UI_CREATE_WALLET" || message?.type === "DUSK_UI_RESTORE_WALLET") {
      return await withLifecycleLock(async () => {
        let authorizedVaultKeys;
        const reason = message.type === "DUSK_UI_RESTORE_WALLET" ? "restore" : "create";
        const checkLifecycle = () => assertWebLifecycleReady(entryLifecycleGen);
        await installWallet(message, {
          engineCall: localEngineCall, ensureEngineConfigured, getEngineStatusStrict: engineStatus,
          walletIdOf, lockWallet,
          checkEntry(restore) {
            checkLifecycle();
            if (!IS_WEB_BUILD || !restore) return;
            assertWebVaultRevision(message, "restoring");
            authorizedVaultKeys = webSession.vaultKeysSignature();
            if (authorizedVaultKeys === "unavailable") throw rpcError(ERROR_CODES.UNAUTHORIZED, "Browser storage is unavailable.");
          },
          clearStaleEngine() {
            if (isUnlocked()) lock();
          },
          beforeCreate: checkLifecycle,
          beforeRestore() {
            checkLifecycle();
            assertWebVaultRevision(message, "restoring");
            if (IS_WEB_BUILD) webSession.beginDestructiveReset({ reason, expectedLifecycleGen: entryLifecycleGen });
          },
          clearVault: () => clearAuthorizedVault(authorizedVaultKeys, "restoring"),
          async unlock(wallets, wallet, pending) {
            const expectedVaultSig = IS_WEB_BUILD ? webSession.vaultSignatureForV2(committedVaultRecord(wallet)) : null;
            await claimAndUnlockWallets({
              wallets, walletKey: wallet.id, failReason: `${reason}_failed`,
              claimOpts: { reason, ...(reason === "create" && { bumpReset: pending }), expectedLifecycleGen: entryLifecycleGen, expectedVaultSig },
            });
            return unlockedNow();
          },
        });
        await tellAppAmounts().catch(() => {});
        return { ok: true, accounts: getAccounts() };
      });
    }

    if (message?.type === "DUSK_UI_SET_NODE_URL") {
      const { nodeUrl, accept, ...endpoints } = networkChoice(message);
      let webHadVault = false;
      let webOriginSession = null;
      if (IS_WEB_BUILD) {
        webHadVault = webSession.hasRawVault();
        if (webHadVault) {
          webOriginSession = webSession.currentSessionId();
          assertWebOwner(webOriginSession);
        }
      }

      // The chain ID the node signs for, fixed with it, as the background fixes it.
      const chainId = await chainIdForChoice(nodeUrl, { accept });
      const commitNetwork = async () => {
        if (IS_WEB_BUILD) {
          if (webHadVault) assertWebOwner(webOriginSession);
          else if (webSession.hasRawVault()) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
        }
        // What a check said of the network before is for that one.
        const next = await saveNetwork({ ...endpoints, nodeUrl, chainId });
        configure({ ...next.endpoints, chainId: next.chainId });
        if (IS_WEB_BUILD) {
          webSession.notifyOtherTabs();
          if (engineStatus().isUnlocked) {
            await seedPendingMoonlightNonces(String(getAccounts()?.[0] ?? ""), next.endpoints.nodeUrl);
          }
        }
        return next.response;
      };
      return await (IS_WEB_BUILD ? withLifecycleLock(commitNetwork) : commitNetwork());
    }

    if (message?.type === "DUSK_UI_OVERVIEW") {
      tellWaitingForApp();
      const vault = await loadVault();
      const settings = await ensureEngineConfigured();
      const status = engineStatus();
      const session = IS_WEB_BUILD ? webSession.currentSessionId() : null;
      const overview = await walletOverview({ vault, settings, status }, {
        engineCall: localEngineCall, waitingHost, notify: tellPage,
        siteWalletId: IS_WEB_BUILD ? webSiteWalletId : null,
        sync: () => startShieldedSync({ force: false }),
        current: walletId => {
          if (IS_WEB_BUILD && !webSession.isCurrentOwner(session)) return false;
          const live = engineStatus();
          return live.isUnlocked && String(live.accounts?.[0] ?? "") === walletId;
        },
      });
      return {
        ...overview,
        incomingNotices: settings.incomingNotices !== false,
        lockOnLeave: settings.lockOnLeave === true,
        ...(IS_WEB_BUILD && { vaultRevision: webSession.currentVaultRevision(), resetEpoch: webSession.resetEpoch() }),
      };
    }

    // Arrival notices on a phone: where they stand, the question Android asks
    // when the person taps Tell me when it arrives, and Sent having said they're off.
    if (message?.type === "DUSK_UI_NOTICES") return { ok: true, state: await noticesState(appNoticesAllowed) };
    if (message?.type === "DUSK_UI_NOTICES_ASK") {
      const state = await askForNotices(askAppNotices, appNoticesAllowed);
      // The send on Sent, on its way as the person asked: looked for once they leave.
      const meta = message.hash ? await getTxMeta(String(message.hash)).catch(() => null) : null;
      if (meta && !["executed", "failed", "removed"].includes(meta.status)) await watchArrival(String(message.hash), meta).catch(() => {});
      // Or still waiting for the network: Android says so while the app's away.
      tellWaitingForApp();
      return { ok: true, state };
    }
    if (message?.type === "DUSK_UI_NOTICES_SAID") {
      await saidNoticesOff(appNoticesAllowed);
      return { ok: true };
    }
    // Notices for money coming in (android/ArrivalJob.kt): turned on or off in
    // Settings, and the open wallet's token for their taps.
    if (message?.type === "DUSK_UI_SET_INCOMING_NOTICES") {
      return await runWebOwner(
        async () => {
          const next = await setSettings({ incomingNotices: message.on === true });
          return { ok: true, incomingNotices: next.incomingNotices !== false };
        },
        { notify: true }
      );
    }
    if (message?.type === "DUSK_UI_INCOMING_TOKEN") {
      const status = engineStatus();
      if (!status?.isUnlocked || !status.accounts?.[0]) return { ok: true, token: "" };
      return { ok: true, token: await incomingNoticeToken(String(status.accounts[0])) };
    }

    // A notice's tap opened the app on its send: a tap is anyone's to send,
    // so it's the notice's only with the token made for that send's notice
    // (noticeTokenOf), taken once, and else nothing (null). The notice's news,
    // what Android heard of it in its block (android/ArrivalJob.kt), goes on
    // its record as the background's watcher's news would, where the record
    // has no final word yet, and is still kept: history's sync forgets one
    // it has, and history says what came of it. The page shows it while the
    // app reconnects; the lookup after brings the fee.
    if (message?.type === "DUSK_UI_TX_NOTICED") {
      const hash = String(message.hash ?? "").trim();
      const token = String(message.token ?? "");
      if (!hash) throw rpcError(ERROR_CODES.INVALID_PARAMS, "hash is required");
      // Money that came in to one of the open wallet's accounts, as Android's
      // job told it: its profile, to open the payment in, with the wallet's
      // token for those notices.
      if (message.account) {
        const status = engineStatus();
        // Locked, as by its auto-lock while the page still showed it open: the
        // page keeps the tap for the unlock rather than drop it.
        if (!status?.isUnlocked) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
        const accounts = (status.accounts ?? []).map(String);
        const profileIndex = accounts.indexOf(String(message.account));
        const ours = profileIndex >= 0 && (await isIncomingNoticeToken(accounts[0], token).catch(() => false));
        return { ok: true, result: ours ? { incoming: true, profileIndex } : null };
      }
      if (!(await takeNoticeToken(hash, token).catch(() => false))) return { ok: true, result: null };
      const meta = await getTxMeta(hash).catch(() => null);
      const status = message.status === "executed" || message.status === "failed" ? message.status : "";
      if (!meta || !status || meta.status === "executed" || meta.status === "failed") return { ok: true, result: { patched: false } };
      const blockHeight = /^[1-9]\d*$/.test(String(message.blockHeight ?? "")) ? String(message.blockHeight) : undefined;
      const now = Date.now();
      await patchTxMeta(hash, {
        status,
        executedAt: now,
        ...(blockHeight ? { blockHeight } : {}),
        reservationStatus: isShieldedTxMeta(meta) ? "spent" : meta.reservationStatus,
        reservationUpdatedAt: isShieldedTxMeta(meta) ? now : meta.reservationUpdatedAt,
      });
      tellPage({ type: "DUSK_UI_TX_STATUS", hash, status, ok: status === "executed", ...(blockHeight ? { blockHeight } : {}) });
      return { ok: true, result: { patched: true } };
    }

    // A send looked up again by its ID, as the extension's background does:
    // the page hears what came of it.
    if (message?.type === "DUSK_UI_RECHECK_TX") {
      let originSession = null;
      if (IS_WEB_BUILD) {
        originSession = webSession.currentSessionId();
        assertWebOwner(originSession);
      }
      const hash = String(message.hash ?? "").trim();
      if (!hash) throw rpcError(ERROR_CODES.INVALID_PARAMS, "hash is required");
      const fence = IS_WEB_BUILD ? () => webSession.isCurrentOwner(originSession) : undefined;
      const { reconciled, event } = await recheckTx(hash, { fence });
      if (!IS_WEB_BUILD || webSession.isCurrentOwner(originSession)) {
        tellPage({ type: "DUSK_UI_TX_STATUS", ...event });
      }
      return { ok: true, result: reconciled };
    }

    const originSession = IS_WEB_BUILD ? webSession.currentSessionId() : null;
    const payment = await handleSendCommand(message, {
      ...uiCtx, getEngineStatusStrict: engineStatus, waitingHost,
      lifecycle: withLifecycleLock,
      ownerWrite: fn => runWebOwner(fn, { expectedSessionId: originSession }),
      assertOwner: () => assertWebOwner(originSession),
      fence: IS_WEB_BUILD ? () => webSession.isCurrentOwner(originSession) : undefined,
      lock: false,
      // Already under the lifecycle lock. A submission made before pagehide
      // still needs its receipt while this lease remains authoritative.
      submissionWrite: {
        lock: false, useDefaultFence: !IS_WEB_BUILD,
        fence: IS_WEB_BUILD ? () => webSession.isAuthoritativeOwner(originSession) : undefined,
      },
      waitingChanged: tellWaitingForApp,
      submitted: (hash, info) => followSent(hash, { ...info, originSession }),
    });
    return payment ?? { ok: false, error: "Unknown message" };
  } catch (err) {
    return { error: serializeError(err) };
  }
}
