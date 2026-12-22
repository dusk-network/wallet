// Standalone web multi-tab ownership lease, durable reset epoch, and cross-tab coordination.
//
// Invariants:
// - `tabId` is ephemeral in-memory only (Duplicate Tab clones sessionStorage, never memory).
// - Authoritative state lives in `localStorage` under `STORAGE_KEYS.WEB_SESSION`,
//   mutated only under `WALLET_LIFECYCLE_LOCK` (Web Locks API).
// - BroadcastChannel carries payload-free pokes; every decision re-reads storage.
// - `isCurrentOwner()` is pure (side-effect-free) and lock-free so fence checks
//   never suppress `reconcile()` / `onRevoked()`.

import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { STORAGE_KEYS } from "../shared/storage.js";
import { inspectLegacyWalletState } from "./legacy/state.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

export const WEB_TABS_CHANNEL = "dusk-wallet:web-tabs";
export const WEB_LIFECYCLE_LOCK_TIMEOUT_MS = 15_000;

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
  } catch {}
  return `tab-${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

// Fast synchronous 64-bit dual-FNV1a fingerprint (never stores secret material).
function hashString(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x84222325;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c ^ (i & 0xff)), 0x01000193) >>> 0;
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

function lsGet(key) {
  const ls = getLocalStorage();
  if (!ls) return undefined;
  try {
    return ls.getItem(key);
  } catch {
    return undefined;
  }
}

export function computeVaultSignature() {
  return snapshotVaultState().sig;
}

function keysSignature(v2, v1) {
  if (v2 === undefined || v1 === undefined) return "unavailable";
  return `v2(${hashString(v2 ?? "")})|v1(${hashString(v1 ?? "")})`;
}

export function computeVaultKeysSignature() {
  return keysSignature(lsGet(STORAGE_KEYS.VAULT_V2), lsGet(STORAGE_KEYS.VAULT));
}

export function vaultSignatureForV2(record, resetPending = "") {
  if (!record || typeof record !== "object") return "unavailable";
  return `${vaultKeysSignatureForV2(record)}|rp(${hashString(resetPending ?? "")})`;
}

export function vaultKeysSignatureForV2(record) {
  if (typeof record !== "object") return "unavailable";
  return keysSignature(record === null ? null : JSON.stringify(record), null);
}

function snapshotVaultState() {
  const v2 = lsGet(STORAGE_KEYS.VAULT_V2);
  const v1 = lsGet(STORAGE_KEYS.VAULT);
  const rp = lsGet(STORAGE_KEYS.RESET_PENDING);
  const keysSig = keysSignature(v2, v1);
  const unavailable = keysSig === "unavailable" || rp === undefined;
  return {
    sig: unavailable ? "unavailable" : `${keysSig}|rp(${hashString(rp ?? "")})`,
    keysSig,
    hadV1: Boolean(v1),
    hadLegacy: IS_WEB_BUILD && !unavailable && v1 === null && v2 === null && inspectLegacyWalletState().hasLegacyVault,
    rp,
  };
}

function resolveExpectedVaultState(before, migratedV2 = null) {
  const post = snapshotVaultState();
  if (!before || post.sig === "unavailable" || before.sig === "unavailable" || post.keysSig === "unavailable" || before.keysSig === "unavailable") {
    return null;
  }
  if (migratedV2) {
    if ((!before.hadV1 && !before.hadLegacy) || post.hadV1 || before.rp === undefined || post.sig !== vaultSignatureForV2(migratedV2, before.rp ?? "")) {
      return null;
    }
    const keysSig = vaultKeysSignatureForV2(migratedV2);
    return keysSig === "unavailable" ? null : { sig: post.sig, keysSig };
  }
  return post.sig === before.sig ? { sig: post.sig, keysSig: before.keysSig } : null;
}

export function hasRawVault(includeLegacy = false) {
  const v2 = lsGet(STORAGE_KEYS.VAULT_V2);
  if (v2 === undefined) return false;
  // Session ownership and connect approvals always require a native vault.
  return Boolean(v2 || lsGet(STORAGE_KEYS.VAULT) || (IS_WEB_BUILD && includeLegacy && inspectLegacyWalletState().hasLegacyVault));
}
export const hasV1Vault = () => Boolean(lsGet(STORAGE_KEYS.VAULT));

function computeSettingsSignature() {
  const rawSettings = lsGet(STORAGE_KEYS.SETTINGS);
  const sp = lsGet(STORAGE_KEYS.SEND_PASSWORD);
  if (rawSettings === undefined || sp === undefined) return "unavailable";
  let normalized = rawSettings ?? "";
  if (normalized) {
    try {
      const parsed = JSON.parse(normalized);
      if (parsed && typeof parsed === "object" && "nodeChains" in parsed) {
        const { nodeChains: _ignored, ...rest } = parsed;
        normalized = JSON.stringify(rest);
      }
    } catch {}
  }
  return `s(${hashString(normalized)})|sp(${hashString(sp ?? "")})`;
}

function computeWalletsSignature() {
  const w = lsGet(STORAGE_KEYS.WALLETS);
  const an = lsGet(STORAGE_KEYS.ACCOUNT_NAMES);
  if (w === undefined || an === undefined) return "unavailable";
  return `v(${computeVaultSignature()})|w(${hashString(w ?? "")})|an(${hashString(an ?? "")})|e(${readWebResetEpoch()})|h(${hasRawVault() ? 1 : 0})`;
}

export function readWebSessionRecord() {
  const raw = lsGet(STORAGE_KEYS.WEB_SESSION);
  if (!raw) return null;
  try {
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

export function readWebResetEpoch() {
  const rec = readWebSessionRecord();
  if (rec) return rec.resetEpoch;
  const raw = lsGet(STORAGE_KEYS.TXS_EPOCH);
  if (!raw) return 0;
  try {
    const n = Number(JSON.parse(raw));
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

export const currentWebVaultRevision = () => `${readWebResetEpoch()}:${computeVaultSignature()}`;

export function requireWebMultiTabCapabilities() {
  if (typeof globalThis.navigator?.locks?.request !== "function") {
    throw new Error("This browser does not support tab locking required for Dusk Wallet. Use an up-to-date browser.");
  }
  if (!getLocalStorage()) {
    throw new Error("Browser storage is unavailable. Allow site storage and try again.");
  }
}

export function createWebSessionController({ onRevoked, onExternalChange } = {}) {
  const tabId = makeId();
  let localSessionId = null;
  let localResetEpoch = 0;
  let localVaultSig = "";
  let mutatingVault = false;
  let pageLifecycleGen = 0;
  let channel = null;
  let observedSettingsSig = computeSettingsSignature();
  let observedWalletsSig = computeWalletsSignature();

  const syncObservedSigs = () => {
    observedSettingsSig = computeSettingsSignature();
    observedWalletsSig = computeWalletsSignature();
  };

  const pokeOtherTabs = () => {
    try {
      channel?.postMessage({ type: "sync" });
    } catch {}
  };

  function commitSession(record) {
    const ls = getLocalStorage();
    if (!ls) throw new Error("Browser storage is unavailable. Allow site storage and try again.");
    try {
      ls.setItem(STORAGE_KEYS.WEB_SESSION, JSON.stringify(record));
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

  function isCurrentOwner(expectedSessionId = null) {
    if (!localSessionId || (expectedSessionId && expectedSessionId !== localSessionId)) return false;
    const rec = readWebSessionRecord();
    if (!rec || rec.ownerTabId !== tabId || rec.sessionId !== localSessionId || rec.resetEpoch !== localResetEpoch) {
      return false;
    }
    if (!mutatingVault) {
      if (!hasRawVault()) return false;
      const sig = computeVaultSignature();
      if (sig === "unavailable" || sig !== localVaultSig) return false;
    }
    return true;
  }

  function isAuthoritativeOwner(expectedSessionId) {
    if (!expectedSessionId || !hasRawVault()) return false;
    const rec = readWebSessionRecord();
    return Boolean(rec && rec.ownerTabId === tabId && rec.sessionId === expectedSessionId && rec.resetEpoch === localResetEpoch);
  }

  function claim({ reason = "unlock", bumpReset = false, expectedLifecycleGen = null, expectedVaultSig = null } = {}) {
    requireWebMultiTabCapabilities();
    if (expectedLifecycleGen !== null && expectedLifecycleGen !== pageLifecycleGen) throw new Error("Wallet locked");
    if (!hasRawVault()) throw new Error("Wallet vault is missing or was cleared.");
    const vaultSig = computeVaultSignature();
    if (vaultSig === "unavailable") throw new Error("Browser storage is unavailable.");
    if (expectedVaultSig !== null && vaultSig !== expectedVaultSig) {
      throw new Error("Your wallet changed in another tab. Refresh and try again.");
    }
    const prev = readWebSessionRecord();
    const next = {
      v: 1,
      epoch: (prev?.epoch ?? 0) + 1,
      resetEpoch: (prev ? prev.resetEpoch : readWebResetEpoch()) + (bumpReset ? 1 : 0),
      ownerTabId: tabId,
      sessionId: makeId(),
      reason: String(reason || "unlock"),
      vaultSig,
      at: Date.now(),
    };
    commitSession(next);
    localSessionId = next.sessionId;
    localResetEpoch = next.resetEpoch;
    localVaultSig = next.vaultSig;
    syncObservedSigs();
    pokeOtherTabs();
    return { sessionId: next.sessionId, resetEpoch: next.resetEpoch, epoch: next.epoch };
  }

  function refreshOwnerVaultSig({ reason = "vault_changed" } = {}) {
    if (!localSessionId || !hasRawVault()) return false;
    const prev = readWebSessionRecord();
    const vaultSig = computeVaultSignature();
    if (
      !prev ||
      prev.ownerTabId !== tabId ||
      prev.sessionId !== localSessionId ||
      prev.resetEpoch !== localResetEpoch ||
      vaultSig === "unavailable"
    ) {
      return false;
    }
    commitSession({ ...prev, epoch: prev.epoch + 1, reason: String(reason || "vault_changed"), vaultSig, at: Date.now() });
    localVaultSig = vaultSig;
    syncObservedSigs();
    pokeOtherTabs();
    return true;
  }

  async function withVaultMutation(reason, fn) {
    const originSession = isCurrentOwner() ? localSessionId : null;
    if (!originSession) {
      reconcile();
      throw Object.assign(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked"), { vaultLocked: true });
    }
    const originResetEpoch = localResetEpoch;
    let expectedVaultSig = localVaultSig;
    let preCommitV2 = null;
    let preCommitV1 = null;
    let preCommitRp = null;

    const failLocked = ({ forceRevoke = false } = {}) => {
      mutatingVault = false;
      const { revoked } = reconcile();
      if (forceRevoke && !revoked && localSessionId === originSession) {
        localSessionId = null;
        localVaultSig = "";
        syncObservedSigs();
        onRevoked?.("storage_changed");
      }
      throw Object.assign(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked"), { vaultLocked: true });
    };

    const assertCanCommit = () => {
      if (localSessionId !== originSession || localResetEpoch !== originResetEpoch || !hasRawVault()) {
        failLocked();
      }
      const rec = readWebSessionRecord();
      const sig = computeVaultSignature();
      if (
        !rec ||
        rec.ownerTabId !== tabId ||
        rec.sessionId !== originSession ||
        rec.resetEpoch !== originResetEpoch ||
        sig === "unavailable" ||
        sig !== expectedVaultSig
      ) {
        failLocked();
      }
      preCommitV2 = lsGet(STORAGE_KEYS.VAULT_V2);
      preCommitV1 = lsGet(STORAGE_KEYS.VAULT);
      preCommitRp = lsGet(STORAGE_KEYS.RESET_PENDING);
      mutatingVault = true;
    };

    const canRollback = () => {
      if (localSessionId !== originSession || localResetEpoch !== originResetEpoch) return false;
      const rec = readWebSessionRecord();
      return Boolean(
        rec &&
          rec.ownerTabId === tabId &&
          rec.sessionId === originSession &&
          rec.resetEpoch === originResetEpoch &&
          lsGet(STORAGE_KEYS.VAULT) === preCommitV1 &&
          lsGet(STORAGE_KEYS.RESET_PENDING) === preCommitRp
      );
    };

    // Fail-closed: if ownership or untouched keys change during read-back decrypt,
    // reject and revoke rather than adopting an unverified revision into WEB_SESSION.
    const onCommitted = (committedV2 = null) => {
      mutatingVault = false;
      const rec = readWebSessionRecord();
      const storedV2 = lsGet(STORAGE_KEYS.VAULT_V2);
      const storedV1 = lsGet(STORAGE_KEYS.VAULT);
      const storedRp = lsGet(STORAGE_KEYS.RESET_PENDING);
      const expectedMatch =
        committedV2 !== null
          ? storedV2 === JSON.stringify(committedV2) && storedV1 === preCommitV1 && storedRp === preCommitRp
          : hasRawVault() && !hasV1Vault() && storedV2 === preCommitV2 && storedRp === preCommitRp;
      if (
        localSessionId !== originSession ||
        localResetEpoch !== originResetEpoch ||
        !rec ||
        rec.ownerTabId !== tabId ||
        rec.sessionId !== originSession ||
        rec.resetEpoch !== originResetEpoch ||
        !expectedMatch
      ) {
        failLocked({ forceRevoke: true });
      }
      const nextSig = computeVaultSignature();
      if (nextSig === "unavailable") failLocked({ forceRevoke: true });
      expectedVaultSig = nextSig;
      if (!refreshOwnerVaultSig({ reason })) failLocked({ forceRevoke: true });
    };

    const onAbort = () => {
      mutatingVault = false;
      reconcile();
    };

    try {
      return await fn({ beforeCommit: assertCanCommit, onCommitted, onAbort, canRollback });
    } finally {
      mutatingVault = false;
      if (localSessionId) reconcile();
    }
  }

  function beginDestructiveReset({ reason = "reset", expectedLifecycleGen = null } = {}) {
    requireWebMultiTabCapabilities();
    if (expectedLifecycleGen !== null && expectedLifecycleGen !== pageLifecycleGen) throw new Error("Wallet locked");
    const prev = readWebSessionRecord();
    const next = {
      v: 1,
      epoch: (prev?.epoch ?? 0) + 1,
      resetEpoch: (prev ? prev.resetEpoch : readWebResetEpoch()) + 1,
      ownerTabId: null,
      sessionId: null,
      reason: String(reason || "reset"),
      vaultSig: computeVaultSignature(),
      at: Date.now(),
    };
    commitSession(next);
    localSessionId = null;
    localResetEpoch = next.resetEpoch;
    localVaultSig = "";
    syncObservedSigs();
    pokeOtherTabs();
    return next.resetEpoch;
  }

  function release({ reason = "manual_lock" } = {}) {
    const heldSession = localSessionId;
    localSessionId = null;
    localVaultSig = "";
    if (!heldSession) return false;
    const prev = readWebSessionRecord();
    if (!prev || prev.ownerTabId !== tabId || prev.sessionId !== heldSession) return false;
    try {
      commitSession({
        ...prev,
        epoch: prev.epoch + 1,
        ownerTabId: null,
        sessionId: null,
        reason: String(reason || "manual_lock"),
        vaultSig: computeVaultSignature(),
        at: Date.now(),
      });
      syncObservedSigs();
      pokeOtherTabs();
      return true;
    } catch {
      return false;
    }
  }

  function revokeLocally() {
    pageLifecycleGen += 1;
    localSessionId = null;
    localVaultSig = "";
  }

  function classifyRevokeReason(rec) {
    if (rec?.reason === "reset" || rec?.reason === "restore") return rec.reason;
    if (!hasRawVault()) return "storage_changed";
    if (rec?.ownerTabId && rec.ownerTabId !== tabId) return "other_tab";
    if (rec?.reason === "manual_lock" || rec?.reason === "auto_lock") return rec.reason;
    return "storage_changed";
  }

  function reconcile({ key = null } = {}) {
    const hadLocalSession = Boolean(localSessionId);
    if (hadLocalSession && !isCurrentOwner()) {
      const reason = classifyRevokeReason(readWebSessionRecord());
      localSessionId = null;
      localVaultSig = "";
      syncObservedSigs();
      onRevoked?.(reason);
      return { revoked: true, reason };
    }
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
      onExternalChange?.({
        key,
        hasVault: hasRawVault(true),
        resetEpoch: readWebResetEpoch(),
        reason: readWebSessionRecord()?.reason ?? "",
        settingsChanged,
        walletsChanged,
      });
    }
    return { revoked: false, reason: "" };
  }

  function handleStorageEvent(event) {
    try {
      const ls = getLocalStorage();
      if (event?.storageArea && ls && event.storageArea !== ls) return;
      const key = event?.key ?? null;
      if (key !== null && !WATCHED_STORAGE_KEYS.has(key)) return;
      reconcile({ key });
    } catch {}
  }

  const handleChannelMessage = () => reconcile({ key: STORAGE_KEYS.WEB_SESSION });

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
    } catch {}
  }

  function destroy() {
    try {
      channel?.removeEventListener?.("message", handleChannelMessage);
      channel?.close?.();
    } catch {}
    channel = null;
    try {
      globalThis.window?.removeEventListener?.("storage", handleStorageEvent);
    } catch {}
  }

  return {
    tabId,
    lockTimeoutMs: WEB_LIFECYCLE_LOCK_TIMEOUT_MS,
    start,
    destroy,
    lifecycleGen: () => pageLifecycleGen,
    claim,
    release,
    revokeLocally,
    refreshOwnerVaultSig,
    withVaultMutation,
    beginDestructiveReset,
    isCurrentOwner,
    isAuthoritativeOwner,
    currentSessionId: () => (isCurrentOwner() ? localSessionId : null),
    currentVaultRevision: currentWebVaultRevision,
    vaultSignature: computeVaultSignature,
    vaultKeysSignature: computeVaultKeysSignature,
    vaultSignatureForV2,
    vaultKeysSignatureForV2,
    snapshotVault: snapshotVaultState,
    resolveExpectedVaultState,
    resetEpoch: readWebResetEpoch,
    hasRawVault,
    hasV1Vault,
    requireCapabilities: requireWebMultiTabCapabilities,
    reconcile,
    notifyOtherTabs: () => {
      syncObservedSigs();
      pokeOtherTabs();
    },
  };
}
