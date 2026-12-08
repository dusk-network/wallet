// Standalone web multi-tab ownership lease, durable reset epoch, and cross-tab coordination.
//
// Enforces single-active-unlocked-tab ownership on the web target so two tabs
// cannot concurrently sign, race Moonlight nonces, double-spend Phoenix notes,
// or corrupt shared IndexedDB / WAITING_SENDS state.
//
// Design invariants:
// - `tabId` is ephemeral in-memory only (Duplicate Tab clones sessionStorage, never memory).
// - Authoritative state lives in `localStorage` under `STORAGE_KEYS.WEB_SESSION`,
//   mutated only under `WALLET_LIFECYCLE_LOCK` (Web Locks API).
// - BroadcastChannel carries only payload-free pokes; every decision re-reads
//   authoritative storage.
// - Ownership verification (`isCurrentOwner`) is 100% pure (side-effect-free) and
//   lock-free so checking it before a storage event never suppresses `onRevoked`.

import { STORAGE_KEYS } from "../shared/storage.js";

export const WEB_TABS_CHANNEL = "dusk-wallet:web-tabs";
export const WEB_LIFECYCLE_LOCK_TIMEOUT_MS = 15_000;

/** Fixed allowlisted user-facing notices for unlocked -> locked transitions. */
export const WEB_LOCK_NOTICES = /*#__PURE__*/ Object.freeze({
  other_tab: "Locked because you unlocked your wallet in another tab.",
  manual_lock: "Locked in another tab.",
  auto_lock: "Locked after inactivity.",
  reset: "Wallet was reset in another tab.",
  restore: "Locked because your wallet was restored in another tab.",
  storage_changed: "Locked because browser storage changed.",
});

const WATCHED_STORAGE_KEYS = /*#__PURE__*/ new Set([
  STORAGE_KEYS.WEB_SESSION,
  STORAGE_KEYS.VAULT_V2,
  STORAGE_KEYS.VAULT,
  STORAGE_KEYS.RESET_PENDING,
  STORAGE_KEYS.SETTINGS,
  STORAGE_KEYS.WALLETS,
  STORAGE_KEYS.ACCOUNT_NAMES,
  STORAGE_KEYS.SEND_PASSWORD,
  STORAGE_KEYS.TXS_EPOCH,
]);

function makeId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch {
    // fallback
  }
  return `tab-${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

// Fast synchronous 64-bit dual-FNV1a fingerprint of a string (contains no secret material).
function hashString(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x84222325;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${str.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

function getLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Compute a synchronous opaque fingerprint of raw vault & pending-reset storage entries.
 * Covers BOTH v2 and v1 vault keys plus `RESET_PENDING` (avoiding `loadVault()` v1-shadowing).
 * @returns {string}
 */
export function computeVaultSignature() {
  const ls = getLocalStorage();
  if (!ls) return "unavailable";
  try {
    const v2 = ls.getItem(STORAGE_KEYS.VAULT_V2) ?? "";
    const v1 = ls.getItem(STORAGE_KEYS.VAULT) ?? "";
    const rp = ls.getItem(STORAGE_KEYS.RESET_PENDING) ?? "";
    return `v2(${hashString(v2)})|v1(${hashString(v1)})|rp(${hashString(rp)})`;
  } catch {
    return "unavailable";
  }
}

/**
 * Check synchronously whether any raw vault entry currently exists in localStorage.
 * @returns {boolean}
 */
export function hasRawVault() {
  const ls = getLocalStorage();
  if (!ls) return false;
  try {
    return Boolean(ls.getItem(STORAGE_KEYS.VAULT_V2) || ls.getItem(STORAGE_KEYS.VAULT));
  } catch {
    return false;
  }
}

export function hasV1Vault() {
  const ls = getLocalStorage();
  if (!ls) return false;
  try {
    return Boolean(ls.getItem(STORAGE_KEYS.VAULT));
  } catch {
    return false;
  }
}

function computeSettingsSignature() {
  const ls = getLocalStorage();
  if (!ls) return "unavailable";
  try {
    const rawSettings = ls.getItem(STORAGE_KEYS.SETTINGS) ?? "";
    let normalizedSettings = rawSettings;
    if (rawSettings) {
      try {
        const parsed = JSON.parse(rawSettings);
        if (parsed && typeof parsed === "object" && "nodeChains" in parsed) {
          const { nodeChains: _ignored, ...rest } = parsed;
          normalizedSettings = JSON.stringify(rest);
        }
      } catch {
        // Keep raw string if non-JSON.
      }
    }
    const sp = ls.getItem(STORAGE_KEYS.SEND_PASSWORD) ?? "";
    return `s(${hashString(normalizedSettings)})|sp(${hashString(sp)})`;
  } catch {
    return "unavailable";
  }
}

function computeWalletsSignature() {
  const ls = getLocalStorage();
  if (!ls) return "unavailable";
  try {
    const w = ls.getItem(STORAGE_KEYS.WALLETS) ?? "";
    const an = ls.getItem(STORAGE_KEYS.ACCOUNT_NAMES) ?? "";
    return `v(${computeVaultSignature()})|w(${hashString(w)})|an(${hashString(an)})|e(${readWebResetEpoch()})|h(${hasRawVault() ? 1 : 0})`;
  } catch {
    return "unavailable";
  }
}

/**
 * Synchronously read the authoritative web session record from localStorage.
 * @returns {{ v: 1, epoch: number, resetEpoch: number, ownerTabId: string | null, sessionId: string | null, reason: string, vaultSig: string, at: number } | null}
 */
export function readWebSessionRecord() {
  const ls = getLocalStorage();
  if (!ls) return null;
  try {
    const raw = ls.getItem(STORAGE_KEYS.WEB_SESSION);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) return null;
    return {
      v: 1,
      epoch: Number.isInteger(parsed.epoch) && parsed.epoch >= 0 ? parsed.epoch : 0,
      resetEpoch: Number.isInteger(parsed.resetEpoch) && parsed.resetEpoch >= 0 ? parsed.resetEpoch : 0,
      ownerTabId: typeof parsed.ownerTabId === "string" && parsed.ownerTabId ? parsed.ownerTabId : null,
      sessionId: typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : null,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      vaultSig: typeof parsed.vaultSig === "string" ? parsed.vaultSig : "",
      at: Number(parsed.at) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * Synchronously read the current durable reset epoch (used to fence drafts, payment links,
 * and restore intents across reset/restore).
 * @returns {number}
 */
export function readWebResetEpoch() {
  const rec = readWebSessionRecord();
  if (rec) return rec.resetEpoch;
  const ls = getLocalStorage();
  if (!ls) return 0;
  try {
    const raw = ls.getItem(STORAGE_KEYS.TXS_EPOCH);
    const n = raw ? Number(JSON.parse(raw)) : 0;
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Opaque public vault revision combining durable resetEpoch + raw vault signature.
 * Passed by destructive forms (e.g. Restore) so a stale tab cannot wipe a newer vault.
 * @returns {string}
 */
export function currentWebVaultRevision() {
  return `${readWebResetEpoch()}:${computeVaultSignature()}`;
}

/**
 * Require functioning cross-tab exclusion (Web Locks API) and accessible localStorage
 * before web create/restore/unlock. Fails closed rather than falling back to per-tab locks.
 */
export function requireWebMultiTabCapabilities() {
  if (typeof globalThis.navigator?.locks?.request !== "function") {
    throw new Error("This browser does not support tab locking required for Dusk Wallet. Use an up-to-date browser.");
  }
  const ls = getLocalStorage();
  if (!ls) {
    throw new Error("Browser storage is unavailable. Allow site storage and try again.");
  }
}

/**
 * Create a per-tab web session coordinator.
 * @param {{
 *   onRevoked?: (reason: string) => void,
 *   onExternalChange?: (info: { key: string | null, hasVault: boolean, resetEpoch: number, reason: string, settingsChanged: boolean, walletsChanged: boolean }) => void,
 * }} [callbacks]
 */
export function createWebSessionController({ onRevoked, onExternalChange } = {}) {
  // Ephemeral in-memory tab identity — never persisted in sessionStorage.
  const tabId = makeId();

  let localSessionId = null;
  let localResetEpoch = 0;
  let localVaultSig = "";
  let mutatingVault = false;
  let pageLifecycleGen = 0;
  let channel = null;
  let observedSettingsSig = computeSettingsSignature();
  let observedWalletsSig = computeWalletsSignature();

  function syncObservedSigs() {
    observedSettingsSig = computeSettingsSignature();
    observedWalletsSig = computeWalletsSignature();
  }

  function writeAndVerify(record) {
    const ls = getLocalStorage();
    if (!ls) throw new Error("Browser storage is unavailable. Allow site storage and try again.");
    const serialized = JSON.stringify(record);
    try {
      ls.setItem(STORAGE_KEYS.WEB_SESSION, serialized);
    } catch {
      throw new Error("Could not save wallet session to browser storage. Free storage space or check privacy settings.");
    }
    const readBack = readWebSessionRecord();
    if (
      !readBack ||
      readBack.epoch !== record.epoch ||
      readBack.resetEpoch !== record.resetEpoch ||
      readBack.ownerTabId !== record.ownerTabId ||
      readBack.sessionId !== record.sessionId
    ) {
      throw new Error("Could not verify wallet session in browser storage.");
    }
    return readBack;
  }

  function pokeOtherTabs() {
    try {
      channel?.postMessage({ type: "sync" });
    } catch {
      // Storage event remains the authoritative fallback.
    }
  }

  function lifecycleGen() {
    return pageLifecycleGen;
  }

  /**
   * Synchronous, lock-free, **pure** (side-effect-free) ownership check.
   * Safe to call inside existing `WALLET_LIFECYCLE_LOCK` critical sections,
   * preverify/propagate fences, and status reads without ever suppressing `reconcile()`.
   * @param {string | null} [expectedSessionId]
   * @returns {boolean}
   */
  function isCurrentOwner(expectedSessionId = null) {
    if (!localSessionId) return false;
    if (expectedSessionId && expectedSessionId !== localSessionId) return false;
    const rec = readWebSessionRecord();
    if (
      !rec ||
      rec.ownerTabId !== tabId ||
      rec.sessionId !== localSessionId ||
      rec.resetEpoch !== localResetEpoch
    ) {
      return false;
    }
    // While the owner itself is writing VAULT_V2 inside WALLET_LIFECYCLE_LOCK,
    // suspend the vault-signature check until refreshOwnerVaultSig updates it.
    if (!mutatingVault) {
      if (!hasRawVault()) return false;
      const sig = computeVaultSignature();
      if (sig === "unavailable" || sig !== localVaultSig) {
        return false;
      }
    }
    return true;
  }

  /**
   * Check whether `expectedSessionId` is still the authoritative session recorded in
   * `localStorage` (used under WALLET_LIFECYCLE_LOCK when persisting an already-propagated
   * transaction even if `pagehide` revoked in-memory keys after propagation).
   */
  function isAuthoritativeOwner(expectedSessionId) {
    if (!expectedSessionId) return false;
    const rec = readWebSessionRecord();
    if (!rec || rec.ownerTabId !== tabId || rec.sessionId !== expectedSessionId) return false;
    if (rec.resetEpoch !== localResetEpoch) return false;
    if (!hasRawVault()) return false;
    return true;
  }

  function currentSessionId() {
    return isCurrentOwner() ? localSessionId : null;
  }

  /**
   * Claim exclusive ownership for this tab (must run inside `WALLET_LIFECYCLE_LOCK`,
   * AFTER password verification / vault creation succeeds).
   */
  function claim({ reason = "unlock", bumpReset = false, expectedLifecycleGen = null, expectedVaultSig = null } = {}) {
    requireWebMultiTabCapabilities();
    if (expectedLifecycleGen !== null && expectedLifecycleGen !== pageLifecycleGen) {
      throw new Error("Wallet locked");
    }
    if (!hasRawVault()) {
      throw new Error("Wallet vault is missing or was cleared.");
    }
    const prev = readWebSessionRecord();
    const baseResetEpoch = prev ? prev.resetEpoch : readWebResetEpoch();
    const nextResetEpoch = baseResetEpoch + (bumpReset ? 1 : 0);
    const vaultSig = computeVaultSignature();
    if (vaultSig === "unavailable") {
      throw new Error("Browser storage is unavailable.");
    }
    if (expectedVaultSig !== null && vaultSig !== expectedVaultSig) {
      throw new Error("Your wallet changed in another tab. Refresh and try again.");
    }
    const next = {
      v: 1,
      epoch: (prev?.epoch ?? 0) + 1,
      resetEpoch: nextResetEpoch,
      ownerTabId: tabId,
      sessionId: makeId(),
      reason: String(reason || "unlock"),
      vaultSig,
      at: Date.now(),
    };
    writeAndVerify(next);
    localSessionId = next.sessionId;
    localResetEpoch = next.resetEpoch;
    localVaultSig = next.vaultSig;
    syncObservedSigs();
    pokeOtherTabs();
    return { sessionId: next.sessionId, resetEpoch: next.resetEpoch, epoch: next.epoch };
  }

  /**
   * Refresh the authoritative vault signature after an owner-performed vault mutation
   * (add wallet, remove wallet, change password, or v1->v2 vault migration).
   */
  function refreshOwnerVaultSig({ reason = "vault_changed" } = {}) {
    if (!localSessionId) return false;
    const prev = readWebSessionRecord();
    if (!prev || prev.ownerTabId !== tabId || prev.sessionId !== localSessionId) {
      return false;
    }
    const vaultSig = computeVaultSignature();
    if (vaultSig === "unavailable") return false;
    const next = {
      ...prev,
      epoch: prev.epoch + 1,
      reason: String(reason || "vault_changed"),
      vaultSig,
      at: Date.now(),
    };
    writeAndVerify(next);
    localVaultSig = vaultSig;
    syncObservedSigs();
    pokeOtherTabs();
    return true;
  }

  /**
   * Execute an owner vault mutation inside `WALLET_LIFECYCLE_LOCK` without allowing an
   * overlapping read to treat the intermediate vault state as a foreign mutation.
   * @template T
   * @param {string} reason
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withVaultMutation(reason, fn) {
    mutatingVault = true;
    try {
      const result = await fn();
      refreshOwnerVaultSig({ reason });
      return result;
    } finally {
      // Refresh even if the vault partially changed before failing, then re-enable signature checks.
      try {
        if (localSessionId && computeVaultSignature() !== localVaultSig) {
          refreshOwnerVaultSig({ reason });
        }
      } catch {
        // ignore
      }
      mutatingVault = false;
    }
  }

  /**
   * Advance the durable reset epoch and clear ownership BEFORE the first destructive
   * write of a reset or restore, invalidating every other tab immediately.
   */
  function beginDestructiveReset({ reason = "reset", expectedLifecycleGen = null } = {}) {
    requireWebMultiTabCapabilities();
    if (expectedLifecycleGen !== null && expectedLifecycleGen !== pageLifecycleGen) {
      throw new Error("Wallet locked");
    }
    const prev = readWebSessionRecord();
    const baseResetEpoch = prev ? prev.resetEpoch : readWebResetEpoch();
    const next = {
      v: 1,
      epoch: (prev?.epoch ?? 0) + 1,
      resetEpoch: baseResetEpoch + 1,
      ownerTabId: null,
      sessionId: null,
      reason: String(reason || "reset"),
      vaultSig: computeVaultSignature(),
      at: Date.now(),
    };
    writeAndVerify(next);
    localSessionId = null;
    localResetEpoch = next.resetEpoch;
    localVaultSig = "";
    syncObservedSigs();
    pokeOtherTabs();
    return next.resetEpoch;
  }

  /**
   * Release ownership ONLY if this tab is still the exact `(tabId, sessionId)` owner
   * (so a losing tab or delayed timer can never revoke a newer winner).
   */
  function release({ reason = "manual_lock" } = {}) {
    const heldSession = localSessionId;
    localSessionId = null;
    localVaultSig = "";
    if (!heldSession) return false;
    const prev = readWebSessionRecord();
    if (!prev || prev.ownerTabId !== tabId || prev.sessionId !== heldSession) {
      return false;
    }
    try {
      const next = {
        ...prev,
        epoch: prev.epoch + 1,
        ownerTabId: null,
        sessionId: null,
        reason: String(reason || "manual_lock"),
        vaultSig: computeVaultSignature(),
        at: Date.now(),
      };
      writeAndVerify(next);
      syncObservedSigs();
      pokeOtherTabs();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Local-only revocation on pagehide: clears local ownership and bumps `pageLifecycleGen`
   * so an in-flight unlock/create/restore cannot reclaim after hide — ZERO localStorage writes.
   */
  function revokeLocally() {
    pageLifecycleGen += 1;
    localSessionId = null;
    localVaultSig = "";
  }

  function classifyRevokeReason(rec) {
    if (rec?.reason === "reset") return "reset";
    if (rec?.reason === "restore") return "restore";
    if (!hasRawVault()) return "storage_changed";
    if (rec?.ownerTabId && rec.ownerTabId !== tabId) return "other_tab";
    if (rec?.reason === "manual_lock") return "manual_lock";
    if (rec?.reason === "auto_lock") return "auto_lock";
    return "storage_changed";
  }

  /**
   * Re-read authoritative storage and trigger revocation (exactly once per lost session)
   * or external-change callbacks. Because `isCurrentOwner()` is pure, prior fence checks
   * never suppress `onRevoked()`.
   * @param {{ key?: string | null }} [hint]
   */
  function reconcile({ key = null } = {}) {
    const hadLocalSession = Boolean(localSessionId);
    if (hadLocalSession && !isCurrentOwner()) {
      const rec = readWebSessionRecord();
      const reason = classifyRevokeReason(rec);
      localSessionId = null;
      localVaultSig = "";
      syncObservedSigs();
      onRevoked?.(reason);
      return { revoked: true, reason };
    }
    // While this tab remains the valid active owner, no other tab can legitimately mutate
    // settings/wallets/vault without revoking this tab first (handled above). Keep our
    // observed signatures synced without firing spurious external-change redraws for this
    // tab's own background writes (keepWalletShown, rememberNodeChain, profile switches).
    if (hadLocalSession) {
      syncObservedSigs();
      return { revoked: false, reason: "" };
    }
    const nextSettingsSig = computeSettingsSignature();
    const nextWalletsSig = computeWalletsSignature();
    const settingsChanged = nextSettingsSig !== observedSettingsSig;
    const walletsChanged = nextWalletsSig !== observedWalletsSig;
    observedSettingsSig = nextSettingsSig;
    observedWalletsSig = nextWalletsSig;
    if (settingsChanged || walletsChanged) {
      const rec = readWebSessionRecord();
      onExternalChange?.({
        key,
        hasVault: hasRawVault(),
        resetEpoch: readWebResetEpoch(),
        reason: rec?.reason ?? "",
        settingsChanged,
        walletsChanged,
      });
    }
    return { revoked: false, reason: "" };
  }

  function notifyOtherTabs() {
    syncObservedSigs();
    pokeOtherTabs();
  }

  function handleStorageEvent(event) {
    try {
      const ls = getLocalStorage();
      if (event?.storageArea && ls && event.storageArea !== ls) return;
      const key = event?.key ?? null;
      if (key !== null && !WATCHED_STORAGE_KEYS.has(key)) return;
      reconcile({ key });
    } catch {
      // ignore
    }
  }

  function handleChannelMessage() {
    // Treat BroadcastChannel messages strictly as payload-free pokes: re-read authoritative storage.
    reconcile({ key: STORAGE_KEYS.WEB_SESSION });
  }

  function start() {
    syncObservedSigs();
    try {
      if (typeof globalThis.BroadcastChannel === "function") {
        channel = new globalThis.BroadcastChannel(WEB_TABS_CHANNEL);
        channel.addEventListener?.("message", handleChannelMessage);
      }
    } catch {
      channel = null;
    }
    try {
      globalThis.window?.addEventListener?.("storage", handleStorageEvent);
    } catch {
      // ignore
    }
  }

  function destroy() {
    try {
      channel?.removeEventListener?.("message", handleChannelMessage);
      channel?.close?.();
    } catch {
      // ignore
    }
    channel = null;
    try {
      globalThis.window?.removeEventListener?.("storage", handleStorageEvent);
    } catch {
      // ignore
    }
  }

  return {
    tabId,
    lockTimeoutMs: WEB_LIFECYCLE_LOCK_TIMEOUT_MS,
    start,
    destroy,
    lifecycleGen,
    claim,
    release,
    revokeLocally,
    refreshOwnerVaultSig,
    withVaultMutation,
    beginDestructiveReset,
    isCurrentOwner,
    isAuthoritativeOwner,
    currentSessionId,
    currentVaultRevision: currentWebVaultRevision,
    vaultSignature: computeVaultSignature,
    resetEpoch: readWebResetEpoch,
    hasRawVault,
    hasV1Vault,
    requireCapabilities: requireWebMultiTabCapabilities,
    reconcile,
    notifyOtherTabs,
  };
}
