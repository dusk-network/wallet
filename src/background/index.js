// Background service worker entry.

import { version as WORKER_VERSION } from "../../package.json";
import { clearVault, loadVault } from "../shared/vault.js";
import {
  approveOrigin,
  revokeOrigin,
  getPermissionForOrigin,
  endConnections,
  nextConnectionEnd,
} from "../shared/permissions.js";
import { getSettings, normalizeAutoLock, setSettings } from "../shared/settings.js";
import { noteSiteUse } from "../shared/siteRecords.js";
import { storage, STORAGE_KEYS } from "../shared/storage.js";
import { keepLastSend, lastSendOf, noteLastSendState } from "../shared/lastSends.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { approvalRecord } from "../wallet/approvals.js";
import { isAllowedDappOrigin } from "../shared/securityPolicy.js";
import { recordTxEvent, recheckTx, reconcileTxPresence } from "../shared/txReconcile.js";
import { SITE_COMMANDS, handleSiteCommand } from "../wallet/siteCommands.js";
import { handleHostCommand, lifecycleLock } from "../wallet/hostKernel.js";
import { handleSendCommand, waitingEngine } from "../wallet/sendCommands.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../shared/storageLock.js";

import {
  engineCall,
  ensureEngineConfigured,
  getEngineStatus,
  getEngineStatusStrict,
  invalidateEngineConfig,
  handleEngineReady,
  onEngineClosed,
} from "./engineHost.js";
import { handleRpc, keepBeforePropagate } from "./rpc.js";
import { offersRequestLink, openRequestLink } from "./requestLinks.js";
import { approvalShown, askKeptAgain, bindPendingWallet, cancelPendingApprovals, checkResume, closeSaidApproval, decideKept, getPending, keptApproval, requestKey, resolvePendingDecision } from "./pending.js";
import { approvalRecipientName, keepEngineNameCheck, siteNames } from "./siteNames.js";
import {
  broadcastChainChangedAll,
  broadcastProfilesChangedAll,
  broadcastWalletChanged,
  bindPortsForSenderOrigin,
  providerStateFor,
  registerDappPort,
  registerStorageChangeForwarder,
} from "./dappEvents.js";
import { siteWalletId } from "./siteWallet.js";

import {
  askPhoneNotices,
  notifyTxSubmitted,
  notifyTxExecuted,
  registerTxNotificationHandlers,
} from "./txNotify.js";
import { noticesState, saidNoticesOff } from "../shared/phoneNotices.js";
import { getAccountNames } from "../shared/accountNames.js";
import { contactsStore } from "../shared/contactsStore.js";
import {
  getTxEpoch,
  listTxs,
} from "../shared/txStore.js";
import { followHandedOver, noteHandingOver, stopWaitingSends, waitingSendsOf } from "../shared/waitingSends.js";
import { assertScreenWallet, engineContactsVault, handleUiCommand } from "../wallet/uiCommands.js";
import { openWalletName } from "../wallet/walletCommands.js";
import {
  checkAllEndpoints,
} from "../shared/networkStatus.js";
import {
  alarmsClear,
  getExtensionApi,
  runtimeGetURL,
  runtimeSendMessage,
  storageSessionGet,
  storageSessionRemove,
  storageSessionSet,
  tabsCreate,
} from "../platform/extensionApi.js";

registerTxNotificationHandlers();

const ext = getExtensionApi();

// ------------------------------
// Auto-lock timer
// ------------------------------
const AUTO_LOCK_ALARM_NAME = "dusk_auto_lock_check";
const AUTO_LOCK_ACTIVITY_KEY = STORAGE_KEYS.AUTO_LOCK_ACTIVITY;
const DAPP_ACTIVITY_METHODS = new Set([
  "dusk_sendTransaction",
  "dusk_watchAsset",
  "dusk_signMessage",
  "dusk_signAuth",
  "dusk_signTypedData",
]);

/** Last activity timestamp cache; persisted storage survives worker restarts. */
let lastActivityTimestamp = 0;

function normalizeActivityTimestamp(value) {
  const raw = value && typeof value === "object" ? value.lastActivityAt : value;
  const n = Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function readStoredActivityTimestamp() {
  try {
    const items = await storageSessionGet(AUTO_LOCK_ACTIVITY_KEY);
    return normalizeActivityTimestamp(items?.[AUTO_LOCK_ACTIVITY_KEY]);
  } catch {
    // fall back below
  }
  try {
    const items = await storage.get(AUTO_LOCK_ACTIVITY_KEY);
    return normalizeActivityTimestamp(items?.[AUTO_LOCK_ACTIVITY_KEY]);
  } catch {
    return 0;
  }
}

async function writeStoredActivityTimestamp(timestamp) {
  const record = { lastActivityAt: timestamp };
  try {
    await storageSessionSet({ [AUTO_LOCK_ACTIVITY_KEY]: record });
    return;
  } catch {
    // fall back below
  }
  try {
    await storage.set({ [AUTO_LOCK_ACTIVITY_KEY]: record });
  } catch {
    // Best effort; the in-memory timestamp still protects this worker instance.
  }
}

async function removeStoredActivityTimestamp() {
  try {
    await storageSessionRemove(AUTO_LOCK_ACTIVITY_KEY);
    return;
  } catch {
    // fall back below
  }
  try {
    await storage.remove(AUTO_LOCK_ACTIVITY_KEY);
  } catch {
    // ignore
  }
}

async function readActivityTimestamp() {
  if (lastActivityTimestamp > 0) return lastActivityTimestamp;
  lastActivityTimestamp = await readStoredActivityTimestamp();
  return lastActivityTimestamp;
}

/** Update activity timestamp to prevent auto-lock. */
async function updateActivity(timestamp = Date.now()) {
  lastActivityTimestamp = timestamp;
  await writeStoredActivityTimestamp(timestamp);
}

async function clearActivity() {
  lastActivityTimestamp = 0;
  await removeStoredActivityTimestamp();
}

async function ensureActivityTimestamp() {
  const current = await readActivityTimestamp();
  if (current > 0) return current;
  const now = Date.now();
  await updateActivity(now);
  return now;
}

// The wallet's last payment within the hour, sent or waiting to go: null for
// none, or while it's locked. Its own pages' last is kept apart (lastSends.js),
// as Activity's record of it goes once history has it; a site's is read from
// the records still kept.
const LAST_SEND_WITHIN_MS = 60 * 60_000;
async function lastSend() {
  const status = await getEngineStatus();
  if (!status.isUnlocked) return null;
  const walletId = String(status.accounts?.[0] ?? "");
  const { nodeUrl } = await getSettings();
  const since = Date.now() - LAST_SEND_WITHIN_MS;
  const records = await listTxs({ nodeUrl, walletId }).catch(() => []);
  const [sent] = records.filter((tx) => Number(tx.submittedAt) >= since);
  const kept = await lastSendOf({ walletId, nodeUrl }).catch(() => null);
  const keptRecord = kept ? records.find((tx) => tx.hash === kept.hash) : null;
  // Not one gone out after it waited: its record among the sends says it.
  const waiting = (await waitingSendsOf({ walletId, nodeUrl }).catch(() => [])).filter((send) => !send.went && Number(send.at) >= since).at(-1);
  const last = [
    sent && { at: Number(sent.submittedAt), state: String(sent.status ?? "submitted") },
    kept && Number(kept.at) >= since && { at: Number(kept.at), state: String(keptRecord?.status ?? kept.state) },
    waiting && { at: Number(waiting.at), state: waiting.held ? "held" : waiting.unclear ? "unclear" : waiting.waiting ? "waiting" : "not_sent" },
  ].filter(Boolean);
  return last.sort((a, b) => b.at - a.at)[0] ?? null;
}

// How the payments from Send that wait for the network reach the wallet: the
// node asked whether it answers and where one handed over stands, the engine
// to call one off or forget one that never went, the pages told whether one
// waits (waitingSends.js).
const waitingHost = {
  ...waitingEngine(engineCall, { found: lookUpFound }),
  tell: (message) => {
    runtimeSendMessage(message).catch(() => {});
  },
};

// A payment the node has after a hand-over with no clear answer: what came
// of it, looked up now, and the pages told.
function lookUpFound(hash) {
  recheckTx(hash)
    .then(({ event }) => emitUiTxStatus(event))
    .catch(() => {});
}

// Payments that were being handed to the node as the background stopped: asked of the node.
followHandedOver(waitingHost).catch(() => {});

// Firefox's engine tab closed, and the wallet open in it with it: as a lock
// does, payments waiting for the network end, said not sent, never going out
// by themselves once the wallet's open again. The engine's gone: nothing's
// asked of it, which would open its tab again.
onEngineClosed(() => {
  stopWaitingSends("closed", waitingHost, { engineGone: true }).catch(() => {});
});

const isOwnExtensionSender = (sender) => {
  const runtimeId = ext?.runtime?.id;
  return !runtimeId || sender?.id == null || sender.id === runtimeId;
};

// Whether a message comes from the page the engine runs in (offscreen.html in Chrome, engine.html in Firefox).
const fromEnginePage = (sender) => {
  if (!isOwnExtensionSender(sender)) return false;
  const from = String(sender?.url ?? "").split(/[?#]/)[0];
  return Boolean(from) && ["offscreen.html", "engine.html"].some((page) => runtimeGetURL(page) === from);
};

// Whether a message comes from one of this extension's own pages (popup, notification, options, engine).
const fromWalletPage = (sender) => {
  if (!isOwnExtensionSender(sender)) return false;
  const raw = runtimeGetURL("");
  if (!raw) return false;
  const base = raw.endsWith("/") ? raw : `${raw}/`;
  return String(sender?.url ?? "").startsWith(base);
};

async function lockWallet(reason) {
  // A payment waiting for the network goes out only while its wallet is open.
  await stopWaitingSends("locked", waitingHost).catch(() => {});
  await engineCall("engine_lock");
  if ((await getEngineStatusStrict())?.isUnlocked) throw new Error("Wallet lock did not complete");
  // Its site hears the wallet locked, as it did: not a refusal, nor another account.
  cancelPendingApprovals(null, "Wallet locked", { code: ERROR_CODES.UNAUTHORIZED });
  await clearActivity();
  broadcastProfilesChangedAll().catch(() => {});
  emitUiLockState(false, reason).catch(() => {});
}

// Every wallet the vault opened: `walletKey`'s unlocked, the others kept in
// the engine for a switch without the password.
async function unlockEngine(wallets, walletKey) {
  try {
    return await engineCall(
      "engine_unlock",
      { wallets, walletKey },
      { timeoutMs: 120_000 }
    );
  } catch (error) {
    await engineCall("engine_lock");
    if ((await getEngineStatusStrict())?.isUnlocked) {
      throw new Error("Wallet lock did not complete after unlock failure");
    }
    throw error;
  }
}

async function refreshActivity() {
  await updateActivity();
  setupAutoLockAlarm().catch(console.error);
}

async function unlockedAccounts(result) {
  return Array.isArray(result?.accounts) ? result.accounts : (await getEngineStatusStrict()).accounts;
}

async function ensureActivityTimestampIfUnlocked() {
  const status = await getEngineStatus();
  if (!status?.isUnlocked) return 0;
  return await ensureActivityTimestamp();
}

async function prepareDappActivityContext(request) {
  const method = String(request?.method ?? "");
  if (method !== "dusk_switchNetwork") return null;
  try {
    const settings = await getSettings();
    return { nodeUrl: String(settings?.nodeUrl ?? "") };
  } catch {
    return { nodeUrl: "" };
  }
}

async function updateDappActivity(request, context = null) {
  const method = String(request?.method ?? "");
  if (!DAPP_ACTIVITY_METHODS.has(method)) {
    if (method !== "dusk_switchNetwork") return;
    const beforeNodeUrl = String(context?.nodeUrl ?? "");
    const afterNodeUrl = String((await getSettings())?.nodeUrl ?? "");
    if (!beforeNodeUrl || !afterNodeUrl || beforeNodeUrl === afterNodeUrl) return;
  }
  const status = await getEngineStatus();
  if (!status?.isUnlocked) return;
  await updateActivity();
}

async function emitUiTxStatus(payload) {
  // The wallet's last payment's, where it's this one: kept for the tab the wallet runs in.
  noteLastSendState(String(payload?.hash ?? ""), String(payload?.status ?? "")).catch(() => {});
  try {
    await runtimeSendMessage({
      type: "DUSK_UI_TX_STATUS",
      ...payload,
    });
  } catch {
    // ignore
  }
}

async function emitUiLockState(isUnlocked, reason = "") {
  try {
    await runtimeSendMessage({
      type: "DUSK_UI_LOCK_STATE",
      isUnlocked: Boolean(isUnlocked),
      reason: String(reason ?? ""),
    });
  } catch {
    // ignore
  }
}

// Another wallet unlocked, or one added or removed: pages draw again.
async function emitUiWalletChanged() {
  try {
    await runtimeSendMessage({ type: "DUSK_UI_WALLET_CHANGED" });
  } catch {
    // ignore
  }
}

// A wallet removed or renamed, the open one or not: pages list them again.
function emitUiWalletsChanged() {
  runtimeSendMessage({ type: "DUSK_UI_WALLETS_CHANGED" }).catch(() => {});
}

// The store's reset count an engine event carries: its send's (see engine/runtime.js).
const eventEpoch = (message) => (Number.isInteger(message?.epoch) ? message.epoch : undefined);

// A send still marked on its way that no watcher follows: the engine's watcher
// gives up after 180 s and says so, and is gone with a browser restart. So it
// doesn't say "on its way" for good, its outcome is looked up as the wallet
// draws, at most once a minute, from a minute on: blocks come every 10 s or so.
// While a watcher may still be following it, only an outcome counts: that the
// node doesn't list it yet says nothing the watcher won't.
const LOOKED_UP_FROM_MS = 60_000;
const WATCHED_FOR_MS = 190_000;
const RECHECK_EVERY_MS = 60_000;
const recheckedAt = new Map();

async function recheckUnwatchedSends(txs) {
  const now = Date.now();
  const due = txs.filter(
    (tx) =>
      (tx?.status === "submitted" || tx?.status === "mempool") &&
      now - Number(tx.submittedAt ?? 0) >= LOOKED_UP_FROM_MS &&
      now - Math.max(Number(tx.lastCheckedAt ?? 0), recheckedAt.get(tx.hash) ?? 0) >= RECHECK_EVERY_MS
  );
  if (!due.length) return;
  const epoch = await getTxEpoch();
  for (const tx of due) {
    recheckedAt.set(tx.hash, now);
    const executionOnly = now - Number(tx.submittedAt ?? 0) < WATCHED_FOR_MS;
    const { status, error } = await reconcileTxPresence(tx.hash, { epoch, executionOnly });
    if (status === tx.status) continue;
    recheckedAt.delete(tx.hash);
    emitUiTxStatus({ hash: tx.hash, status, ok: status === "executed" ? true : status === "failed" ? false : undefined, error }).catch(() => {});
  }
}

/** Start or restart the auto-lock alarm based on current settings. */
async function setupAutoLockAlarm() {
  const settings = await getSettings();
  const timeout = settings.autoLockTimeoutMinutes ?? 0;

  // Clear any existing alarm first.
  await alarmsClear(AUTO_LOCK_ALARM_NAME);

  if (timeout > 0) {
    // Check every minute (or half the timeout if smaller).
    const periodInMinutes = Math.max(0.5, Math.min(1, timeout / 2));
    ext?.alarms?.create(AUTO_LOCK_ALARM_NAME, { periodInMinutes });
  }
}

/** Handle auto-lock alarm: check if wallet should be locked due to inactivity. */
async function handleAutoLockAlarm() {
  const settings = await getSettings();
  const timeout = settings.autoLockTimeoutMinutes ?? 0;

  if (timeout <= 0) return; // Auto-lock disabled.

  const status = await getEngineStatus();
  if (!status?.isUnlocked) return; // Already locked.

  const lastActivityAt = await readActivityTimestamp();
  if (!lastActivityAt) {
    await updateActivity();
    return;
  }

  const elapsed = Date.now() - lastActivityAt;
  const timeoutMs = timeout * 60 * 1000;

  if (elapsed >= timeoutMs) {
    console.log("[Dusk] Auto-locking wallet due to inactivity.");
    try {
      await withStorageLock(WALLET_LIFECYCLE_LOCK, () => lockWallet("auto_lock"));
    } catch (e) {
      console.error("[Dusk] Auto-lock failed:", e);
    }
  }
}

// Connections set to last a while go when their time is up, as one disconnected
// does, waiting requests with them; the alarm's set for the next.
const CONNECTION_END_ALARM_NAME = "dusk_connection_end";

async function followConnectionEnds() {
  const ended = await endConnections();
  if (ended.length) {
    const open = await siteWalletId().catch(() => "");
    for (const { walletId, origin } of ended) cancelPendingApprovals(origin, "Site disconnected", { wallets: [walletId], open });
  }
  await alarmsClear(CONNECTION_END_ALARM_NAME);
  const at = await nextConnectionEnd();
  if (at !== null) ext?.alarms?.create(CONNECTION_END_ALARM_NAME, { when: at + 1_000 });
}

// Listen for alarms.
ext?.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === AUTO_LOCK_ALARM_NAME) {
    handleAutoLockAlarm().catch(console.error);
  }
  if (alarm.name === CONNECTION_END_ALARM_NAME) {
    followConnectionEnds().catch(console.error);
  }
});

followConnectionEnds().catch(console.error);
ext?.storage?.onChanged?.addListener((changes) => {
  if (changes?.[STORAGE_KEYS.PERMISSIONS_V2]) followConnectionEnds().catch(console.error);
});

// Initialize auto-lock alarm on startup.
setupAutoLockAlarm().catch(console.error);

// Open the full wallet view on first install (MetaMask-style onboarding).
ext?.runtime?.onInstalled?.addListener((details) => {
  if (details?.reason !== "install") return;
  try {
    const url = runtimeGetURL("full.html");
    tabsCreate({ url }).catch(() => {});
  } catch {
    // ignore
  }
});

// Dapp provider ports (push events: profilesChanged, chainChanged, ...).
ext?.runtime?.onConnect?.addListener((port) => {
  if (port?.name === "DUSK_DAPP_PORT") {
    registerDappPort(port);
  }
});

// Keep provider state in sync even if storage is mutated from extension pages.
registerStorageChangeForwarder();

// Content scripts may only send dApp RPC and payment-link offers; every other
// runtime message is fail-closed to this extension's own pages.
const CONTENT_SCRIPT_MESSAGES = new Set([
  "DUSK_RPC_REQUEST",
  "DUSK_REQUEST_LINK_OFFER",
  "DUSK_REQUEST_LINK_OPEN",
]);

// For when a site last used its connection: anything but what any page can ask.
const OPEN_TO_ALL = new Set(["dusk_getCapabilities", "dusk_chainId", "dusk_openPaymentLink"]);
// Methods whose reply carries the current provider state snapshot for the origin.
const STATE_REPLIES = new Set([
  "dusk_requestProfiles",
  "dusk_requestShieldedAddress",
  "dusk_profiles",
  "dusk_switchNetwork",
]);

function noteConnectionUse(origin, request) {
  if (OPEN_TO_ALL.has(String(request?.method ?? ""))) return;
  siteWalletId()
    .then((walletId) => noteSiteUse(walletId, origin))
    .catch(() => {});
}

function getOriginFromSender(sender) {
  // sender.url for content scripts contains the full page URL. Some browser
  // contexts omit it but still expose tab.url/pendingUrl.
  const candidates = [];
  if (sender?.url) candidates.push(sender.url);
  if (sender?.tab?.url) candidates.push(sender.tab.url);
  if (sender?.tab?.pendingUrl) candidates.push(sender.tab.pendingUrl);

  for (const candidate of candidates) {
    try {
      const origin = new URL(candidate).origin;
      if (
        origin.startsWith("http://") ||
        origin.startsWith("https://")
      ) {
        return origin;
      }
    } catch {
      // ignore
    }
  }
  return "";
}

async function resetNetwork() {
  invalidateEngineConfig();
  await ensureEngineConfigured().catch(() => {});
}

const extensionHost = {
  directory: {
    lifecycle: lifecycleLock,
    engineCall,
    ensureEngineConfigured,
    getEngineStatus: getEngineStatusStrict,
    lock: (reason = "remove") => lockWallet(reason),
    beforeSwitch: () => {
      cancelPendingApprovals(null, "Wallet changed");
      stopWaitingSends("switched", waitingHost).catch(() => {});
    },
    afterSwitch: async ({ oldPerms, oldStatus }) => {
      await updateActivity();
      broadcastWalletChanged(oldPerms, oldStatus).catch(() => {});
      emitUiWalletChanged().catch(() => {});
    },
    walletsChanged: emitUiWalletsChanged,
  },
  lifecycle: {
    lifecycle: lifecycleLock, engineCall, ensureEngineConfigured, getEngineStatusStrict,
    unlockEngine, lockWallet, clearVault, resetNetwork,
    async alreadyOpen(current) {
      await refreshActivity();
      return current.accounts ?? [];
    },
    async opened(result, reason) {
      await refreshActivity();
      broadcastProfilesChangedAll().catch(() => {});
      emitUiLockState(true, reason).catch(() => {});
      return unlockedAccounts(result);
    },
    install: () => ({
      engineCall, ensureEngineConfigured, getEngineStatusStrict, invalidateEngineConfig,
      lockWallet, clearVault,
      walletIdOf: async mnemonic => {
        await ensureEngineConfigured();
        return engineCall("engine_walletId", { mnemonic }, { timeoutMs: 120_000 });
      },
      unlock: (wallets, wallet) => unlockEngine(wallets, wallet.id),
    }),
  },
  network: {
    ownerWrite: () => commit => lifecycleLock(() => {
      cancelPendingApprovals(null, "Network changed");
      return commit();
    }),
    async changed(next) {
      await resetNetwork();
      broadcastChainChangedAll().catch(() => {});
      checkAllEndpoints(next.endpoints).catch(() => {});
    },
  },
  read: {
    settings: getSettings,
    publish: event => emitUiTxStatus(event).catch(() => {}),
    async overview(message) {
      const status = await getEngineStatus();
      const walletId = await siteWalletId(status);
      const activeOrigin = typeof message.origin === "string" && message.origin.length ? message.origin : null;
      const activeConnected = activeOrigin ? Boolean(await getPermissionForOrigin(activeOrigin, walletId)) : null;
      return {
        status, extra: () => ({ activeOrigin, activeConnected }),
        options: {
          engineCall, waitingHost, configure: ensureEngineConfigured,
          notify: runtimeSendMessage, recheck: recheckUnwatchedSends,
          siteWalletId: () => walletId, showLockedWallets: true,
          fallbackSync: { state: "idle", progress: 0, notes: 0, cursorBookmark: "0", cursorBlock: "0", lastError: "", updatedAt: 0 },
          sync: async info => {
            const state = info?.state;
            if (state === "idle" || state === "error" || (state === "done" && Date.now() - Number(info.updatedAt || 0) > 30_000)) {
              await ensureEngineConfigured();
              engineCall("dusk_syncShielded", { force: false }).catch(() => {});
            }
          },
        },
      };
    },
  },
};

// ------------------------------
// Message bus
// ------------------------------
ext?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  // Engine calls are handled by offscreen.js. Do not respond here.
  if (message?.type === "DUSK_ENGINE_CALL") {
    return false;
  }

  if (message?.type === "DUSK_ENGINE_READY") {
    if (!fromEnginePage(sender)) return false;
    handleEngineReady?.(message, sender);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "DUSK_ENGINE_PING") {
    return false;
  }

  // The pages ask, to catch a worker of the version before after an update.
  if (message?.type === "DUSK_UI_WORKER_VERSION") {
    if (!fromWalletPage(sender)) {
      sendResponse({ error: { code: ERROR_CODES.UNAUTHORIZED, message: "Only the wallet can do that" } });
      return false;
    }
    sendResponse({ ok: true, version: WORKER_VERSION });
    return false;
  }

  (async () => {
    try {
      // Fail-closed: everything except explicit content-script messages must
      // come from one of this extension's own pages.
      if (!CONTENT_SCRIPT_MESSAGES.has(message?.type) && !fromWalletPage(sender)) {
        throw rpcError(ERROR_CODES.UNAUTHORIZED, "Only the wallet can do that");
      }
      const common = await handleUiCommand(message, {
        engineCall,
        ensureEngineConfigured,
        getEngineStatus,
      });
      if (common) {
        sendResponse(common);
        return;
      }

      const answer = await handleHostCommand(message, extensionHost);
      if (answer) {
        sendResponse(answer);
        return;
      }

      // UI heartbeat to reset auto-lock timer.
      if (message?.type === "DUSK_UI_ACTIVITY") {
        const rid = String(message.rid ?? "");
        if (rid && !getPending(rid)) {
          sendResponse({ ok: false });
          return;
        }
        await updateActivity();
        sendResponse({ ok: true });
        return;
      }

      // RPC messages from contentScript
      if (message?.type === "DUSK_RPC_REQUEST") {
        const origin = getOriginFromSender(sender) || message.origin || "";

        // Ensure any dApp port(s) opened from this tab are bound to the same
        // origin so provider push events (connect/chainChanged/...) work
        // reliably.
        if (isAllowedDappOrigin(origin)) {
          bindPortsForSenderOrigin(sender, origin);
        }

        const id = message.id;
        // The site's request, by its tab, frame and ID. Asked again after the
        // background stopped (`resume`), it only takes up an approval still
        // waiting (pending.js): anything else may have gone already, and runs
        // again never.
        const approvalKey = requestKey(sender?.tab?.id, sender?.frameId, id);
        const resume = message.resume === true;
        if (resume) await checkResume(approvalKey);
        const activityContext = await prepareDappActivityContext(message.request);
        // Whether the page had a person's press as it asked: the content script's word, never the page's.
        const pressed = typeof message.pressed === "boolean" ? message.pressed : undefined;
        const result = await handleRpc(origin, message.request, { pressed, approvalKey, resume, tabId: sender?.tab?.id }).finally(() => noteConnectionUse(origin, message.request));
        await updateDappActivity(message.request, activityContext);
        // Session- and network-bearing replies bring the site's current provider state snapshot.
        sendResponse(STATE_REPLIES.has(String(message.request?.method ?? "")) ? { id, result, state: await providerStateFor(origin) } : { id, result });
        return;
      }

      // The web wallet's Send, opened from a request link: whether it offers
      // this extension's Send, and its opening.
      if (message?.type === "DUSK_REQUEST_LINK_OFFER") {
        sendResponse({ offer: await offersRequestLink(message, sender) });
        return;
      }
      if (message?.type === "DUSK_REQUEST_LINK_OPEN") {
        sendResponse({ ok: await openRequestLink(message, sender) });
        return;
      }

      // A payment that waited, about to be handed to the node: kept with its
      // transaction's ID first, the engine waiting for the word (waitingSends.js).
      if (message?.type === "DUSK_ENGINE_HANDING_OVER") {
        if (!fromEnginePage(sender)) {
          sendResponse({ ok: false });
          return;
        }
        sendResponse({ ok: await noteHandingOver(String(message.sendId ?? ""), { hash: String(message.hash ?? ""), nonce: String(message.nonce ?? "") }, waitingHost).catch(() => false) });
        return;
      }

      // A site's send, about to be handed to the node: kept in Activity with
      // its transaction's ID and signed bytes first, by the ID its call gave,
      // the engine waiting for the word (rpc.js).
      if (message?.type === "DUSK_ENGINE_PRE_PROPAGATE") {
        if (!fromEnginePage(sender)) {
          sendResponse({ ok: false });
          return;
        }
        sendResponse({ ok: await keepBeforePropagate(message).catch(() => false) });
        return;
      }

      // The engine's .dusk name checks, kept here: Chrome's offscreen
      // document has no storage.
      if (message?.type === "DUSK_NAME_CHECKED") {
        sendResponse({ ok: await keepEngineNameCheck(message, sender) });
        return;
      }

      // Offscreen notifies us when a tx lifecycle event is observed (best-effort).
      if (["DUSK_TX_EXECUTED", "DUSK_TX_REMOVED", "DUSK_TX_UNKNOWN"].includes(message?.type)) {
        if (!fromEnginePage(sender)) {
          throw rpcError(ERROR_CODES.UNAUTHORIZED, "Only the wallet can do that");
        }
        const executed = message.type === "DUSK_TX_EXECUTED";
        const epoch = eventEpoch(message);
        if (executed) sendResponse({ ok: true });
        const event = await recordTxEvent(message, { epoch });
        if (executed) {
          const { hash, origin, ok, error, nodeUrl } = event;
          notifyTxExecuted({ hash, origin, ok, error, nodeUrl }).catch(() => {});
        }
        emitUiTxStatus(event).catch(() => {});
        if (!executed) sendResponse({ ok: true });
        return;
      }

      // UI asks for pending request details
      if (message?.type === "DUSK_GET_PENDING") {
        const entry = getPending(message.rid);
        if (!entry) {
          // Kept through a stop of the background, until its site asks again.
          const kept = await keptApproval(message.rid);
          if (kept) askKeptAgain(message.rid);
          sendResponse(kept ? { waking: true } : null);
          return;
        }

        const vault = await loadVault();
        const settings = await getSettings();
        const status = await getEngineStatus();
        // The request's wallet, or none: its window never shows another.
        if (status.isUnlocked && !bindPendingWallet(message.rid, String(status.accounts?.[0] ?? ""))) {
          sendResponse(null);
          return;
        }
        const perm = await getPermissionForOrigin(entry.origin, await siteWalletId(status));

        let accountNames = {};
        try {
          const walletId = status?.isUnlocked ? String(status?.accounts?.[0] ?? "").trim() : "";
          accountNames = walletId ? await getAccountNames(walletId) : {};
        } catch {
          accountNames = {};
        }

        // The profiles' .dusk names checked lately, so the approval shows
        // them from its first paint. It never waits for a lookup.
        const accounts = status?.isUnlocked && Array.isArray(status.accounts) ? status.accounts : [];
        const names = await siteNames(String(settings?.nodeUrl ?? ""), accounts);

        // The saved contacts, so a request to send names a recipient the
        // user saved from its first paint, as it names the profiles, and says
        // of one that isn't saved that it isn't. They open only while the
        // wallet is unlocked: null where they weren't read, so no recipient
        // is called no contact for it.
        let contacts = null;
        if (entry.kind === "send_tx" && status.isUnlocked) {
          try {
            contacts = (await contactsStore(engineContactsVault(engineCall)).list()).map(({ name, address }) => ({ name, address }));
          } catch {
            contacts = null;
          }
        }

        const record = await approvalRecord(entry, settings, status, perm, {
          readBalance: (shielded, profileIndex) => shielded
            ? engineCall("dusk_getShieldedBalance")
            : engineCall("dusk_getPublicBalance", { profileIndex }),
        });
        sendResponse({
          ...record, rid: message.rid, hasVault: Boolean(vault),
          accountNames,
          duskNames: Object.fromEntries(accounts.filter((a) => names.has(a)).map((a) => [a, names.get(a)])),
          contacts,
          // With more than one wallet, the name of the one the request is
          // bound to (bindPendingWallet, above), shown beside its profiles.
          walletName: await openWalletName(status),
        });
        return;
      }

      // The .dusk name of the recipient of a site's request to send, which
      // its approval asks for once it shows.
      if (message?.type === "DUSK_UI_RECIPIENT_NAME") {
        sendResponse({ ok: true, result: await approvalRecipientName(getPending(message.rid), message.recipient) });
        return;
      }

      if (SITE_COMMANDS.has(message?.type)) {
        const lifecycle = lifecycleLock;
        sendResponse(await handleSiteCommand(message, {
          lifecycle, ownerWrite: lifecycle, getEngineStatus, getEngineStatusStrict, siteWalletId,
          approve(origin, grant, walletId) {
            cancelPendingApprovals(origin, "Connected profile changed");
            return approveOrigin(origin, grant, walletId);
          },
          disconnect: message?.type === "DUSK_UI_DISCONNECT_ORIGIN" ? (origin, open) => {
            const owner = String(message.siteWallet ?? "") || open;
            cancelPendingApprovals(origin, "Site disconnected", { wallets: [owner], open });
            return revokeOrigin(origin, owner);
          } : undefined,
          beforeClear: scope => cancelPendingApprovals(null, "Sites disconnected", scope),
        }));
        return;
      }

      // The popup's Connect, for the site in front: through the site's own
      // approval, which shows which profile it gets and what it can do, as a
      // site's request does, and goes in the site's record.
      if (message?.type === "DUSK_UI_CONNECT_ORIGIN") {
        const origin = String(message.origin ?? "").trim();
        if (!origin) {
          throw rpcError(ERROR_CODES.INVALID_PARAMS, "origin is required");
        }
        const status = await getEngineStatusStrict();
        if (!status.isUnlocked) {
          throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
        }
        // For the wallet the page showed, or for none.
        assertScreenWallet(message, status);
        await handleRpc(origin, { method: "dusk_requestProfiles", params: [] });
        sendResponse({ ok: true });
        return;
      }

      // UI sets auto-lock timeout
      if (message?.type === "DUSK_UI_SET_AUTO_LOCK") {
        const timeout = normalizeAutoLock(message.autoLockTimeoutMinutes ?? 0);
        await setSettings({ autoLockTimeoutMinutes: timeout });
        if (timeout > 0) {
          await ensureActivityTimestampIfUnlocked();
        } else {
          await clearActivity();
        }
        await setupAutoLockAlarm();
        sendResponse({ ok: true, autoLockTimeoutMinutes: timeout });
        return;
      }

      // An approval that said why its send didn't go, closed: its tab goes.
      if (message?.type === "DUSK_APPROVAL_CLOSE") {
        sendResponse({ ok: closeSaidApproval(message.rid) });
        return;
      }

      // An approval drawn: its words, and in a tab, the entry the phone's Back takes away.
      if (message?.type === "DUSK_APPROVAL_SHOWN") {
        sendResponse({ ok: await approvalShown(message, sender) });
        return;
      }

      // UI approves or rejects a pending request
      if (message?.type === "DUSK_PENDING_DECISION") {
        // Approved with the wallet locked meanwhile (its engine's tab closed,
        // in Firefox): nothing's answered, and the approval asks for the unlock.
        if (message.decision === "approve" && getPending(message.rid) && !(await getEngineStatus().catch(() => null))?.isUnlocked) {
          sendResponse({ ok: false, error: { code: "locked", message: "Unlock to answer." } });
          return;
        }
        // Answered while the background was stopped, before its site asked
        // again: a refusal is final now; an approval waits a moment for it.
        const kept = getPending(message.rid) ? null : await decideKept(message.rid, message.decision);
        sendResponse(kept ?? (await resolvePendingDecision(message)));
        return;
      }

      // Arrival notices on a phone: where they stand, the question Firefox asks
      // Android when the person taps Tell me when it arrives, and Sent having said they're off.
      if (message?.type === "DUSK_UI_NOTICES") {
        sendResponse({ ok: true, state: await noticesState() });
        return;
      }
      if (message?.type === "DUSK_UI_NOTICES_ASK") {
        sendResponse({ ok: true, state: await askPhoneNotices({ again: message.again === true }) });
        return;
      }
      if (message?.type === "DUSK_UI_NOTICES_SAID") {
        await saidNoticesOff();
        sendResponse({ ok: true });
        return;
      }

      // Where the wallet's last payment within the hour stands, for the tab the
      // wallet runs in in Firefox (engine/keepOpenPage.js): when it was made,
      // and "waiting" for the network, "not_sent", or its record's status.
      if (message?.type === "DUSK_UI_LAST_SEND") {
        sendResponse({ ok: true, result: await lastSend().catch(() => null) });
        return;
      }

      const payment = await handleSendCommand(message, {
        engineCall, ensureEngineConfigured, getEngineStatus, getEngineStatusStrict, waitingHost,
        lifecycle: lifecycleLock,
        ownerWrite: fn => fn(),
        assertOwner: () => {},
        unknown: info => keepLastSend(info).catch(() => {}),
        submitted: async (hash, { record, found }) => {
          const { walletId, nodeUrl } = record;
          await keepLastSend({ walletId, nodeUrl, hash, state: "submitted" }).catch(() => {});
          if (found) lookUpFound(hash);
          await notifyTxSubmitted({ hash, origin: "Wallet", nodeUrl }).catch(() => {});
        },
      });
      sendResponse(payment ?? { ok: false, error: "Unknown message" });
    } catch (err) {
      const code = err?.code ?? ERROR_CODES.INTERNAL;
      const messageText = err?.message ?? String(err);
      sendResponse({ error: { code, message: messageText, data: err?.data } });
    }
  })();

  // Keep the message channel open for async sendResponse.
  return true;
});

// Back after a stop: each site whose approval still waits asks again.
askKeptAgain().catch(() => {});
