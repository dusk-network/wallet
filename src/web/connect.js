// Entry point of standalone web's isolated `/connect.html` window: a dApp opens it
// with `window.open` and talks `dusk.connect.popup` v1 to it (web/connectResponder.js).
// Approvals render with the extension's hardened approval window
// (ui/notification/app.js), answered here instead of by a background.

import { version as WALLET_VERSION } from "../../package.json";
import { WALLET_MESSAGE_EVENT } from "../shared/constants.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { chainIdFromNodeUrl } from "../shared/chain.js";
import { createDappRpc } from "../shared/dappRpc.js";
import { getAccountNames } from "../shared/accountNames.js";
import { networkNameFromNodeUrl } from "../shared/network.js";
import { answerApproval, approvalQueue, approvalRecord, recordAnswer } from "../wallet/approvals.js";
import { getPermissionForOrigin, permissionProfileState } from "../shared/permissions.js";
import { getSettings } from "../shared/settings.js";
import { STORAGE_KEYS } from "../shared/storage.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../shared/storageLock.js";
import { getPublicBalance, getShieldedBalance, setPrePropagateFence } from "../shared/walletEngine.js";
import { syncTestnetStrip } from "../ui/components/TestnetStrip.js";
import { h, setChildren } from "../ui/lib/dom.js";
import { mountNotificationApp } from "../ui/notification/app.js";
import { requestHead, siteChip } from "../ui/notification/parts.js";
import { localSend, teardownWebPageSync, webConnectBackend as backend } from "../wallet/localBus.js";
import { createWebConnectHost } from "./connectHost.js";
import { randomHex16 } from "@dusk-network/provider-wire";
import { CONNECT_TEXT, DISCONNECTED, startConnectResponder } from "./connectResponder.js";
import { WEB_TABS_CHANNEL, currentWebVaultRevision, hasRawVault, readWebResetEpoch, requireWebMultiTabCapabilities } from "./session.js";
import { inspectLegacyWalletState } from "./legacy/state.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

const WORKING_TEXT = "Working…";
const SENDING_TEXT = "Sending transaction…";
const SENDING_SUB = "Keep this window open until it finishes.";

function walletAppUrl() {
  try {
    return new URL("./", window.location.href).href;
  } catch {
    return "./";
  }
}

async function syncHeaderNetwork() {
  try {
    const settings = await getSettings();
    const nodeUrl = String(settings?.nodeUrl ?? "");
    const name = networkNameFromNodeUrl(nodeUrl);
    const panel = document.querySelector(".panel");
    if (panel) syncTestnetStrip(panel, name, { nodeUrl, chainId: settings?.chainId ?? null });
    const chip = document.getElementById("approval-network");
    if (chip) {
      chip.textContent = name || "";
      chip.hidden = !name;
    }
  } catch {
    // ignore header refresh errors
  }
}

// What, changed by another tab, ends an approval open here: the vault, the network,
// the site's connection, the wallets, send-password threshold, and this window's hold on the tab lease.
const WATCHED_KEYS = /*#__PURE__*/ new Set([
  STORAGE_KEYS.VAULT_V2,
  STORAGE_KEYS.VAULT,
  STORAGE_KEYS.RESET_PENDING,
  STORAGE_KEYS.SETTINGS,
  STORAGE_KEYS.PERMISSIONS,
  STORAGE_KEYS.PERMISSIONS_V2,
  STORAGE_KEYS.SEND_PASSWORD,
  STORAGE_KEYS.WALLETS,
  STORAGE_KEYS.WEB_SESSION,
  ...(STORAGE_KEYS.WEB_LEGACY_MIGRATION ? [STORAGE_KEYS.WEB_LEGACY_MIGRATION] : []),
]);

function readJson(key) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return { unavailable: true };
  }
}

function readRaw(key) {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return "unavailable";
  }
}

function fingerprint(origin, walletId, { unlocked = true } = {}) {
  const settings = readJson(STORAGE_KEYS.SETTINGS) ?? {};
  const perms = readJson(STORAGE_KEYS.PERMISSIONS_V2) ?? {};
  const legacyPerms = readJson(STORAGE_KEYS.PERMISSIONS) ?? {};
  const session = unlocked ? readJson(STORAGE_KEYS.WEB_SESSION) ?? {} : null;
  return JSON.stringify([
    unlocked ? currentWebVaultRevision() : `${readWebResetEpoch()}:${hasRawVault() ? 1 : 0}`,
    settings?.nodeUrl ?? null,
    settings?.chainId ?? null,
    walletId ? perms?.[walletId]?.[origin] ?? null : null,
    legacyPerms?.[origin] ?? null,
    readRaw(STORAGE_KEYS.SEND_PASSWORD),
    readRaw(STORAGE_KEYS.WALLETS),
    unlocked ? session?.ownerTabId ?? null : null,
    unlocked ? session?.sessionId ?? null : null,
  ]);
}

// ---- The window's own screens -------------------------------------------------

const appEl = () => document.getElementById("app");
const actionsEl = () => document.getElementById("approval-actions");
let screenSeq = 0;

function showScreen(body, actions = []) {
  screenSeq += 1;
  const host = appEl();
  setChildren(host, body.filter(Boolean));
  const bar = actionsEl();
  if (bar) {
    setChildren(bar, actions);
    bar.hidden = actions.length === 0;
  }
  const active = document.activeElement;
  if (host && (!active || active === document.body || !host.contains(active))) {
    const focusTarget = host.querySelector("h1, h2, .ap-title, [role='alert']");
    if (focusTarget) {
      if (!focusTarget.hasAttribute("tabindex")) focusTarget.setAttribute("tabindex", "-1");
      focusTarget.focus?.({ preventScroll: true });
    }
  }
}

const statusScreen = (text, { busy = false, sub = "" } = {}) =>
  showScreen([
    h("div", { class: "ap-head connect-status" }, [
      busy ? h("span", { class: "connect-spinner", "aria-hidden": "true" }) : null,
      h("p", { class: busy ? "connect-status__title" : "ap-sub", role: "status", text }),
      sub ? h("p", { class: "ap-sub", text: sub }) : null,
    ].filter(Boolean)),
  ]);

const unclearScreen = (text) =>
  showScreen(
    [h("div", { class: "err", role: "alert", text })],
    [h("button", { class: "btn-primary", type: "button", text: "Close", onclick: () => window.close() })]
  );

let neutralClose = null;
let upgradeHead = null;
function neutralScreen({ origin, title, sub }) {
  const upgrade = IS_WEB_BUILD && inspectLegacyWalletState().hasLegacyVault;
  if (upgrade) {
    title = "Upgrade your wallet first";
    sub = "Open Dusk Wallet to unlock and upgrade it, then try again on this site.";
  }
  return new Promise((resolve) => {
    neutralClose = () => {
      neutralClose = null;
      upgradeHead = null;
      resolve();
    };
    const head = requestHead({ title, sub });
    if (upgrade) upgradeHead = head;
    showScreen(
      [siteChip(origin), head],
      [
        h("button", { class: "btn-outline", type: "button", text: "Close", onclick: () => neutralClose?.() }),
        h("a", {
          class: "btn-primary",
          href: walletAppUrl(),
          target: "_blank",
          rel: "noopener noreferrer",
          text: "Open Dusk Wallet",
          onclick: () => neutralClose?.(),
        }),
      ]
    );
  });
}

// ---- Approvals ----------------------------------------------------------------

function subscribe(listener) {
  const onEvent = (event) => listener(event?.detail);
  window.addEventListener(WALLET_MESSAGE_EVENT, onEvent);
  return () => window.removeEventListener(WALLET_MESSAGE_EVENT, onEvent);
}

// What the approval window may ask of the wallet here: its request, its answer,
// unlocking, and the reads its screens make. Nothing else of the wallet's.
const PASSED_THROUGH = /*#__PURE__*/ new Set([
  "DUSK_UI_UNLOCK",
  "DUSK_UI_ACTIVITY",
  "DUSK_UI_GET_CACHED_GAS_PRICE",
  "DUSK_UI_DRC20_GET_METADATA",
  "DUSK_UI_DRC20_DECODE_INPUT",
  "DUSK_UI_DRC721_GET_METADATA",
  "DUSK_UI_DRC721_OWNER_OF",
  "DUSK_UI_DRC721_TOKEN_URI",
  "DUSK_UI_DRC721_DECODE_INPUT",
]);

function createApprovals() {
  const queue = approvalQueue();
  let context = null;
  let aborted = false;
  let seq = 0;

  function cancel(code, message) {
    const entry = queue.current();
    if (!queue.take(entry)) return;
    entry.reject(rpcError(code, message));
  }

  function terminate() {
    aborted = true;
    cancel(DISCONNECTED, "The requesting app's session ended");
  }

  const note = (entry, answer) => recordAnswer(entry, answer, String(entry.shown?.walletId ?? ""), entry.context?.requestId);

  async function pendingRecord(entry) {
    if (aborted || queue.current() !== entry) return null;
    const status = backend.status();
    const openId = status.isUnlocked ? String(status.accounts?.[0] ?? "") : "";
    // The request's wallet, or none: its window never shows another (background's bindPendingWallet).
    if (openId) {
      if (!entry.shown.walletId) entry.shown.walletId = openId;
      else if (entry.shown.walletId !== openId) {
        queue.take(entry);
        entry.reject(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet changed while awaiting approval"));
        return null;
      }
    }
    const settings = await getSettings();
    const siteWallet = await backend.siteWalletId(status);
    if (aborted || queue.current() !== entry) return null;
    const perm = siteWallet ? await getPermissionForOrigin(entry.origin, siteWallet) : null;
    if (aborted || queue.current() !== entry) return null;
    // Capture the change-detection snapshot ONCE while locked and ONCE after unlock so
    // an external revocation or network switch between renders is never silently absorbed.
    if (!openId) {
      if (!entry.preUnlockSnapshot) {
        entry.preUnlockWalletId = siteWallet;
        entry.preUnlockSnapshot = fingerprint(entry.origin, siteWallet, { unlocked: false });
      }
    } else if (!entry.snapshot) {
      if (entry.preUnlockSnapshot && fingerprint(entry.origin, entry.preUnlockWalletId, { unlocked: false }) !== entry.preUnlockSnapshot) {
        queue.take(entry);
        entry.reject(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet changed while awaiting approval"));
        return null;
      }
      entry.snapshot = fingerprint(entry.origin, openId, { unlocked: true });
    }
    const record = await approvalRecord(entry, settings, status, perm, {
      optional: true, current: () => !aborted && queue.current() === entry,
      async readBalance(shielded, profileIndex) {
        await backend.ensureEngineConfigured();
        return shielded ? getShieldedBalance() : getPublicBalance({ profileIndex });
      },
    });
    if (!record || aborted || queue.current() !== entry) return null;
    return {
      ...record, hasVault: backend.hasRawVault(),
      accountNames: openId ? await getAccountNames(openId).catch(() => ({})) : {},
      duskNames: {},
      contacts: null,
      walletName: "",
    };
  }

  async function decide(entry, message) {
    if (aborted || queue.current() !== entry || message?.rid !== entry.rid) return { ok: false, error: "Unknown request" };
    if (message.decision !== "approve") {
      queue.take(entry);
      note(entry, "rejected");
      return answerApproval(entry, message);
    }
    const status = backend.status();
    if (!status.isUnlocked) return { ok: false, error: { code: "locked", message: "Unlock to answer." } };
    if (
      entry.shown.walletId !== String(status.accounts?.[0] ?? "") ||
      (entry.snapshot && fingerprint(entry.origin, entry.shown.walletId, { unlocked: true }) !== entry.snapshot)
    ) {
      cancel(ERROR_CODES.UNAUTHORIZED, "Wallet changed while awaiting approval");
      return { ok: false, error: { code: "ended", message: "Your wallet changed in another tab, so this request ended." } };
    }
    return queue.approve(entry, message, approved);
  }

  function approved(entry, message) {
    entry.approved = true;
    entry.approvedScreenSeq = screenSeq;
    if (entry.context) entry.context.approvedRevision = backend.vaultRevision();
    note(entry, "approved");
    return answerApproval(entry, message);
  }

  async function answer(entry, message) {
    const type = message?.type;
    if (type === "DUSK_GET_PENDING") return !aborted && queue.current() === entry && message.rid === entry.rid ? pendingRecord(entry) : null;
    if (type === "DUSK_PENDING_DECISION") return decide(entry, message);
    if (type === "DUSK_APPROVAL_SHOWN") {
      if (queue.current() === entry && typeof message.asked === "string") entry.asked = message.asked.slice(0, 200);
      return { ok: true };
    }
    if (type === "DUSK_APPROVAL_CLOSE") return { ok: true };
    if (type === "DUSK_UI_RECIPIENT_NAME") return { ok: true, result: null };
    if (PASSED_THROUGH.has(type)) return localSend(message);
    return { ok: false, error: { message: "Not available in this window" } };
  }

  function request(kind, origin, params, shown = { walletId: "" }, { beforeApprove } = {}) {
    if (aborted) return Promise.reject(rpcError(DISCONNECTED, "The requesting app's session ended"));
    cancel(ERROR_CODES.USER_REJECTED, "Superseded by another request");
    const rid = `connect-${++seq}-${randomHex16().slice(0, 8)}`;
    const entryShown = shown && typeof shown === "object" ? shown : { walletId: "" };
    return queue.wait(rid, {
      kind, origin, params, shown: entryShown, beforeApprove, context,
      snapshot: null, preUnlockSnapshot: null, preUnlockWalletId: "",
      approved: false, approvedScreenSeq: -1, asked: "",
    }, entry => {
      mountNotificationApp({
        send: (message) => answer(entry, message),
        subscribe,
        rid,
        // Never overwrite a status/outcome screen already painted by the responder (e.g. on Reject or fast finish).
        closeWindow: () => {
          if (entry.approved && !aborted && screenSeq === entry.approvedScreenSeq) {
            if (entry.kind === "send_tx") statusScreen(SENDING_TEXT, { busy: true, sub: SENDING_SUB });
            else statusScreen(WORKING_TEXT, { busy: true });
          }
        },
        isPopupConnect: true,
      });
    });
  }

  // Another tab changed what this approval stands on: it ends (4100), never approves stale.
  function checkExternal() {
    const entry = queue.current();
    if (!entry) return;
    const drifted = entry.snapshot
      ? fingerprint(entry.origin, entry.shown.walletId, { unlocked: true }) !== entry.snapshot
      : entry.preUnlockSnapshot
      ? fingerprint(entry.origin, entry.preUnlockWalletId, { unlocked: false }) !== entry.preUnlockSnapshot
      : false;
    if (drifted) {
      cancel(ERROR_CODES.UNAUTHORIZED, "Wallet changed while awaiting approval");
      statusScreen(CONNECT_TEXT.ended);
    }
  }

  return {
    request,
    cancel,
    terminate,
    checkExternal,
    begin: (ctx) => {
      context = ctx;
    },
  };
}

function watchOtherTabs(onChange) {
  try {
    if (typeof globalThis.BroadcastChannel === "function") {
      const channel = new globalThis.BroadcastChannel(WEB_TABS_CHANNEL);
      channel.addEventListener("message", onChange);
    }
  } catch {
    // storage events still reach here
  }
  window.addEventListener("storage", (event) => {
    if (event.key === null || WATCHED_KEYS.has(event.key)) onChange();
  });
}

// ---- Wiring -------------------------------------------------------------------

function originLock(origin, fn) {
  return navigator.locks.request(`dusk-connect:approval:${origin}`, { ifAvailable: true }, async (lock) =>
    lock ? { acquired: true, value: await fn() } : { acquired: false }
  );
}

async function walletState(origin) {
  const status = backend.status();
  const walletId = await backend.siteWalletId(status);
  const perm = walletId ? await getPermissionForOrigin(origin, walletId) : null;
  const { isValid, profile } = permissionProfileState(perm, status, Boolean(perm?.grants?.shieldedReceiveAddress));
  if (!isValid) return { authorized: false, profiles: [] };
  // Connected site while this window is locked (e.g., receipt replay): omit state rather than falsely saying authorized: false.
  if (!profile) return undefined;
  const nodeUrl = String((await getSettings())?.nodeUrl ?? "");
  return {
    authorized: true,
    walletVersion: String(WALLET_VERSION ?? ""),
    chainId: chainIdFromNodeUrl(nodeUrl) || null,
    nodeUrl,
    networkName: networkNameFromNodeUrl(nodeUrl),
    profiles: [profile],
  };
}

async function connectionOf(origin) {
  const status = backend.status();
  const walletId = await backend.siteWalletId(status);
  const perm = walletId ? await getPermissionForOrigin(origin, walletId) : null;
  const { isValid } = permissionProfileState(perm, status);
  if (!isValid) return { connected: false, account: "" };
  const prefix = `account:${perm.accountIndex}:`;
  return { connected: true, account: String(perm.profileId).slice(prefix.length) };
}

export function startConnectWindow() {
  const approvals = createApprovals();
  const rpc = createDappRpc(
    createWebConnectHost({
      backend,
      requestUserApproval: approvals.request,
      cancelApprovals: (reason) => approvals.cancel(ERROR_CODES.USER_REJECTED, reason || "Request cancelled"),
      walletVersion: String(WALLET_VERSION ?? ""),
    })
  );
  const ui = {
    blocked: statusScreen,
    status: statusScreen,
    unclear: unclearScreen,
    neutral: neutralScreen,
    cancelNeutral: () => neutralClose?.(),
  };
  const responder = startConnectResponder({
    win: window,
    ui,
    rpc,
    gate: {
      checkCapabilities: requireWebMultiTabCapabilities,
      hasVault: () => backend.hasRawVault(),
      connection: connectionOf,
      chainId: async () => chainIdFromNodeUrl(String((await getSettings())?.nodeUrl ?? "")),
      walletId: () => backend.siteWalletId(),
      vaultRevision: () => backend.vaultRevision(),
      state: walletState,
      changed: () => {
        backend.notifyOtherTabs();
        void syncHeaderNetwork();
      },
    },
    approvals,
    lifecycleLock: (fn) => withStorageLock(WALLET_LIFECYCLE_LOCK, fn),
    originLock,
    wipe: async () => {
      const res = await localSend({ type: "DUSK_UI_LOCK" }).catch(() => null);
      if (!res?.ok) teardownWebPageSync();
    },
    wipeSync: teardownWebPageSync,
  });
  if (responder.boot) {
    // Synchronously block unsent /propagate if CLOSE or opener loss terminates this window
    // while the engine is proving/building a tx, while keeping session ownership intact until
    // WALLET_LIFECYCLE_LOCK drains so already-broadcast outcome tracking still persists.
    setPrePropagateFence(() => backend.isCurrentOwner() && !responder.terminated);
    watchOtherTabs(() => {
      approvals.checkExternal();
      if (upgradeHead && hasRawVault() && readJson(STORAGE_KEYS.WEB_LEGACY_MIGRATION)?.stage !== "vault_migrated") {
        // Only the copy changes. Closing still rejects the original request.
        upgradeHead.replaceWith(requestHead({
          title: "Your wallet is ready", sub: "Close this window and try again on this site.",
        }));
        upgradeHead = null;
      }
    });
  }
  return responder;
}

startConnectWindow();
