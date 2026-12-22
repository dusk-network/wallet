import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import {
  Bookkeeper,
  Bookmark,
  Contract,
  Network,
  ProfileGenerator,
  AccountSyncer,
  AddressSyncer,
  STAKE,
  dataDrivers,
  useAsProtocolDriver,
} from "@dusk/w3sper";
import { DEFAULT_ENDPOINTS } from "./networkPresets.js";
import { isAccount, isAddress } from "@dusk-network/primitives";
import { readSozuStatus } from "@dusk-network/protocols/sozu";
import { bytesToHex, hexToBytes, messageBytes, sha256Hex, toBytes } from "./bytes.js";
import { classifyDuskIdentifier } from "./duskIdentifiers.js";
import { signProfileTypedDataDigest } from "./blsDigest.js";
import { MAX_ACCOUNT_COUNT, TX_KIND } from "./constants.js";
import { ERROR_CODES } from "./errors.js";
import { createContractReads } from "./contractReads.js";
import { encodeDrc20Call, readDrc20Call } from "./drc20Calls.js";
import { assetUrl } from "../platform/assets.js";
import { runtimeSendMessage } from "../platform/extensionApi.js";
import { parseSozuPoolState } from "./sozuAdapter.js";
import { blockedRecipient } from "./recipientBlocklist.js";
import { askNodeChainId, chainIdForNode, chainRefusal, networkKeyOf, networkOf, noteChainId } from "./nodeNetwork.js";
import { alreadyKnown, isRefusal, nodeRefusalText, propagationError } from "./nodeRefusal.js";
import { feeSummaryStats } from "./txDefaults.js";
import { markSent, SEND_CANCELLED_TEXT, unreachable } from "./sendOutcome.js";

import {
  clearNotes,
  countNotes,
  ensureShieldedMeta,
  getNotesMap,
  getShieldedEpoch,
  getWalletShieldedEpoch,
  getSpentNotesMap,
  getSpendableNotesMap,
  getUnspentNullifiers,
  getSpentNullifiers,
  getShieldedMeta,
  putPendingNullifiers,
  markNullifiersSpent,
  unspendNullifiers,
  metaCursor,
  putNotesMap,
  putShieldedMeta,
  StaleShieldedEpochError,
} from "./shieldedStore.js";
import { contactsNamespace, deriveContactsKey, openContacts, sealContacts } from "./contactsCrypto.js";
import { serializeStakeInfo } from "./transport.js";
import { activityNetworkKey, archiveAt, historyArchiverUrl } from "./activityHistory.js";
import { handedOverState } from "./txLifecycle.js";
import {
  StaleActivityError,
  clearShieldedActivity,
  getActivityEpoch,
  getNoteHeightPool,
  getShieldedHistoryRecord,
  putNoteHeightPool,
  putShieldedHistoryRecord,
  updateShieldedHistoryRecord,
} from "./activityStore.js";
import { createLeafHeightTap, shieldedHistory } from "@dusk-network/protocols/shielded";

const phoenixSpendLocks = new Map();
const transactionLocks = new Map();
// The next nonce of each public account sent from, by network, wallet and
// profile: kept through a switch to another wallet and back, while a send
// may still be pending; gone on lock, and with the wallet it's for.
const moonlightNonces = new Map();
// Public transactions handed over without a clear answer that nothing else
// looks after (a site's, a contract call: anything but a payment from Send,
// which waitingSends.js follows), by their nonce's key: their nonce stays
// taken only while the node may have them (settleUncertainNonce).
const uncertainNonces = new Map();
// Highest Moonlight nonce pinned for this unlocked session (confirmed accepted
// by or observed on the node, or held by a hashless record that cannot be
// queried), by nonce key: never downgraded back to uncertain by a reseed.
const pinnedNonces = new Map();
// Those same transactions as they were signed, by their ID, for the wallet to
// keep with their record (handedOverTx): one the node turns out never to have
// had is sent again as it is from there (rebroadcastTx). Gone with a lock; the
// last few kept.
const handedOverTxs = new Map();
const HANDED_OVER_KEPT = 16;

// Reads shared for a few seconds: the popup asks for the same public balance,
// Sozu status and token balances many times as it opens and draws. Each is
// kept by the unlock, the node and its chain, and what it reads, the account
// among it (one wallet's one profile, never another wallet's). A read under
// way is shared for 15 seconds at most: one that stalled is made again. A
// send, a transaction's result and a lock drop them all; a read that failed
// is made again by the next caller.
const SHARE_MS = 5_000;
const PENDING_MS = 15_000;
const sharedReads = new Map();
const forgetSharedReads = () => sharedReads.clear();

function sharedRead(what, read, { fresh = false, cache } = {}) {
  const key = [unlockGeneration, engineConfig.nodeUrl, nodeChainId() ?? "", what].join("|");
  const kept = sharedReads.get(key);
  const now = Date.now();
  if (!fresh && kept && (kept.at === null ? now - kept.started < PENDING_MS : now - kept.at < SHARE_MS)) return kept.promise;
  const entry = { at: null, started: now, promise: null };
  entry.promise = Promise.resolve()
    .then(read)
    .then(
      (value) => {
        if (cache && !cache(value)) {
          if (sharedReads.get(key) === entry) sharedReads.delete(key);
        } else {
          entry.at = Date.now();
        }
        return value;
      },
      (error) => {
        if (sharedReads.get(key) === entry) sharedReads.delete(key);
        throw error;
      }
    );
  sharedReads.set(key, entry);
  return entry.promise;
}

// A profile's public balance, read once for a few seconds whoever asks.
const publicBalanceOf = (profile, opts) =>
  sharedRead(`balance|${profile.account}`, () => withTimeout(state.bookkeeper.balance(profile.account), 12_000, "Balance request timed out"), opts);
// The wallet ID of each wallet held (by its vault ID) that was unlocked
// since the unlock, for what's kept by wallet ID.
const heldWalletIds = new Map();

// Forget the nonces kept for a wallet: its ID is the key's second part from
// the end, after the node URL.
function forgetNonces(walletId) {
  if (!walletId) return;
  for (const map of [moonlightNonces, uncertainNonces, pinnedNonces]) {
    for (const key of [...map.keys()]) {
      if (key.split("|").at(-2) === walletId) map.delete(key);
    }
  }
  for (const [id, kept] of [...unclearSends.entries()]) {
    if (kept.walletId === walletId) unclearSends.delete(id);
  }
}

const isExtensionBackend =
  typeof __DUSK_BACKEND__ !== "undefined" && __DUSK_BACKEND__ === "extension";
const isWebTarget =
  typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

export const ADDRESS_SYNCER_OPTIONS = Object.freeze(
  isExtensionBackend || isWebTarget
    ? {
        // W3sper's parallel ownership scanner spawns an unbundled nested worker
        // (`owned_worker.js`). Both extension CSP and the standalone web bundle
        // disable that worker path (`w3sperOwnedWorkerPlugin`), so keep
        // ownership scanning in the already-running engine context.
        ownershipWorkers: 1,
      }
    : {}
);

function createAddressSyncer(network) {
  return new AddressSyncer(network, ADDRESS_SYNCER_OPTIONS);
}

// w3sper 1.7 returns a Response containing a little-endian u64.
async function readTransferContractBookmark(network) {
  try {
    const response = await network.contracts.transferContract.call.num_notes();
    return new DataView(await response.arrayBuffer()).getBigUint64(0, true);
  } catch {
    return null;
  }
}

async function readBlockHash(network, height) {
  const result = await withTimeout(
    network.query(`block(height: ${height}) { header { hash } }`),
    10_000,
    "Timed out validating shielded cache"
  );
  const hash = result?.block?.header?.hash;
  if (typeof hash !== "string" || !hash) throw new Error("Cannot validate shielded cache against this node");
  return hash;
}

function toBigIntLike(v) {
  try {
    if (typeof v === "bigint") return v;
    if (typeof v === "number" && Number.isFinite(v)) return BigInt(v);
    if (typeof v === "string" && v.length) return BigInt(v);

    // Bookmark-like (and some other u64 wrappers in w3sper)
    if (v && typeof v.asUint === "function") {
      const u = v.asUint();
      if (typeof u === "bigint") return u;
      if (typeof u === "number" && Number.isFinite(u)) return BigInt(u);
      if (typeof u === "string" && u.length) return BigInt(u);
    }

    if (v instanceof Uint8Array) {
      if (v.byteLength < 8) return null;
      return new DataView(v.buffer, v.byteOffset, v.byteLength).getBigUint64(0, true);
    }
    if (v instanceof ArrayBuffer) {
      const u8 = new Uint8Array(v);
      if (u8.byteLength < 8) return null;
      return new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getBigUint64(0, true);
    }
  } catch {
    // ignore
  }
  return null;
}

function toProgress01(value) {
  if (!["number", "bigint", "string"].includes(typeof value)) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n > 1 && n <= 100) return n / 100;
  if (n > 100 && n <= 10_000) return n / 10_000;
  return n;
}

function ratioBigInt(num, den) {
  try {
    if (den <= 0n) return 1;
    if (num <= 0n) return 0;
    if (num >= den) return 1;
    const scaled = (num * 10_000n) / den; // 0..10000
    return Number(scaled) / 10_000;
  } catch {
    return 0;
  }
}

// ----------------------------------------------------------------------------
// Utilities
// ----------------------------------------------------------------------------

/**
 * Race a promise against a timeout.
 *
 * IMPORTANT: We intentionally do this even when the underlying implementation
 * accepts AbortSignals. Some environments (notably WebViews) may not reliably
 * error/abort a hanging WebSocket connect, which can block the whole UI.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} message
 * @param {() => void} [onTimeout]
 * @returns {Promise<T>}
 */
async function withTimeout(promise, ms, message, onTimeout) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // ignore
      }
      reject(new Error(message || "Operation timed out"));
    }, ms);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Engine configuration is pushed in from background/offscreen via engine_config.
// We keep it in a small mutable object so we can reconfigure network routing
// without restarting the whole engine.
let engineConfig = {
  ...DEFAULT_ENDPOINTS,
  chainId: null,
  accountCount: 2,
  selectedAccountIndex: 0,
};

const NETWORK_RETRY_BASE_MS = 5_000;
const NETWORK_RETRY_MAX_MS = 60_000;

function disconnectNetwork() {
  try {
    // w3sper's Network exposes connect(); disconnect() exists in newer versions.
    state.network?.disconnect?.();
  } catch {}
  state.protocolLoaded = false;
  try {
    // Some implementations may use close().
    state.network?.close?.();
  } catch {}
}

function clearBookkeepers() {
  state.treasury = null;
  state.bookkeeper = null;
  state.treasuryAll = null;
  state.bookkeeperAll = null;
}

export function configure(patch = {}) {
  let changedNode = false;
  let changedProver = false;
  let changedArchiver = false;

  if (patch.nodeUrl && typeof patch.nodeUrl === "string") {
    const next = patch.nodeUrl;
    changedNode = next !== engineConfig.nodeUrl;
    engineConfig.nodeUrl = next;

    // IMPORTANT: allow switching networks/nodes at runtime.
    // If we already have a connected Network instance, we must drop it so the next
    // call reconnects to the new node URL.
    if (changedNode) {
      disconnectNetwork();
      state.networkFailure = null;
      state.networkConnectPromise = null;
      state.network = null;
      clearBookkeepers();

      // Network changed -> shielded state must be reloaded for the new network.
      resetShieldedState();
    }
  }

  if (patch.proverUrl && typeof patch.proverUrl === "string") {
    const next = patch.proverUrl;
    changedProver = next !== engineConfig.proverUrl;
    engineConfig.proverUrl = next;
  }

  if (patch.archiverUrl && typeof patch.archiverUrl === "string") {
    const next = patch.archiverUrl;
    changedArchiver = next !== engineConfig.archiverUrl;
    engineConfig.archiverUrl = next;
  }

  // The node's chain ID, as the wallet's settings keep it (settings.js), for
  // what the engine finds by the node: its network's Sozu, history and lists.
  if ("chainId" in patch) {
    engineConfig.chainId = Number.isInteger(patch.chainId) ? patch.chainId : null;
  } else if (changedNode) {
    engineConfig.chainId = null;
  }
  noteChainId(engineConfig.nodeUrl, engineConfig.chainId);

  // Account derivation config (persisted in settings). This is used on unlock
  // to restore the same derived accounts.
  if (patch.accountCount !== undefined) {
    const n = Number(patch.accountCount);
    if (Number.isFinite(n) && n >= 1) {
      engineConfig.accountCount = Math.min(Math.floor(n), MAX_ACCOUNT_COUNT);
    }
  }

  if (patch.selectedAccountIndex !== undefined) {
    const n = Number(patch.selectedAccountIndex);
    if (Number.isFinite(n) && n >= 0) {
      engineConfig.selectedAccountIndex = Math.floor(n);
    }
  }

  // Clamp selected index to the (possibly updated) accountCount.
  try {
    const maxIdx = Math.max(0, Number(engineConfig.accountCount ?? 1) - 1);
    engineConfig.selectedAccountIndex = Math.min(
      Math.max(0, Number(engineConfig.selectedAccountIndex ?? 0) || 0),
      maxIdx
    );
  } catch {
    // ignore
  }

  // Prover/archiver can change without switching the node URL (custom setups).
  // Ensure the current Network instance picks up the new routing.
  if (!changedNode && (changedProver || changedArchiver)) {
    try {
      // Force re-patching of endpoints on next ensureNetwork().
      if (state.network) state.network.__duskPatchedEndpoints = false;
    } catch {
      // ignore
    }
  }
}

function getNetworkKey() {
  // Use a stable string for per-network persistence keys.
  return String(engineConfig.nodeUrl || "").trim().replace(/\/+$/, "");
}

class RemoteTreasury {
  #network;
  #profiles = [];
  #includePending = false;

  constructor(network, profiles = [], opts = {}) {
    this.#network = network;
    this.#profiles = profiles;
    this.#includePending = Boolean(opts?.includePending);
  }

  setProfiles(profiles) {
    this.#profiles = profiles;
  }

  /**
   * @param {any} identifier profile.account Key
   * @returns {Promise<{nonce:bigint,value:bigint}>}
   */
  account(identifier) {
    return this.#readProfile(identifier, "balances", "Balance request timed out");
  }

  async #readProfile(identifier, method, timeout) {
    const idx = +identifier;
    const profile = this.#profiles.at(idx);
    if (!profile) {
      throw new Error(`Unknown account index ${idx}`);
    }
    const syncer = new AccountSyncer(this.#network);
    const [result] = await withTimeout(syncer[method]([profile]), 10_000, timeout);
    return result;
  }

  /**
   * Shielded note set for the given profile.
   *
   * We persist notes in IndexedDB (per network) and expose them
   * via the Treasury interface so Bookkeeper.balance(profile.address) can
   * compute shielded balances.
   */
  async address(_identifier) {
    // Shielded notes are stored per-network + per-profile in IndexedDB.
    // The identifier carries the profile index (ProfileGenerator encodes it),
    // so `+identifier` gives us the same index we use for account().
    try {
      const rawIdx = +_identifier;
      const idx = Number.isFinite(rawIdx) ? rawIdx : 0;
      const profile = this.#profiles.at(idx) || this.#profiles.at(0);
      if (!profile) return new Map();

      const netKey = getNetworkKey();
      const walletId = getWalletId();
      if (!walletId) return new Map();
      // For transaction building we must exclude locally pending nullifiers
      // to prevent double-spend. For balance display we include them so the
      // wallet doesn't show a misleading drop to zero while a tx is pending.
      return this.#includePending
        ? await getNotesMap(netKey, walletId, idx)
        : await getSpendableNotesMap(netKey, walletId, idx);
    } catch {
      return new Map();
    }
  }

  /**
   * @param {any} identifier
   */
  stakeInfo(identifier) {
    return this.#readProfile(identifier, "stakes", "Stake request timed out");
  }

  async stakeKeys(identifier) {
    return await this.#readProfile(identifier, "stakeKeys", "Stake owner request timed out") ?? null;
  }
}

// --- Engine state -----------------------------------------------------------
const state = {
  unlocked: false,
  mnemonic: null,
  seed: null,
  walletId: "",
  // Every recovery phrase the vault opened, by its wallet's vault ID, with the
  // wallet's number: a switch to another needs no password. All gone on lock.
  vaultWallets: new Map(),
  // The vault ID of the wallet unlocked now.
  walletKey: "",
  profiles: [],
  currentIndex: 0,
  profileGenerator: null,
  network: null,
  networkConnectPromise: null,
  networkFailure: null,
  treasury: null,
  bookkeeper: null,
  treasuryAll: null,
  bookkeeperAll: null,
  // The contacts' key and place, made from the seed when first needed:
  // { generation, keys: Promise<{ key, namespace }> }. Gone on lock.
  contacts: null,
  protocolLoaded: false,
  drivers: {
    registry: null,
  },

  // Shielded sync/balance
  shielded: {
    // Incremented whenever we should cancel/ignore in-flight work.
    epoch: 0,
    controller: null,
    syncPromise: null,
    starting: false,
    // Current live status exposed to UI.
    status: {
      state: "idle", // idle | syncing | done | error
      progress: 0,
      notes: 0,
      cursorBookmark: "0",
      cursorBlock: "0",
      lastError: "",
      updatedAt: 0,
    },
  },
};

let unlockGeneration = 0;

function getWalletId() {
  // Empty when locked.
  return String(state.walletId || "").trim();
}

async function withProfileLock(locks, profileIndex, fn) {
  const key = `${getNetworkKey()}|${getWalletId()}|${Number(profileIndex) || 0}`;
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  locks.set(key, next);
  try {
    return await next;
  } finally {
    if (locks.get(key) === next) locks.delete(key);
  }
}

function withPhoenixSpendMutex(profileIndex, fn) {
  return withProfileLock(phoenixSpendLocks, profileIndex, fn);
}

function highestHeldNonce(key) {
  let max = pinnedNonces.get(key) ?? null;
  for (const kept of unclearSends.values()) {
    if (kept.nonceKey === key && (max == null || kept.nonce > max)) max = kept.nonce;
  }
  const bucket = uncertainNonces.get(key);
  if (bucket) {
    for (const n of bucket.keys()) {
      if (max == null || n > max) max = n;
    }
  }
  return max;
}

function syncMoonlightNonce(key) {
  const next = highestHeldNonce(key);
  if (next == null) moonlightNonces.delete(key);
  else moonlightNonces.set(key, next);
}

function recordUncertainNonce(key, { nonce, hash, nodeUrl }) {
  if (!hash) return;
  const pinned = pinnedNonces.get(key);
  if (pinned != null && nonce <= pinned) return;
  let bucket = uncertainNonces.get(key);
  if (!bucket) {
    bucket = new Map();
    uncertainNonces.set(key, bucket);
  }
  let entry = bucket.get(nonce);
  if (!entry) {
    entry = { nonce, hashes: new Map() };
    bucket.set(nonce, entry);
  }
  if (!entry.hashes.has(hash)) {
    entry.hashes.set(hash, nodeUrl);
  }
  // Fold in any active sendId unclear handoff at the same nonce so settlement
  // checks its hash too and can never release the nonce while it is live.
  for (const kept of unclearSends.values()) {
    if (kept.nonceKey === key && kept.nonce === nonce && kept.hash && !entry.hashes.has(kept.hash)) {
      entry.hashes.set(kept.hash, kept.nodeUrl || nodeUrl);
    }
  }
}

function pinNonceUpTo(key, nonce) {
  const prevPinned = pinnedNonces.get(key);
  if (prevPinned == null || nonce > prevPinned) {
    pinnedNonces.set(key, nonce);
  }
  const bucket = uncertainNonces.get(key);
  if (!bucket) return;
  for (const n of [...bucket.keys()]) {
    if (n <= nonce) bucket.delete(n);
  }
  if (!bucket.size) uncertainNonces.delete(key);
}

// The nonce of a transaction handed over without a clear answer (or seeded from
// persisted storage across a tab restart/handoff), looked up on its node before
// the next transaction of the profile is made: if ANY candidate hash at that
// nonce is in the node's chain or mempool, it stays taken; only when ALL
// candidate hashes at that nonce are proven absent in one uninterrupted pass
// and the account's nonce is not up to it, it's freed and we recompute the
// high-water mark from remaining live nonces (pinned, unclearSends, and lower
// uncertain entries); where the node can't be asked, entry.hashes stays intact.
async function settleUncertainNonce(key, account) {
  const absentHashes = new Set();
  for (;;) {
    const bucket = uncertainNonces.get(key);
    if (!bucket || !bucket.size) return;
    const current = moonlightNonces.get(key);
    if (current == null) {
      uncertainNonces.delete(key);
      return;
    }
    const entry = bucket.get(current);
    if (!entry || !entry.hashes.size) {
      if (entry) bucket.delete(current);
      if (!bucket.size) uncertainNonces.delete(key);
      syncMoonlightNonce(key);
      return;
    }
    const pending = [...entry.hashes.entries()].filter(([h]) => !absentHashes.has(h));
    for (const [hash, nodeUrl] of pending) {
      const { state: where } = await handedOverState(
        nodeUrl,
        { hash, account, nonce: entry.nonce.toString() },
        { prove: false }
      ).catch(() => ({ state: "unknown" }));
      const liveBucket = uncertainNonces.get(key);
      const liveEntry = liveBucket?.get(current);
      if (!liveBucket || liveEntry !== entry) return;
      if (where === "unknown") return;
      if (where !== "absent") {
        pinNonceUpTo(key, current);
        syncMoonlightNonce(key);
        return;
      }
      absentHashes.add(hash);
    }
    const liveBucket = uncertainNonces.get(key);
    const liveEntry = liveBucket?.get(current);
    if (!liveBucket || liveEntry !== entry) return;
    if ([...liveEntry.hashes.keys()].some((h) => !absentHashes.has(h))) continue;
    liveBucket.delete(current);
    if (!liveBucket.size) uncertainNonces.delete(key);
    for (const [sendId, kept] of [...unclearSends.entries()]) {
      if (kept.nonceKey === key && kept.nonce === entry.nonce && kept.hash && absentHashes.has(kept.hash)) {
        unclearSends.delete(sendId);
      }
    }
    syncMoonlightNonce(key);
  }
}

async function executeMoonlightTransaction(network, tx, profileIndex, sendId = "", onBeforePropagate = null) {
  const key = `${getNetworkKey()}|${getWalletId()}|${Number(profileIndex) || 0}`;
  const profile = await ensureProfileIndex(profileIndex);
  await settleUncertainNonce(key, profile.account.toString());
  const balance = await state.treasury.account(profile.account);
  let nonce = BigInt(balance?.nonce ?? 0) + 1n;
  const previous = moonlightNonces.get(key);
  if (previous != null && previous >= nonce) nonce = previous + 1n;
  if (typeof tx?.nonce === "function") tx = tx.nonce(nonce - 1n);
  let result;
  try {
    result = await submit({
      network, tx, sendId, nonceKey: key, profileIndex,
      account: profile.account.toString(), nonce, persist: onBeforePropagate,
    });
  } catch (error) {
    // Handed over with no clear answer, it may be in the node's mempool: the
    // next transaction comes after it, never with its nonce. One nothing else
    // looks after is looked up on the node before then (settleUncertainNonce).
    if (error?.data?.sent === "unknown") {
      if (!sendId && error.data.hash) {
        recordUncertainNonce(key, {
          nonce,
          hash: String(error.data.hash),
          nodeUrl: String(engineConfig.nodeUrl ?? ""),
        });
      } else if (!sendId || !unclearSends.has(sendId)) {
        pinNonceUpTo(key, nonce);
      }
      syncMoonlightNonce(key);
    }
    throw error;
  }
  // ponytail: session-local nonce memory; add a durable submission journal for restart recovery.
  const confirmed = BigInt(result?.nonce ?? nonce);
  pinNonceUpTo(key, confirmed);
  syncMoonlightNonce(key);
  return result;
}

// Optional synchronous host fences checked before broadcasting a transaction,
// writing shielded sync state, or persisting confirmed Phoenix nullifier
// reservations (used on web to coordinate tab lease ownership and reset epochs).
let prePropagateFence = null;
let shieldedWriteFence = null;
let pendingNullifierFence = null;

/**
 * Register a synchronous fence evaluated right before preverification
 * and propagation. Returning false rejects the transaction before it leaves the wallet.
 * @param {(() => boolean) | null} fn
 */
export function setPrePropagateFence(fn) {
  prePropagateFence = typeof fn === "function" ? fn : null;
}

/**
 * Register a synchronous fence evaluated before shielded IndexedDB sync writes.
 * Returning false aborts the sync without mutating shared IndexedDB state.
 * @param {(() => boolean) | null} fn
 */
export function setShieldedWriteFence(fn) {
  shieldedWriteFence = typeof fn === "function" ? fn : null;
}

/**
 * Register an optional factory invoked when a Phoenix send begins; its returned
 * synchronous predicate gates persisting confirmed pending nullifiers after
 * propagation succeeds (alongside the durable IndexedDB reset epoch).
 * Used on web so confirmed reservations survive non-destructive local key
 * revocation (`pagehide` / cross-tab takeover) while still aborting on reset,
 * wallet removal, or cleared storage.
 * @param {(() => () => boolean) | null} fn
 */
export function setPendingNullifierFence(fn) {
  pendingNullifierFence = typeof fn === "function" ? fn : null;
}

// Check-then-write ownership fence evaluated before each shielded IDB chunk/meta
// write (not inside the IDB transaction; cross-tab resets are separately fenced
// atomically inside the transaction via expectedEpoch). A newly revoked tab can
// at most land one already-computed chunk from the same vault epoch before aborting.
function assertShieldedWriteAllowed() {
  if (!state.unlocked || (shieldedWriteFence && !shieldedWriteFence())) {
    throw new StaleShieldedEpochError();
  }
}

/**
 * Synchronously abort any in-flight shielded note synchronization without locking the engine.
 */
export function abortShieldedSync() {
  invalidateShieldedSync();
}

/**
 * Seed in-memory Moonlight nonce high-water marks from unresolved public tx records
 * (e.g. after a cross-tab ownership handoff so a new tab never reuses a pending nonce).
 * Skips settled and confirmed-unsent records; registers every unresolved seeded record
 * (submitted, mempool, pending, unknown, etc.) in `uncertainNonces` so `settleUncertainNonce`
 * verifies it against the node before the next send and frees evicted nonces without gaps.
 * @param {Array<{ hash?: string, nodeUrl?: string, walletId?: string, profileIndex?: number, privacy?: string, status?: string, nonce?: string | number }>} records
 */
export function seedMoonlightNonces(records) {
  if (!Array.isArray(records)) return;
  const touchedKeys = new Set();
  for (const tx of records) {
    if (!tx || tx.privacy === "shielded") continue;
    const status = String(tx.status ?? "").toLowerCase();
    if (
      status === "executed" ||
      status === "failed" ||
      status === "removed" ||
      status === "not_sent" ||
      status === "unsent"
    ) {
      continue;
    }
    const rawNonce = tx.nonce != null ? String(tx.nonce) : "";
    if (!/^\d+$/.test(rawNonce)) continue;
    const nodeUrl = String(tx.nodeUrl || "").trim();
    const netKey = nodeUrl.replace(/\/+$/, "");
    const wid = String(tx.walletId || "").trim();
    if (!netKey || !wid) continue;
    const key = `${netKey}|${wid}|${Number(tx.profileIndex) || 0}`;
    const n = BigInt(rawNonce);
    touchedKeys.add(key);
    if (tx.hash) {
      recordUncertainNonce(key, { nonce: n, hash: String(tx.hash), nodeUrl });
    } else {
      pinNonceUpTo(key, n);
    }
  }
  for (const key of touchedKeys) {
    syncMoonlightNonce(key);
  }
}

// The wallet a send began under, taken before it runs: what it keeps is kept
// for that wallet only, fenced by the durable shielded reset epoch and either
// the host-provided pending-nullifier fence (web) or the active unlock session.
function walletSession() {
  const walletId = getWalletId();
  return {
    generation: unlockGeneration,
    walletId,
    netKey: getNetworkKey(),
    shieldedEpochsPromise: Promise.all([getShieldedEpoch(), getWalletShieldedEpoch(walletId)]).catch(() => null),
    pendingFence: pendingNullifierFence ? pendingNullifierFence() : null,
  };
}

async function persistPendingNullifiersForTx(result, profileIndex, session) {
  if (!Array.isArray(result?.nullifiers) || !result.nullifiers.length) return 0;
  if (!session?.walletId) return 0;
  const epochs = await session.shieldedEpochsPromise;
  if (!Array.isArray(epochs)) return 0;
  const [expectedEpoch, expectedWalletEpoch] = epochs;
  if (!Number.isInteger(expectedEpoch) || !Number.isInteger(expectedWalletEpoch)) return 0;
  // Default (extension/Tauri): require same unlocked session + durable IDB epochs.
  // Host-provided pendingFence (web): preserve confirmed reservations across
  // non-destructive key revocation (pagehide / cross-tab takeover) while fencing
  // destructive reset, wallet removal, and storage clear via pendingFence + durable epochs.
  const fence =
    session.pendingFence ??
    (() => state.unlocked && unlockGeneration === session.generation && getWalletId() === session.walletId);
  if (!fence()) return 0;
  return await putPendingNullifiers(
    session.netKey,
    session.walletId,
    Number(profileIndex) || 0,
    result.nullifiers,
    result.hash,
    { fence, expectedEpoch, expectedWalletEpoch }
  );
}

// ----------------------------------------------------------------------------
// Data-drivers (DRC20 / DRC721)
// ----------------------------------------------------------------------------

const DRIVER_KEYS = Object.freeze({
  DRC20: "drc20",
  DRC20_STANDARD: "drc20_standard",
  DRC721: "drc721",
  SOZU_STAKED_DUSK: "sozu_staked_dusk",
});

function normalizeTokenDriver(driver) {
  const raw = String(driver ?? "").trim().toLowerCase();
  if (!raw || raw === DRIVER_KEYS.DRC20) return DRIVER_KEYS.DRC20;
  if (raw === DRIVER_KEYS.DRC20_STANDARD) return DRIVER_KEYS.DRC20_STANDARD;
  if (raw === DRIVER_KEYS.SOZU_STAKED_DUSK) return DRIVER_KEYS.SOZU_STAKED_DUSK;
  throw new Error(`Unsupported token driver: ${raw}`);
}

function ensureDriverRegistry() {
  if (state.drivers?.registry) return state.drivers.registry;

  const fetchAsset =
    typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : fetch;
  const reg = new dataDrivers.DataDriverRegistry(fetchAsset);
  reg.register(DRIVER_KEYS.DRC20, assetUrl("drivers/drc20_data_driver.wasm"));
  // The DRC20 standard's: dusk-network/contracts 18d7ac7, its
  // drc20_roles_pausable example built with --features data-driver-js, for
  // size (dataDrivers.conformance.test.js says how).
  reg.register(DRIVER_KEYS.DRC20_STANDARD, assetUrl("drivers/drc20_standard_data_driver.wasm"));
  reg.register(DRIVER_KEYS.DRC721, assetUrl("drivers/drc721_data_driver.wasm"));
  reg.register(STAKE, assetUrl("drivers/stake_data_driver.wasm"));
  reg.register(DRIVER_KEYS.SOZU_STAKED_DUSK, assetUrl("drivers/sozu_staked_dusk_data_driver.wasm"));

  state.drivers.registry = reg;
  return reg;
}

function registerNetworkDataDrivers(network) {
  try {
    network?.dataDrivers?.register?.(STAKE, async () => {
      const fetchAsset =
        typeof globalThis.fetch === "function"
          ? globalThis.fetch.bind(globalThis)
          : fetch;
      const response = await fetchAsset(assetUrl("drivers/stake_data_driver.wasm"));
      return new Uint8Array(await response.arrayBuffer());
    });
  } catch {
    // The staking UI will surface a clear owner lookup/build error if the
    // driver cannot be registered.
  }
}

async function getDriver(key) {
  const reg = ensureDriverRegistry();
  return await reg.get(String(key));
}

function jsonWithBigInts(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

export function isUnlocked() {
  return state.unlocked;
}

export function getUnlockGeneration() {
  return unlockGeneration;
}

function invalidateShieldedSync() {
  state.shielded.controller?.abort();
  state.shielded.controller = null;
  state.shielded.epoch++;
  state.shielded.syncPromise = null;
  state.shielded.starting = false;
}

function clearWalletState() {
  state.unlocked = false;
  state.mnemonic = null;
  state.walletId = "";
  if (state.seed) {
    try {
      state.seed.fill(0);
    } catch {}
  }
  state.seed = null;
  state.contacts = null;
  state.profiles = [];
  state.profileGenerator = null;
  state.currentIndex = 0;

  // Cancel/clear shielded state.
  resetShieldedState();
  // Reset derived helpers (they don't hold secrets, but can hold stale profile refs).
  clearBookkeepers();

  // We keep the Network instance around; it holds no secrets and can stay connected.
}

function resetShieldedState() {
  invalidateShieldedSync();
  state.shielded.status = {
    state: "idle",
    progress: 0,
    notes: 0,
    cursorBookmark: "0",
    cursorBlock: "0",
    lastError: "",
    updatedAt: Date.now(),
  };
}

export function lock() {
  unlockGeneration += 1;
  forgetSharedReads();
  clearWalletState();
  moonlightNonces.clear();
  uncertainNonces.clear();
  pinnedNonces.clear();
  handedOverTxs.clear();
  unclearSends.clear();
  heldWalletIds.clear();
  state.vaultWallets.clear();
  state.vaultWallets = new Map();
  state.walletKey = "";
}

// ---------------------------------------------------------------------------
// Contacts: their key comes from the seed and stays here (contactsCrypto.js)
// ---------------------------------------------------------------------------

// This wallet's contacts key and place, made once per unlock, with the
// unlock and the wallet they were made for.
function contactsKeys() {
  if (!state.unlocked || !state.seed) throw new Error("Wallet locked");
  if (state.contacts?.generation !== unlockGeneration) {
    const seed = state.seed.slice();
    const walletId = getWalletId();
    state.contacts = {
      generation: unlockGeneration,
      keys: Promise.all([deriveContactsKey(seed), contactsNamespace(walletId)])
        .then(([key, namespace]) => ({ key, namespace, walletId }))
        .finally(() => seed.fill(0)),
    };
  }
  const { generation, keys } = state.contacts;
  return keys.then((made) => {
    // Locked, or another wallet unlocked, while the key was being made.
    assertContactsSession(generation, made.walletId);
    return { ...made, generation };
  });
}

// Still the unlock and the wallet a contacts key was made for: checked
// again after each encryption and decryption, so a lock meanwhile returns
// nothing they made.
function assertContactsSession(generation, walletId) {
  if (!state.unlocked || generation !== unlockGeneration || getWalletId() !== walletId) throw new Error("Wallet locked");
}

/**
 * This wallet's contacts, from the records kept: its place, and its own
 * record's text, or null when it has none. A record that doesn't open with
 * this wallet's key throws, as does a lock before the text is returned.
 * @param {Record<string, object>} records - by place
 * @returns {Promise<{ namespace: string, text: string|null }>}
 */
export async function openContactsRecords(records) {
  const { key, namespace, walletId, generation } = await contactsKeys();
  const record = records && typeof records === "object" && Object.hasOwn(records, namespace) ? records[namespace] : null;
  const text = record ? await openContacts(key, namespace, record) : null;
  assertContactsSession(generation, walletId);
  return { namespace, text };
}

/**
 * This wallet's contacts, encrypted for keeping at its place. A lock before
 * the record is returned throws.
 * @param {string} text
 * @returns {Promise<{ namespace: string, record: object }>}
 */
export async function sealContactsRecord(text) {
  const { key, namespace, walletId, generation } = await contactsKeys();
  const record = await sealContacts(key, namespace, String(text ?? ""));
  assertContactsSession(generation, walletId);
  return { namespace, record };
}

/**
 * The wallet a recovery phrase makes, without unlocking it: its ID, the
 * first profile's public account, as unlockWithMnemonic gives it. A phrase
 * that isn't a valid one is refused before anything is derived.
 * @param {string} mnemonic
 * @returns {Promise<string>}
 */
export async function walletIdOf(mnemonic) {
  return (await accountsOfMnemonic(mnemonic))[0];
}

export async function accountsOfMnemonic(mnemonic, count = 1) {
  return (await addressesOfMnemonic(mnemonic, count, false)).accounts;
}

export async function addressesOfMnemonic(mnemonic, count = 1, includeShielded = true) {
  const phrase = String(mnemonic ?? "").trim().replace(/\s+/g, " ");
  const { wordlist } = await import("@scure/bip39/wordlists/english");
  if (!validateMnemonic(phrase, wordlist)) throw new Error("That isn't a valid recovery phrase.");
  await withTimeout(ensureProtocolDriverLoaded(), 120_000, "Timed out loading protocol driver");
  const seed = mnemonicToSeedSync(phrase);
  try {
    const pg = new ProfileGenerator(async () => seed.slice());
    const profiles = [await pg.default];
    while (profiles.length < Math.min(count, MAX_ACCOUNT_COUNT)) profiles.push(await pg.next());
    const accounts = profiles.map(p => p?.account?.toString?.() ?? "");
    if (accounts.some(id => !id)) throw new Error("Derived profile has no wallet ID");
    return { accounts, firstAddress: includeShielded ? profiles[0].address.toString() : null };
  } finally {
    seed.fill(0);
  }
}

/**
 * Unlock engine with mnemonic (already decrypted from vault)
 * @param {string} mnemonic
 * @param {{ walletKey?: string, wallets?: Map<string, { n: number, mnemonic: string }> }} [opts] -
 *   the wallet's vault ID, and every phrase the vault opened: kept with the
 *   wallet once it's unlocked, and only then
 */
export async function unlockWithMnemonic(mnemonic, opts = {}) {
  const generation = ++unlockGeneration;
  await withTimeout(ensureProtocolDriverLoaded(), 120_000, "Timed out loading protocol driver");
  mnemonic = mnemonic.trim().replace(/\s+/g, " ");

  let seed;
  let committed = false;
  let p0;

  try {
    seed = mnemonicToSeedSync(mnemonic);

    // ProfileGenerator needs a seeder fn; return a copy each time.
    const seeder = async () => seed.slice();
    const pg = new ProfileGenerator(seeder);

    // Generate default profile (index 0)
    p0 = await pg.default;

    // Restore derived accounts (public + shielded) based on persisted settings.
    const targetCountRaw = Number(engineConfig.accountCount ?? 1);
    const targetCount =
      Number.isFinite(targetCountRaw) && targetCountRaw >= 1
        ? Math.floor(targetCountRaw)
        : 1;
    const cappedCount = Math.min(targetCount, MAX_ACCOUNT_COUNT);
    const profiles = [p0];
    for (let i = 1; i < cappedCount; i++) profiles.push(await pg.next());

    // Finish all throwable candidate work before replacing the current wallet.
    const walletId = p0?.account?.toString?.() ?? "";
    if (!walletId) throw new Error("Derived profile has no wallet ID");
    const selRaw = Number(engineConfig.selectedAccountIndex ?? 0);
    const sel = Number.isFinite(selRaw) && selRaw >= 0 ? Math.floor(selRaw) : 0;
    const currentIndex = Math.min(sel, Math.max(0, profiles.length - 1));

    if (generation !== unlockGeneration) throw new Error("Unlock superseded");
    if (state.unlocked) clearWalletState();
    state.mnemonic = mnemonic;
    state.seed = seed;
    state.walletId = walletId;
    state.walletKey = String(opts.walletKey ?? "");
    state.vaultWallets = opts.wallets instanceof Map ? opts.wallets : new Map();
    if (state.walletKey) heldWalletIds.set(state.walletKey, walletId);
    state.profileGenerator = pg;
    state.profiles = profiles;
    state.currentIndex = currentIndex;
    state.unlocked = true;
    committed = true;
  } finally {
    if (!committed && seed) seed.fill(0);
  }

  // Prepare shielded meta for this wallet+network so UI can show sync state.
  // NOTE: this does not connect to the network.
  // Shielded meta initialization should never block unlock. It can be slow or
  // hang in some environments (IndexedDB). Run it in the background with a
  // hard timeout and surface errors via status.
  const metadataEpoch = state.shielded.epoch;
  withTimeout(
    ensureShieldedMetaForCurrent(),
    10_000,
    "Shielded metadata initialization timed out"
  )
    .catch((err) => {
      if (metadataEpoch !== state.shielded.epoch) return;
      setShieldedStatus({
        state: "error",
        lastError: err?.message ?? String(err),
      });
    })
    .finally(() => {
      if (metadataEpoch !== state.shielded.epoch) return;
      broadcastShieldedStatus("shielded_meta_ready");
    });

  return p0;
}

// ---------------------------------------------------------------------------
// Wallets: every recovery phrase the vault opened, one of them unlocked
// ---------------------------------------------------------------------------

function walletsFrom(list) {
  const wallets = new Map();
  for (const w of Array.isArray(list) ? list : []) {
    const key = String(w?.id ?? "");
    const phrase = typeof w?.mnemonic === "string" ? w.mnemonic : "";
    const n = Number(w?.n);
    if (!key || !phrase || !Number.isInteger(n) || n < 1 || wallets.has(key)) {
      throw Object.assign(new Error("Each wallet needs an ID, a number and a recovery phrase"), { code: ERROR_CODES.INVALID_PARAMS });
    }
    wallets.set(key, { n, mnemonic: phrase });
  }
  return wallets;
}

/**
 * Unlock with every wallet the vault opened: `walletKey`'s unlocked, the rest
 * kept for a switch without the password.
 * @param {{ wallets: Array<{ id: string, n: number, mnemonic: string }>, walletKey?: string }} params
 */
export async function unlockWallets({ wallets, walletKey } = {}) {
  const held = walletsFrom(wallets);
  if (!held.size) throw new Error("No wallet to unlock");
  const key = held.has(String(walletKey ?? "")) ? String(walletKey) : [...held.keys()][0];
  return unlockWithMnemonic(held.get(key).mnemonic, { walletKey: key, wallets: held });
}

/**
 * Switch to another wallet the vault opened, at the profile the engine is
 * configured with. A lock meanwhile wins: the switch then unlocks nothing.
 * @param {{ walletKey: string }} params
 */
export async function switchWallet({ walletKey } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const key = String(walletKey ?? "");
  const wallet = state.vaultWallets.get(key);
  if (!wallet) throw new Error("That wallet isn't here.");
  if (key === state.walletKey) return state.profiles[0];
  return unlockWithMnemonic(wallet.mnemonic, { walletKey: key, wallets: state.vaultWallets });
}

/**
 * Keep another wallet's phrase, once the vault holds it, for a switch to it.
 * @param {{ walletKey: string, n: number, mnemonic: string }} params
 */
export function addWallet({ walletKey, n, mnemonic } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const [[key, wallet]] = walletsFrom([{ id: walletKey, n, mnemonic }]);
  const held = state.vaultWallets.get(key);
  // Asked again, as a retried message may: the same wallet is kept once.
  if (held && held.mnemonic !== wallet.mnemonic) throw new Error("That wallet is here already.");
  state.vaultWallets.set(key, wallet);
  return getWallets();
}

/**
 * Forget a wallet's phrase, once the vault doesn't hold it: never the one
 * unlocked (switch away first).
 * @param {{ walletKey: string }} params
 */
export function removeWallet({ walletKey } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const key = String(walletKey ?? "");
  if (key === state.walletKey) throw new Error("Switch to another wallet first.");
  state.vaultWallets.delete(key);
  forgetNonces(heldWalletIds.get(key));
  heldWalletIds.delete(key);
  return getWallets();
}

/** The wallets held, by number: `{ key, n }`. None while locked. */
export function getWallets() {
  if (!state.unlocked) return [];
  return [...state.vaultWallets].map(([key, { n }]) => ({ key, n })).sort((a, b) => a.n - b.n);
}

/** The vault ID of the wallet unlocked now, "" while locked. */
export function getWalletKey() {
  return state.unlocked ? state.walletKey : "";
}

/**
 * The public accounts of a held wallet's profiles, as many as the unlocked
 * one has: what removing that wallet forgets, whichever wallet is unlocked.
 * @param {{ walletKey: string }} params
 * @returns {Promise<string[]>}
 */
export async function walletAccountsOf({ walletKey } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const key = String(walletKey ?? "");
  if (key === state.walletKey) return getAccounts();
  const wallet = state.vaultWallets.get(key);
  if (!wallet) throw new Error("That wallet isn't here.");
  const count = Math.max(1, state.profiles.length);
  await withTimeout(ensureProtocolDriverLoaded(), 120_000, "Timed out loading protocol driver");
  const seed = mnemonicToSeedSync(wallet.mnemonic.trim().replace(/\s+/g, " "));
  try {
    const pg = new ProfileGenerator(async () => seed.slice());
    const profiles = [await pg.default];
    while (profiles.length < count) profiles.push(await pg.next());
    return profiles.map((p) => String(p?.account?.toString?.() ?? "")).filter(Boolean);
  } finally {
    seed.fill(0);
  }
}

export function getCurrentProfile() {
  const p = getLoadedProfiles()[getSelectedProfileIndex()];
  if (!p) throw new Error("Wallet not unlocked");
  return p;
}

export function getSelectedAccountIndex() {
  return getSelectedProfileIndex();
}

function normalizeProfileIndex(v, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function getSelectedProfileIndex() {
  return Number(state.currentIndex) || 0;
}

function resolveProfileIndex(profileIndex, fallback = getSelectedProfileIndex()) {
  return normalizeProfileIndex(profileIndex, fallback);
}

async function assertApprovalContext(params, profileIndex) {
  const expected = params?._approvalContext;
  if (!expected) return;
  const profile = await ensureProfileIndex(profileIndex);
  if (
    expected.walletId !== getWalletId() ||
    expected.profileIndex !== profileIndex ||
    expected.account !== profile.account.toString() ||
    expected.nodeUrl !== String(engineConfig.nodeUrl ?? "") ||
    ("chainId" in expected && expected.chainId !== nodeChainId())
  ) {
    throw new Error("Wallet changed while awaiting approval");
  }
}

function getLoadedProfiles() {
  return state.profiles;
}

function getLoadedProfileSnapshot() {
  return getLoadedProfiles().slice();
}

async function ensureProfileIndex(idx) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const i = resolveProfileIndex(idx);
  if (i >= MAX_ACCOUNT_COUNT) {
    throw new Error(`Only ${MAX_ACCOUNT_COUNT} accounts are supported right now`);
  }
  const profiles = getLoadedProfiles();
  if (profiles[i]) return profiles[i];
  if (!state.profileGenerator) throw new Error("No profile generator (wallet not unlocked?)");

  // Derive missing profiles sequentially.
  await ensureProtocolDriverLoaded();
  while (profiles.length <= i) {
    profiles.push(await state.profileGenerator.next());
  }
  return profiles[i];
}

export async function selectAccountIndex({ index } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const idx = normalizeProfileIndex(index, 0);
  if (idx >= MAX_ACCOUNT_COUNT) {
    throw new Error(`Only ${MAX_ACCOUNT_COUNT} accounts are supported right now`);
  }
  const previousIndex = getSelectedProfileIndex();
  await ensureProfileIndex(idx);
  state.currentIndex = idx;
  if (idx !== previousIndex) {
    resetShieldedState();
    broadcastShieldedStatus("account_changed");
  }
  return {
    selectedAccountIndex: getSelectedProfileIndex(),
    accounts: getAccounts(),
    addresses: getAddresses(),
  };
}

export function getAccounts() {
  // Return public account identifiers (base58)
  return getLoadedProfiles().map((p) => p.account.toString());
}

export function getAddresses() {
  return getLoadedProfiles().map((p) => p.address.toString());
}

// One load at a time: an unlock joins the one its form began.
let protocolLoading = null;
async function ensureProtocolDriverLoaded() {
  if (state.protocolLoaded) return;
  const loading = (protocolLoading ??= loadProtocolDriver());
  try {
    await loading;
  } finally {
    if (protocolLoading === loading) protocolLoading = null;
  }
}

async function loadProtocolDriver() {
  // Load wasm bytes packaged with the extension, or from web/tauri assets.
  const response = await fetch(assetUrl("wallet_core-1.7.1.wasm"));
  // Anything else, once taken as the core, would stay it till the page reloads.
  if (!response.ok) throw new Error("The wallet core couldn't be loaded. Check your connection and try again.");
  useAsProtocolDriver(new Uint8Array(await response.arrayBuffer()));
  state.protocolLoaded = true;
}

// Ahead of its first use: as the extension's engine starts, and while the unlock form shows (localBus.js).
// It's the wallet's code alone: no vault and no key is read.
export async function preloadProtocolDriver() {
  await ensureProtocolDriverLoaded();
}

function networkRetryDelay(attempts) {
  const exponent = Math.max(0, Math.min(Number(attempts || 1) - 1, 4));
  return Math.min(NETWORK_RETRY_BASE_MS * 2 ** exponent, NETWORK_RETRY_MAX_MS);
}

function throwIfNetworkBackoffActive(nodeUrl) {
  const failure = state.networkFailure;
  if (!failure || failure.nodeUrl !== nodeUrl) return;
  if (Date.now() >= Number(failure.retryAt || 0)) return;
  throw new Error(failure.message || `Failed to connect to node ${nodeUrl}`);
}

function recordNetworkFailure(nodeUrl, err) {
  const previous = state.networkFailure?.nodeUrl === nodeUrl ? state.networkFailure : null;
  const attempts = Math.max(1, Number(previous?.attempts || 0) + 1);
  const message = formatWsError(err, nodeUrl);
  state.networkFailure = {
    nodeUrl,
    message,
    attempts,
    failedAt: Date.now(),
    retryAt: Date.now() + networkRetryDelay(attempts),
  };
  return message;
}

export async function ensureNetwork() {
  const url = new URL(engineConfig.nodeUrl);
  const nodeUrl = url.toString();

  // UI overview can be requested repeatedly while a node is offline. Keep
  // retries bounded so unavailable local/custom nodes do not hammer WebSocket
  // connect attempts or spam extension logs.
  throwIfNetworkBackoffActive(nodeUrl);

  // Always load the protocol driver first. Even if the network is already
  // connected, Bookkeeper operations (shielded balance, tx building, etc.)
  // rely on it being available.
  await ensureProtocolDriverLoaded();

  // Lazily create the Network instance.
  state.network = state.network ?? ownCoreOnly(pinNodeInfo(new Network(url)));
  registerNetworkDataDrivers(state.network);

  // Patch network methods that need to hit different services (prover/archiver)
  // than the base node URL. Public endpoints often run these on separate hosts.
  patchNetworkEndpoints(state.network);

  // Connect only if we aren't already connected.
  if (!state.network.connected) {
    // Avoid concurrent connects (w3sper prints warnings and can end up in a bad state).
    if (!state.networkConnectPromise) {
      state.networkConnectPromise = (async () => {
        try {
          // NOTE: Some WebViews do not reliably abort a hanging WebSocket connect.
          // We therefore always enforce a timeout via Promise.race.
          const controller = new AbortController();

          const abortAndTearDown = () => {
            try {
              controller.abort();
            } catch {
              // ignore
            }
            disconnectNetwork();
          };

          // Some versions of w3sper accept an options bag with a signal, others do not.
          let connectPromise;
          try {
            connectPromise = state.network.connect({ signal: controller.signal });
          } catch {
            connectPromise = state.network.connect();
          }

          await withTimeout(
            connectPromise,
            10_000,
            `Timed out connecting to node ${url.toString()}`,
            abortAndTearDown
          );

          // Some w3sper versions may mutate internal callables during connect().
          patchNetworkEndpoints(state.network);
          state.networkFailure = null;
        } catch (err) {
          const message = recordNetworkFailure(nodeUrl, err);

          // Drop the cached network/bookkeeper objects so a retry starts from a
          // clean state.
          disconnectNetwork();
          state.network = null;
          clearBookkeepers();

          throw new Error(message);
        } finally {
          state.networkConnectPromise = null;
        }
      })();
    }

    await state.networkConnectPromise;
  }

  // IMPORTANT:
  // If the engine stays alive (offscreen doc) and the user imports/creates a
  // new wallet, the network can remain connected. We must still ensure the
  // treasury/bookkeeper are bound to the current profiles, otherwise we end
  // up showing the old wallet's balances.
  const profiles = getLoadedProfiles();
  state.treasury = state.treasury ?? new RemoteTreasury(state.network, profiles, {
    includePending: false,
  });
  state.treasuryAll = state.treasuryAll ?? new RemoteTreasury(state.network, profiles, {
    includePending: true,
  });

  state.treasury.setProfiles(profiles);
  state.treasuryAll.setProfiles(profiles);

  state.bookkeeper = state.bookkeeper ?? new Bookkeeper(state.treasury);
  state.bookkeeperAll = state.bookkeeperAll ?? new Bookkeeper(state.treasuryAll);

  return state.network;
}

// The wallet core is the copy packaged with the wallet. w3sper's connect, with
// none loaded, would run the one the node serves, which would sign anything; and
// its disconnect unloads the core, a while later as it's still starting up: right
// when a switch of node has this network's successor connecting. So the core
// stays through a disconnect, and connecting loads the wallet's, whichever node.
function ownCoreOnly(network) {
  const rues = network?.rues;
  if (!rues) return network;
  network.connect = async (options = {}) => {
    await rues.connect(options);
    state.protocolLoaded = false;
    await ensureProtocolDriverLoaded();
    return network;
  };
  network.disconnect = () => rues.disconnect();
  return network;
}

// Every transaction's chain ID, whichever of w3sper's builders signs it: they
// read it from `network.node.info` as they sign, an answer the node is free to
// change. Here that read gives the chain the node is fixed to, once the node is
// asked and doesn't contradict it, or refuses (assertNodeChain).
function pinNodeInfo(network) {
  const node = network?.node;
  if (!node) return network;
  network.node = new Proxy(node, {
    get: (target, prop) => {
      if (prop === "info") return assertNodeChain().then((chainId) => ({ chainId }));
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return network;
}

// The payments from Send being handed over now, by their send's ID: told of
// to waitingSends.js, the node's answer not heard yet.
const handingOver = new Set();

/**
 * Whether a payment from Send is being handed to the node now. One that is
 * may yet go out: it's never said not sent meanwhile, as when the wallet's
 * background starts again during its hand-over (waitingSends.js's
 * followHandedOver asks).
 * @param {{ sendId?: string }} [params]
 * @returns {{ underWay: boolean }}
 */
export function sendUnderWay({ sendId } = {}) {
  return { underWay: handingOver.has(String(sendId ?? "")) };
}

/**
 * The last nonce this wallet's own transactions took for a profile's public
 * account on the network it's on, since the unlock: a payment that waited
 * counts them as known, never as something else the account sent while it
 * waited (waitingSends.js). Null where none did.
 * @param {{ profileIndex?: number }} [params]
 * @returns {{ nonce: string | null }}
 */
export function lastOwnNonce({ profileIndex } = {}) {
  const kept = state.unlocked ? moonlightNonces.get(`${getNetworkKey()}|${getWalletId()}|${Number(profileIndex) || 0}`) : null;
  return { nonce: kept == null ? null : kept.toString() };
}

// What's told of a payment from Send before it's handed to the node, on every
// try: its send's ID, and its transaction's ID and nonce (waitingSends.js
// keeps them with the payment, so one handed over is looked up by them, never
// said not sent, whatever stops the wallet after). The hand-over waits for
// it, and a payment it can't be told of isn't handed over.
let handOverHook = null;
const NOT_KEPT_TEXT = "The payment couldn't be kept on this device before it went out, so nothing was sent.";

/**
 * Sets what's told of a payment from Send before it's handed to the node:
 * what's kept of it takes its transaction's ID and nonce then.
 * @param {((sent: { sendId: string, hash: string, nonce?: string }) => Promise<unknown> | unknown) | null} hook
 */
export function setHandOverHook(hook) {
  handOverHook = typeof hook === "function" ? hook : null;
}

async function tellHandOver(sendId, hash, nonce) {
  try {
    if (!handOverHook || !hash) throw new Error("No one to tell");
    await handOverHook({ sendId, hash, ...(nonce ? { nonce } : {}) });
  } catch {
    throw markSent(new Error(NOT_KEPT_TEXT), { sent: false });
  }
}

// A payment from Send can be called off until it's handed to the node
// (waitingSends.js): its gate, by its `sendId`, is settled here, where it's
// handed over, so called off and handed over can't both happen. "open" until
// then; "cancelled" refuses it before it goes; "handed-over" once the node was
// asked to broadcast it. The last few are kept: one called off before its
// next try came is refused when it comes.
const sendGates = new Map();
const SEND_GATES_KEPT = 64;
// A public payment from Send handed over without a clear answer, by its
// send's ID: the transaction made for it, as it is, to send again once should
// the node turn out never to have had it (resendSend), and the profile's key
// in the nonces kept. Gone with a lock; the last few kept.
const unclearSends = new Map();
const UNCLEAR_SENDS_KEPT = 16;

function setSendGate(sendId, now) {
  sendGates.delete(sendId);
  sendGates.set(sendId, now);
  while (sendGates.size > SEND_GATES_KEPT) sendGates.delete(sendGates.keys().next().value);
}

// A send `sendId` begins, or is tried again: refused when it was called off,
// and never handed over twice.
function openSendGate(sendId) {
  if (!sendId) return;
  const now = sendGates.get(sendId);
  if (now === "cancelled") throw markSent(new Error(SEND_CANCELLED_TEXT), { sent: false, cancelled: true });
  if (now === "handed-over") throw markSent(new Error("This payment was handed to the network already."), { sent: "unknown" });
  setSendGate(sendId, "open");
}

/**
 * Calls off the payment `sendId` from Send, unless it was handed to the node
 * already: whether it was called off. One whose try hasn't come yet is refused
 * when it does.
 * @param {{ sendId?: string }} params
 * @returns {{ cancelled: boolean }}
 */
export function cancelSend({ sendId } = {}) {
  const id = String(sendId ?? "");
  if (!id || sendGates.get(id) === "handed-over") return { cancelled: false };
  setSendGate(id, "cancelled");
  return { cancelled: true };
}

// w3sper 1.7 drops Rusk-Error-Code and can rewrite JSON in CallError.
// Use the same network and binary POST, once per step, with no feeder retry.
async function postTransaction(network, step, buffer) {
  const response = await fetch(new URL(`/on/transactions/${step}`, network.url), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: buffer,
  });
  if (response.ok) return response.body?.cancel();

  const code = response.headers.get("Rusk-Error-Code");
  if (code) void response.body?.cancel().catch(() => {});
  throw Object.assign(new Error(code ? "" : await response.text()), { code, status: response.status });
}

// Match w3sper Network.execute explicitly so the signed transaction, its
// gate and its receipt stay together. Retries reuse bytes, never a builder.
async function submit({ network, tx, sendId, nonceKey, profileIndex, account = "", nonce, persist, check }) {
  const generation = unlockGeneration;
  const assertCurrent = () => {
    check?.();
    if (!state.unlocked || generation !== unlockGeneration || (prePropagateFence && !prePropagateFence())) {
      throw new Error("Wallet locked");
    }
  };

  let built;
  let duplicate;
  let mayHaveReachedNode = false;
  let notifying = false;
  try {
    built = typeof tx.build === "function" ? await tx.build(network) : tx;
    const { buffer } = built;
    const hash = String(built.hash ?? "");
    assertCurrent();
    try {
      await postTransaction(network, "preverify", buffer);
    } catch (error) {
      if (error?.name === "TypeError" || error?.name === "AbortError") throw error;
      if (!alreadyKnown(error)) throw new Error(nodeRefusalText(error));
      // A retry already reached the node. Cancellation and local handover
      // failures can no longer establish non-delivery.
      mayHaveReachedNode = true;
      duplicate = error;
      if (sendId) setSendGate(sendId, "handed-over");
    }

    if (sendId) {
      notifying = true;
      handingOver.add(sendId);
      await tellHandOver(sendId, hash, String(built.nonce ?? ""));
    }
    if (typeof persist === "function") {
      assertCurrent();
      try {
        await persist({ hash, hex: bytesToHex(buffer), nonce: String(nonce ?? built.nonce ?? ""), account, profileIndex });
      } catch {
        throw new Error(NOT_KEPT_TEXT);
      }
    }

    if (duplicate) throw duplicate;

    // No await between the final ownership/cancellation checks and propagation.
    assertCurrent();
    if (sendId) {
      if (sendGates.get(sendId) === "cancelled") throw markSent(new Error(SEND_CANCELLED_TEXT), { cancelled: true });
      setSendGate(sendId, "handed-over");
    }
    mayHaveReachedNode = true;
    await postTransaction(network, "propagate", buffer);
    return built;
  } catch (error) {
    if (!mayHaveReachedNode) throw markSent(error, { sent: false });
    if (duplicate) error = duplicate;
    // Only an explicit node refusal proves it didn't go. A transport or
    // gateway error must retain the signed bytes and reserve the nonce.
    if (error?.name !== "TypeError" && error?.name !== "AbortError") {
      const refusal = isRefusal(error);
      error = new Error(propagationError(error));
      if (refusal) throw markSent(error, { sent: false });
    }
    const stillOpen = generation === unlockGeneration && state.unlocked;
    // A duplicate from an earlier unlock still pins its nonce in the caller,
    // but its signed bytes must not become available to the new session.
    if (sendId && nonceKey && built.nonce != null && (!duplicate || stillOpen)) keepUnclear(sendId, built, nonceKey);
    const said = markSent(error, { sent: "unknown", hash: String(built.hash ?? "") || undefined });
    if (stillOpen && nonceKey && !sendId) keepHandedOver(said, built, { nonce, account, profileIndex });
    throw said;
  } finally {
    if (notifying) handingOver.delete(sendId);
  }
}

// A public transaction handed over without a clear answer that nothing else
// follows, kept as it was signed (handedOverTx), with its nonce and account
// told in its error's data, for its record.
function keepHandedOver(error, built, { nonce, account, profileIndex }) {
  const hash = String(built?.hash ?? error?.data?.hash ?? "");
  if (!hash || !built?.buffer) return;
  handedOverTxs.delete(hash);
  handedOverTxs.set(hash, { hex: bytesToHex(built.buffer), nonce: nonce.toString(), account, profileIndex, walletId: getWalletId(), nodeUrl: String(engineConfig.nodeUrl ?? "") });
  while (handedOverTxs.size > HANDED_OVER_KEPT) handedOverTxs.delete(handedOverTxs.keys().next().value);
  markSent(error, { nonce: nonce.toString(), account });
}

/**
 * A public transaction handed over without a clear answer that nothing here
 * follows (anything but a payment from Send, which waitingSends.js follows),
 * as it was signed: its bytes, nonce, account and profile, for the wallet to
 * keep with its record, so that one the node never had can go out again as
 * it is (rebroadcastTx). Null where none is kept by that ID.
 * @param {{ hash?: string }} params
 * @returns {{ hex: string, nonce: string, account: string, profileIndex: number } | null}
 */
export function handedOverTx({ hash } = {}) {
  const kept = handedOverTxs.get(String(hash ?? ""));
  if (!kept || !state.unlocked || kept.walletId !== getWalletId()) return null;
  const { hex, nonce, account, profileIndex } = kept;
  return { hex, nonce, account, profileIndex };
}

/**
 * Sends again, as it was signed, a public transaction the node never had
 * after a hand-over with no clear answer (its record's Send it now): the
 * same ID and nonce, so it goes out once at most, whichever copy the node
 * takes. Only while the node has neither it nor another at its nonce, on the
 * network it was made for, from the wallet open now; checked by the node
 * first, as any send is. Fails as a send does, saying whether it went
 * (`data.sent`).
 * @param {{ hex?: string, hash?: string, nonce?: string, account?: string, profileIndex?: number, nodeUrl?: string, at?: number }} params
 * @returns {Promise<{ hash: string, nonce: string }>}
 */
export async function rebroadcastTx({ hex, hash, nonce, account, profileIndex, nodeUrl, at, unlockGeneration: expectedGen } = {}) {
  const id = String(hash ?? "");
  const refused = () => markSent(new Error("This send can't be sent again from here."), { sent: false });
  const generation = Number.isInteger(expectedGen) ? expectedGen : unlockGeneration;
  if (!state.unlocked || generation !== unlockGeneration || !id || !/^\d+$/.test(String(nonce ?? "")) || !account) throw refused();
  if (nodeUrl && nodeUrl !== String(engineConfig.nodeUrl ?? "")) {
    throw markSent(new Error("This send waits for the network it was made for."), { sent: false, unreachable: true });
  }
  // From the wallet open now, on the network chosen now, after each wait too:
  // locked, another wallet opened, or another network chosen as the node was
  // asked, nothing goes (Astra's: locked as the node answered, it still went).
  const wallet = getWalletId();
  const on = String(engineConfig.nodeUrl ?? "");
  const stillHere = () => {
    if (!state.unlocked || generation !== unlockGeneration || getWalletId() !== wallet || String(engineConfig.nodeUrl ?? "") !== on) throw refused();
  };
  // Where the node has it, or may: its nonce taken, as a send's is, the next
  // one made after it (Astra's: after a lock and an unlock the wallet knew no
  // nonce of its own, and made the next one at its nonce).
  const key = `${getNetworkKey()}|${wallet}|${Number(profileIndex) || 0}`;
  const its = BigInt(String(nonce));
  const { state: where } = await handedOverState(on, { hash: id, account, nonce, at });
  stillHere();
  if (where === "in") {
    pinNonceUpTo(key, its);
    syncMoonlightNonce(key);
    return { hash: id, nonce: String(nonce) };
  }
  if (where === "replaced") {
    throw markSent(new Error("Another transaction from this account took its place, so nothing was sent."), { sent: false, replaced: true });
  }
  if (where === "used") throw markSent(new Error("The network can't say yet whether it went. Try again in a moment."), { sent: false });
  if (where !== "absent") throw markSent(new Error("The network didn't answer. Nothing was sent."), { sent: false, unreachable: true });
  const bytes = hexToBytes(String(hex ?? ""));
  const network = await ensureNetwork();
  stillHere();
  try {
    await submit({ network, tx: { buffer: bytes, hash: id }, check: stillHere });
  } catch (error) {
    if (error?.data?.sent === false) throw error;
    // Handed over with no clear answer, it may be in the node's mempool: its
    // nonce taken, and looked up on the node before the next transaction of
    // the profile is made, as a send's is (settleUncertainNonce).
    recordUncertainNonce(key, { nonce: its, hash: id, nodeUrl: on });
    syncMoonlightNonce(key);
    throw markSent(error, { sent: "unknown", hash: id });
  }
  // The node has it now: its nonce is taken, whatever was uncertain of it.
  pinNonceUpTo(key, its);
  syncMoonlightNonce(key);
  handedOverTxs.delete(id);
  return { hash: id, nonce: String(nonce) };
}

function keepUnclear(sendId, built, nonceKey) {
  unclearSends.delete(sendId);
  unclearSends.set(sendId, { buffer: built.buffer, hash: String(built.hash ?? ""), nonce: BigInt(built.nonce), nonceKey, walletId: getWalletId(), nodeUrl: String(engineConfig.nodeUrl ?? "") });
  while (unclearSends.size > UNCLEAR_SENDS_KEPT) {
    const oldestKey = unclearSends.keys().next().value;
    const evicted = unclearSends.get(oldestKey);
    unclearSends.delete(oldestKey);
    if (evicted?.hash) {
      recordUncertainNonce(evicted.nonceKey, { nonce: evicted.nonce, hash: evicted.hash, nodeUrl: evicted.nodeUrl });
    } else if (evicted) {
      pinNonceUpTo(evicted.nonceKey, evicted.nonce);
    }
  }
}

/**
 * Sends a public payment from Send again, the very transaction its try
 * handed to the node without a clear answer, which the node turned out never
 * to have had (waitingSends.js): the same ID and nonce, so it goes out once
 * at most, whichever copy the node takes. Checked by the node first, as any
 * send is. Fails as a send does, saying whether it went (`data.sent`), and
 * with `data.gone` where there's nothing of it here to send again, as after
 * a lock.
 * @param {{ sendId?: string }} params
 * @returns {Promise<{ hash: string, nonce: bigint }>}
 */
export async function resendSend({ sendId } = {}) {
  const id = String(sendId ?? "");
  const kept = unclearSends.get(id);
  if (!kept || !state.unlocked || kept.walletId !== getWalletId()) {
    throw markSent(new Error("This payment can't be sent again from here."), { sent: false, gone: true });
  }
  // Made for the network chosen then: never handed to another chain, it waits
  // till that one's chosen again, as for a network out of reach.
  if (kept.nodeUrl && kept.nodeUrl !== String(engineConfig.nodeUrl ?? "")) {
    throw markSent(new Error("This payment waits for the network it was made for."), { sent: false, unreachable: true });
  }
  const network = await ensureNetwork();
  await submit({ network, tx: kept, sendId: id });
  unclearSends.delete(id);
  pinNonceUpTo(kept.nonceKey, kept.nonce);
  syncMoonlightNonce(kept.nonceKey);
  return { hash: kept.hash, nonce: kept.nonce };
}

/**
 * A public payment from Send handed over without a clear answer that the node
 * never had, and that won't be sent again (waitingSends.js): what's kept of
 * it goes, and its nonce is free for the next transaction where none came
 * after it.
 * @param {{ sendId?: string }} params
 * @returns {{ forgotten: boolean }}
 */
export function forgetHandedOver({ sendId } = {}) {
  const id = String(sendId ?? "");
  const kept = unclearSends.get(id);
  if (!kept) return { forgotten: false };
  unclearSends.delete(id);
  const bucket = uncertainNonces.get(kept.nonceKey);
  const entry = bucket?.get(kept.nonce);
  if (entry && kept.hash) {
    entry.hashes.delete(kept.hash);
    if (!entry.hashes.size) {
      bucket.delete(kept.nonce);
      if (!bucket.size) uncertainNonces.delete(kept.nonceKey);
    }
  }
  syncMoonlightNonce(kept.nonceKey);
  return { forgotten: true };
}

/**
 * The chain ID to sign for: the one this node is fixed to (nodeNetwork.js),
 * asked of the node again first. A node that says another, or a chain that
 * must be known and isn't, signs nothing, and says why. A node that doesn't
 * answer changes nothing: what's signed carries the fixed chain ID anyway.
 * @param {{ required?: boolean }} [opts] - `required`: what's signed carries it
 * @returns {Promise<number | null>}
 */
async function assertNodeChain({ required = true } = {}) {
  const nodeUrl = engineConfig.nodeUrl;
  const pinned = nodeChainId();
  if (pinned !== null) {
    const refusal = chainRefusal(nodeUrl, pinned, await askNodeChainId(nodeUrl));
    if (refusal) throw Object.assign(new Error(refusal), { code: ERROR_CODES.UNAUTHORIZED });
  } else if (required) {
    throw Object.assign(new Error(chainRefusal(nodeUrl, null, null)), { code: ERROR_CODES.UNAUTHORIZED });
  }
  return pinned;
}

function patchNetworkEndpoints(network) {
  try {
    if (!network || typeof network !== "object") return;

    const nodeBase = String(engineConfig.nodeUrl || "").trim();
    const proverBase = String(engineConfig.proverUrl || "").trim() || nodeBase;
    if (!proverBase) return;

    const mkProveUrl = (base) => {
      try {
        return new URL("/on/prover/prove", base).toString();
      } catch {
        return "";
      }
    };

    const primary = mkProveUrl(proverBase);
    if (!primary) return;

    const fallback = nodeBase && proverBase !== nodeBase ? mkProveUrl(nodeBase) : "";
    const proveUrls = [primary, fallback].filter(Boolean);
    const proveKey = proveUrls.join("|");

    // Avoid re-patching if nothing changed.
    if (network.__duskPatchedEndpoints && network.__duskProveKey === proveKey) {
      return;
    }

    const PROVE_TIMEOUT_MS = 180_000;
    const MAX_RETRIES = 1;

    const hostOf = (u) => {
      try {
        return new URL(u).host;
      } catch {
        return String(u);
      }
    };

    const hint = () => "Shielded transactions need a prover. Check Settings → Prover URL.";

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function doProve(url, circuits) {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), PROVE_TIMEOUT_MS);

      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: circuits,
          signal: controller.signal,
        });

        if (!res.ok) {
          let detail = "";
          try {
            detail = String(await res.text()).trim();
          } catch {
            detail = "";
          }
          if (detail && detail.length > 280) detail = detail.slice(0, 280) + "…";

          const err = new Error(
            `Prover error (${res.status}) from ${hostOf(url)}${detail ? `: ${detail}` : ""}`
          );
          err.__duskHttpStatus = res.status;
          throw err;
        }

        return await res.arrayBuffer();
      } finally {
        clearTimeout(t);
      }
    }

    function shouldRetry(e) {
      const st = e && typeof e === "object" ? e.__duskHttpStatus : 0;
      if (typeof st === "number" && st >= 500) return true;
      const name = e?.name;
      if (name === "AbortError") return true;
      // Network errors are usually surfaced as TypeError in browsers.
      if (name === "TypeError") return true;
      return false;
    }

    // Override prove() so Phoenix/shielded tx building hits the prover host.
    // If the prover host is flaky, we retry once and then fall back to node URL.
    network.prove = async (circuits) => {
      let lastErr = null;

      for (let i = 0; i < proveUrls.length; i++) {
        const url = proveUrls[i];

        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          try {
            return await doProve(url, circuits);
          } catch (e) {
            lastErr = e;

            // Retry once on transient errors (timeouts, network, 5xx)
            if (attempt < MAX_RETRIES && shouldRetry(e)) {
              await sleep(300 + Math.random() * 350);
              continue;
            }
            break;
          }
        }
      }

      const primaryHost = hostOf(primary);
      // The prover out of reach, in its own words: marked so (`data.unreachable`),
      // as a send waits for the network on it (sendOutcome.js).
      const outOfReach = (text) => Object.assign(new Error(text), { data: { unreachable: true } });

      if (lastErr?.name === "AbortError") {
        throw outOfReach(`Prover timed out after ${Math.round(PROVE_TIMEOUT_MS / 1000)}s (${primaryHost}). ${hint()}`);
      }

      if (lastErr?.name === "TypeError" || /failed to fetch/i.test(String(lastErr?.message ?? ""))) {
        throw outOfReach(`Could not reach prover (${primaryHost}). The prover may be down or dropped the connection. ${hint()}`);
      }

      // Preserve useful HTTP errors produced by doProve()
      if (
        lastErr &&
        typeof lastErr?.message === "string" &&
        lastErr.message.startsWith("Prover error")
      ) {
        throw lastErr;
      }

      throw new Error(`Prover request failed (${primaryHost}). ${hint()}`);
    };

    network.__duskProveKey = proveKey;
    network.__duskPatchedEndpoints = true;
  } catch {
    // Never block normal wallet operation if patching fails.
  }
}

function formatWsError(err, nodeUrl) {
  const name = err?.name || "Error";
  const msg = err?.message;

  // Try to extract target websocket info
  const t = err?.target;
  const wsUrl = typeof t?.url === "string" ? t.url : null;
  const rs = typeof t?.readyState === "number" ? t.readyState : null;

  if (typeof msg === "string" && msg.length) {
    return `${name}: ${msg}`;
  }

  if (wsUrl) {
    return `WebSocket connection failed to ${wsUrl} (readyState=${rs ?? "?"})`;
  }

  // Last resort
  return `Failed to connect to node ${nodeUrl} (unknown websocket error)`;
}

export async function getPublicBalance(params = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  await ensureNetwork();
  const profileIndex = resolveProfileIndex(params.profileIndex);
  const profile = await ensureProfileIndex(profileIndex);
  await assertApprovalContext(params, profileIndex);
  return await publicBalanceOf(profile);
}

export async function getMinimumStake() {
  if (!state.unlocked) throw new Error("Wallet locked");
  await ensureNetwork();
  // Protocol-driver backed; returned in Lux as bigint.
  return await state.bookkeeper.minimumStake;
}

export async function getStakeInfo({ profileIndex } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  await ensureNetwork();
  const idx = resolveProfileIndex(profileIndex);
  const profile = await ensureProfileIndex(idx);
  return await withTimeout(
    state.bookkeeper.stakeInfo(profile.account),
    12_000,
    "Stake request timed out"
  );
}

function accountOwnerString(owner) {
  if (owner && typeof owner === "object" && "Account" in owner) {
    return String(owner.Account);
  }
  return "";
}

function contractOwnerString(owner) {
  if (owner && typeof owner === "object" && "Contract" in owner) {
    return String(owner.Contract);
  }
  return "";
}

function localOwnerProfileIndex(ownerAccount) {
  const account = String(ownerAccount ?? "");
  if (!account) return null;
  const idx = getLoadedProfiles().findIndex((p) => p?.account?.toString?.() === account);
  return idx >= 0 ? idx : null;
}

function classifyStakeOwner({ hasStake, account, keys }) {
  const owner = keys && !keys.__error ? keys.owner : null;
  const ownerAccount = accountOwnerString(owner);
  const ownerContract = contractOwnerString(owner);
  const ownerProfileIndex = ownerAccount ? localOwnerProfileIndex(ownerAccount) : null;

  let ownerKind = hasStake ? "unknown" : "none";
  let manageable = true;
  let reason = "";

  if (!hasStake) {
    ownerKind = "none";
    manageable = true;
    reason = "No existing stake. The selected profile will be the owner unless another local profile is selected.";
  } else if (ownerContract) {
    ownerKind = "contract";
    manageable = false;
    reason = "Contract-owned stake. View only.";
  } else if (ownerAccount && ownerAccount === account) {
    ownerKind = "self";
    manageable = true;
    reason = "Stake is owned by this profile.";
  } else if (ownerAccount && ownerProfileIndex !== null) {
    ownerKind = "local";
    manageable = true;
    reason = `Stake is owned by local Profile ${ownerProfileIndex + 1}.`;
  } else if (ownerAccount) {
    ownerKind = "missing";
    manageable = false;
    reason = "Owner key not found in this wallet.";
  } else if (keys?.__error) {
    ownerKind = "unknown";
    manageable = false;
    reason = keys.__error;
  } else {
    ownerKind = "unknown";
    manageable = false;
    reason = "Stake owner unavailable.";
  }

  return {
    ownerKind,
    ownerAccount: ownerAccount || null,
    ownerContract: ownerContract || null,
    ownerProfileIndex,
    manageable,
    reason,
  };
}

async function loadStakePosition(profile, profileIndex) {
  const account = profile.account.toString();
  const [info, keys, balance] = await Promise.all([
    withTimeout(
      state.bookkeeper.stakeInfo(profile.account),
      12_000,
      "Stake request timed out"
    ).catch((error) => ({ __error: error?.message ?? String(error) })),
    withTimeout(
      state.bookkeeper.stakeKeys(profile.account),
      12_000,
      "Stake owner request timed out"
    ).catch((error) => ({ __error: error?.message ?? String(error) })),
    withTimeout(publicBalanceOf(profile), 12_000, "Stake profile balance request timed out").catch((error) => ({
      __error: error?.message ?? String(error),
    })),
  ]);
  const safeInfo = info?.__error ? null : info;
  const safeBalance = balance?.__error ? null : balance;
  const hasStake = Boolean(safeInfo?.amount);
  const ownerState = classifyStakeOwner({ hasStake, account, keys });

  return {
    profileIndex,
    account,
    // Whether the stake itself was read: not where its request failed or
    // timed out, which leaves no stake to tell from none.
    infoRead: !info?.__error,
    publicBalance: safeBalance
      ? {
          nonce: safeBalance.nonce?.toString?.() ?? String(safeBalance.nonce ?? 0),
          value: safeBalance.value?.toString?.() ?? String(safeBalance.value ?? 0),
        }
      : null,
    hasStake,
    info: serializeStakeInfo(safeInfo),
    keys: keys && !keys.__error ? keys : null,
    ...ownerState,
  };
}

export async function getStakeOwnerStatus({ profileIndex } = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  await ensureNetwork();
  const idx = resolveProfileIndex(profileIndex);
  const profile = await ensureProfileIndex(idx);
  const selected = await loadStakePosition(profile, idx);
  const positions = await Promise.all(
    getLoadedProfiles().map((p, i) => (i === idx ? selected : loadStakePosition(p, i)))
  );
  const relatedStakes = positions.filter((pos) =>
    pos.hasStake && (pos.profileIndex === idx || pos.ownerProfileIndex === idx)
  );

  return {
    profileIndex: idx,
    account: selected.account,
    hasStake: selected.hasStake,
    // Every profile's stake read, as the stakes it owns are found among them
    // (round 40's second review: another profile's that failed went from
    // relatedStakes, said read all the same).
    infoRead: positions.every((pos) => pos.infoRead !== false),
    info: selected.info,
    keys: selected.keys,
    ownerKind: selected.ownerKind,
    ownerAccount: selected.ownerAccount,
    ownerContract: selected.ownerContract,
    ownerProfileIndex: selected.ownerProfileIndex,
    manageable: selected.manageable,
    reason: selected.reason,
    relatedStakes,
    profiles: getLoadedProfiles().map((p, i) => ({
      profileIndex: i,
      account: p.account.toString(),
      publicBalance: positions[i]?.publicBalance ?? null,
    })),
  };
}

function functionName(params) {
  const fnName = String(params?.fnName ?? "").trim();
  if (!fnName) throw new Error("fnName is required");
  return fnName;
}

/**
 * Encode a call of a token's, as that token reads it (tokenDriverKey).
 *
 * @param {{ contractId?: any, driver?: any, fnName: string, args?: any }} params
 * @returns {Promise<Uint8Array>}
 */
export async function encodeDrc20Input(params = {}) {
  const fnName = functionName(params);
  if (!state.unlocked) throw new Error("Wallet locked");
  const driverKey = await tokenDriverKey(params, await ensureNetwork()).catch(() => {
    throw new Error("Couldn't read this token, so nothing was sent. Try again.");
  });
  return encodeDrc20Call(driverKey, await getDriver(driverKey), fnName, params?.args);
}

/**
 * Read a DRC20 call's arguments, as its approval shows them, with every token
 * driver: the DRC20 standard's, older tokens' and Sozu's stDUSK
 * (drc20Calls.js).
 *
 * @param {{ fnName: string, fnArgs: any }} params
 * @returns {Promise<import("./drc20Calls.js").Drc20Call | { unread: true } | null>}
 */
export async function decodeDrc20Input(params = {}) {
  const fnName = functionName(params);
  const bytes = toBytes(params?.fnArgs);
  const keys = [DRIVER_KEYS.DRC20_STANDARD, DRIVER_KEYS.DRC20, DRIVER_KEYS.SOZU_STAKED_DUSK];
  const drivers = Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await getDriver(key)])));
  return readDrc20Call(drivers, fnName, bytes);
}

/**
 * Encode a DRC721 contract input using the canonical DRC721 data-driver.
 *
 * @param {{ fnName: string, args?: any }} params
 * @returns {Promise<Uint8Array>}
 */
export async function encodeDrc721Input(params = {}) {
  const fnName = functionName(params);
  const driver = await getDriver(DRIVER_KEYS.DRC721);
  const json = params?.args === undefined || params?.args === null ? "null" : jsonWithBigInts(params.args);
  return driver.encodeInputFn(fnName, json);
}

/**
 * Decode DRC721 contract input args using the canonical DRC721 data-driver.
 *
 * @param {{ fnName: string, fnArgs: any }} params
 * @returns {Promise<any>}
 */
export async function decodeDrc721Input(params = {}) {
  const fnName = functionName(params);
  const bytes = toBytes(params?.fnArgs);
  const driver = await getDriver(DRIVER_KEYS.DRC721);
  return driver.decodeInputFn(fnName, bytes);
}

/**
 * @param {{ contractId: any }} params
 * @returns {Promise<{ name: string, symbol: string, decimals: number }>}
 */
export async function getDrc20Metadata(params = {}) {
  const c = await tokenContract(params, normalizeTokenDriver(params?.driver));
  const [name, symbol, decimals] = await Promise.all([
    c.call.name(),
    c.call.symbol(),
    c.call.decimals(),
  ]);

  return Object.freeze({
    name: String(name ?? ""),
    symbol: String(symbol ?? ""),
    decimals: Number(decimals ?? 0) || 0,
  });
}

// A balance's argument, as each token driver reads an account.
const BALANCE_ARGS = {
  [DRIVER_KEYS.DRC20_STANDARD]: (account) => ({ account: { Moonlight: account } }),
  [DRIVER_KEYS.DRC20]: (account) => ({ account: { External: account } }),
  [DRIVER_KEYS.SOZU_STAKED_DUSK]: (account) => account,
};

async function askTokenBalance(key, contractIdBytes, network, args) {
  const driver = await getDriver(key);
  const c = new Contract({ contractId: contractIdBytes, driver, network });
  // Every token driver gives a u64 answer as a string, exactly.
  return String((await c.call.balance_of(args)) ?? "0");
}

// Which driver each token takes, by node and contract, once it has said.
const tokenDrivers = new Map();

// A contract no token holds for: the older driver's balance call for it is a
// call the standard's can't read, since 0xff falls where it wants a principal's kind.
const OLDER_FORM_ONLY = "ff".repeat(32);

// The driver a token takes, which the token itself says: nothing kept does,
// and tokens saved earlier have no note of it. Each is asked what only it can
// answer. The standard's contract principal: an older token's call is longer,
// and Sozu's stDUSK, which takes the standard's account too, refuses it. Then
// the older form, as above, since the node gives no reason for a refusal and a
// standard token's could be a passing error. A connection that failed says
// nothing (as Chrome makes of an extension's request to a URL that keeps giving
// 500s), and neither does a contract taking neither.
async function tokenDriverOf(contractIdBytes, network) {
  const place = `${engineConfig.nodeUrl}|${bytesToHex(contractIdBytes)}`;
  const known = tokenDrivers.get(place);
  if (known) return known;
  let key = DRIVER_KEYS.DRC20_STANDARD;
  try {
    await askTokenBalance(key, contractIdBytes, network, { account: { Contract: bytesToHex(contractIdBytes) } });
  } catch (error) {
    if (error instanceof TypeError) throw error;
    key = DRIVER_KEYS.DRC20;
    await askTokenBalance(key, contractIdBytes, network, { account: { Contract: OLDER_FORM_ONLY } });
  }
  tokenDrivers.set(place, key);
  return key;
}

// The driver a call of this token's is written with, or its balance read: a
// note of Sozu's stDUSK, else what the token says.
async function tokenDriverKey(params, network) {
  const noted = normalizeTokenDriver(params?.driver);
  if (noted === DRIVER_KEYS.SOZU_STAKED_DUSK) return noted;
  return tokenDriverOf(toContractIdBytes(params?.contractId), network);
}

/**
 * @param {{ contractId: any, driver?: any, profileIndex?: number }} params
 * @returns {Promise<string>} u64 decimal string
 */
export async function getDrc20Balance(params = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const contractIdBytes = toContractIdBytes(params?.contractId);

  const idx = resolveProfileIndex(params?.profileIndex);
  const profile = await ensureProfileIndex(idx);

  const network = await ensureNetwork();
  const driverKey = normalizeTokenDriver(params?.driver);
  return await sharedRead(`drc20|${bytesToHex(contractIdBytes)}|${driverKey}|${profile.account}`, async () => {
    const key = await tokenDriverKey(params, network);
    return askTokenBalance(key, contractIdBytes, network, BALANCE_ARGS[key](profile.account.toString()));
  });
}

/**
 * @param {{ contractId: any }} params
 * @returns {Promise<{ name: string, symbol: string, baseUri: string }>}
 */
export async function getDrc721Metadata(params = {}) {
  const c = await tokenContract(params, DRIVER_KEYS.DRC721);
  const [name, symbol, baseUri] = await Promise.all([
    c.call.name(),
    c.call.symbol(),
    c.call.base_uri(),
  ]);

  return Object.freeze({
    name: String(name ?? ""),
    symbol: String(symbol ?? ""),
    baseUri: String(baseUri ?? ""),
  });
}

async function tokenContract(params, key) {
  if (!state.unlocked) throw new Error("Wallet locked");
  const contractId = toContractIdBytes(params?.contractId);
  const network = await ensureNetwork();
  return new Contract({ contractId, network, driver: await getDriver(key) });
}

async function readNft(params, method) {
  const token_id = String(params?.tokenId ?? "").trim();
  if (!token_id) throw new Error("tokenId is required");
  const c = await tokenContract(params, DRIVER_KEYS.DRC721);
  return c.call[method]({ token_id });
}

export const getDrc721OwnerOf = (params) => readNft(params, "owner_of");

export async function getDrc721TokenUri(params) {
  const out = await readNft(params, "token_uri");
  return String(out ?? "");
}

// The node's chain ID, which names its network: as the wallet's settings keep
// it, handed over with the engine's config; a network's own node's otherwise.
const nodeChainId = () => chainIdForNode(engineConfig.nodeUrl);

// Sozu's contracts are read through Multicall for Dusk: one query a refresh
// (readSozuStatus), with one batcher per node and its network's multicall.
let sozuReads = null;

function readSozu(contractId, fnName, args) {
  const nodeUrl = String(engineConfig.nodeUrl || "");
  const multicallId = networkOf(nodeChainId())?.contracts.multicall ?? null;
  if (sozuReads?.nodeUrl !== nodeUrl || sozuReads.multicallId !== multicallId) {
    sozuReads = { nodeUrl, multicallId, read: createContractReads({ nodeUrl, multicallId }) };
  }
  return withTimeout(sozuReads.read(contractId, fnName, args), 8_000, "Timed out reading Sozu").catch((e) => {
    throw e?.message ? e : new Error("Failed to read Sozu");
  });
}

const ratioJson = (rate) => ({ numerator: rate.numerator.toString(), denominator: rate.denominator.toString() });

/**
 * What the profile has with Sozu, with what its staking screens need: the
 * contracts the hub names, the pool's rate, the profile's balances there,
 * Sozu's fees and its two switches, and the public balance that pays. Lux
 * as strings; a figure that couldn't be read is null, and `reason` says why.
 */
export async function getSozuStatus(params = {}) {
  if (!state.unlocked) throw new Error("Wallet locked");
  await ensureNetwork();
  const idx = resolveProfileIndex(params?.profileIndex);
  const profile = await ensureProfileIndex(idx);
  const fresh = Boolean(params?.fresh);
  return await sharedRead(`sozu|${idx}|${profile.account}`, () => readSozuOf(idx, profile, { fresh }), {
    fresh,
    // Only cache configured Sozu status when every live field succeeded cleanly,
    // so partial/failed reads never block immediate retries after recovery.
    cache: (value) =>
      !value?.configured ||
      (!value.reason &&
        value.pool != null &&
        value.position != null &&
        value.fees != null &&
        value.features != null &&
        value.publicBalance != null),
  });
}

// What getSozuStatus reads for one profile: the pool, its position and fees,
// and the profile's public balance.
async function readSozuOf(idx, profile, { fresh = false } = {}) {
  const chainId = nodeChainId();
  const networkKey = networkKeyOf(chainId, engineConfig.nodeUrl);
  const sozu = networkOf(chainId)?.sozu ?? null;

  if (!sozu) {
    return Object.freeze({
      networkKey,
      configured: false,
      source: "unavailable",
      reason: "Sozu liquid staking is not configured for this network.",
    });
  }
  const { pool: poolId, stDusk, substrate } = sozu.fallbacks;
  const fallbackContracts = { hub: sozu.hub, pool: poolId, substrate, "staked-dusk": stDusk };

  const balanceRead = withTimeout(publicBalanceOf(profile, { fresh }), 8_000, "Timed out reading Sozu funding balance").catch(() => null);

  let read = null;
  let reason = "";
  try {
    // The pool and its stDUSK token take the account alike in `balance_of`:
    // app-core's codec writes it once for both (dataDrivers.conformance.test.js).
    read = await readSozuStatus({ read: readSozu, contracts: sozu, account: profile.account.toString() });
    reason = read.error;
  } catch (e) {
    reason = e?.message || String(e || "Failed to read Sozu");
  }
  const balance = await balanceRead;
  const { contracts, pool, position, fees, flags } = read ?? {};
  // Both balances, or neither: what the views show the profile has.
  const both = position && position.balance !== null && position.stDusk !== null;

  return Object.freeze({
    networkKey,
    configured: true,
    source: read?.source ?? "fallback",
    contracts: contracts
      ? { hub: contracts.hub, pool: contracts.pool, substrate: contracts.substrate, "staked-dusk": contracts.stDusk }
      : fallbackContracts,
    reason,
    pool: pool ? parseSozuPoolState({ totalStakeLux: pool.stake, tokenTotalSupply: pool.supply }) : null,
    position: both
      ? { poolBalanceLux: position.balance.toString(), stDuskBalanceLux: position.stDusk.toString() }
      : null,
    fees: fees ? { deposit: ratioJson(fees.deposit), reward: ratioJson(fees.reward) } : null,
    features: flags ?? null,
    profileIndex: idx,
    account: profile.account.toString(),
    publicBalance: balance
      ? {
          nonce: balance.nonce?.toString?.() ?? String(balance.nonce ?? 0),
          value: balance.value?.toString?.() ?? String(balance.value ?? 0),
        }
      : null,
  });
}

/**
 * Fetch current gas price stats from the Rusk node's mempool.
 * @param {Object} [opts]
 * @param {number} [opts.maxTransactions=100] - Max mempool txs to sample.
 * @returns {Promise<{average: string, max: string, median: string, min: string}>}
 *          All values are stringified u64 (Lux, i.e. 1e-9 DUSK).
 *          Returns { average: "1", max: "1", median: "1", min: "1" } when mempool is empty.
 */
export async function getGasPrice({ maxTransactions } = {}) {
  await ensureNetwork();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    // Rusk endpoint: POST /on/blocks/gas-price, with a body "<max_transactions>"
    // for the stats of that many of the best-paying, and without one, as the
    // web wallet asks it (w3sper's blocks.gasPrice), of every transaction the
    // node holds: the median both wallets' default price follows.
    const n = Number(maxTransactions);
    const res = await state.network.blocks.call["gas-price"](Number.isFinite(n) && n > 0 ? String(Math.floor(n)) : undefined, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const data = await res.json();
    // Rusk returns { average: u64, max: u64, median: u64, min: u64 }
    return {
      average: String(data.average ?? 1),
      max: String(data.max ?? 1),
      median: String(data.median ?? 1),
      min: String(data.min ?? 1),
    };
  } catch (e) {
    if (e?.name === "AbortError") {
      throw new Error("Gas price request timed out");
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}

// The node that said it has no fee summary, and till when it isn't asked again.
const NO_FEE_SUMMARY_MS = 10 * 60_000;
let noFeeSummary = { url: "", until: 0 };

// Keep the same network and timeout across the summary and the legacy fallback.
async function getMempoolGas() {
  const network = await ensureNetwork();
  const url = String(network.url);
  const asked = noFeeSummary.url !== url || Date.now() >= noFeeSummary.until;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const { signal } = controller;

  try {
    let response;
    try {
      if (asked) response = await fetch(new URL("/on/node/fee-summary", url), { method: "POST", signal });
    } catch (error) {
      // A legacy proxy's 501 without CORS headers looks like a network failure.
      if (error?.name !== "TypeError" || signal.aborted) throw error;
    }
    if (response?.ok) return { summary: feeSummaryStats(await response.text()) };
    await response?.body?.cancel();
    if (response && ![404, 405, 501].includes(response.status)) throw new Error("Fee summary unavailable");
    if (response) noFeeSummary = { url, until: Date.now() + NO_FEE_SUMMARY_MS };

    const { mempoolTxs } = await network.query("mempoolTxs { gasPrice gasLimit }", { signal });
    if (!Array.isArray(mempoolTxs)) throw new Error("The node didn't list its mempool");
    return { mempool: mempoolTxs.map((tx) => ({ gasPrice: String(tx?.gasPrice ?? ""), gasLimit: String(tx?.gasLimit ?? "") })) };
  } catch (e) {
    if (e?.name === "AbortError") {
      throw new Error("Gas price request timed out");
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}

// --- Cached gas price ---
// Cache gas prices to avoid hammering the node on every tx.
const gasPriceCache = {
  data: null,
  nodeUrl: "",
  fetchedAt: 0,
};
const GAS_PRICE_CACHE_TTL_MS = 30_000; // 30 seconds

/**
 * Eligible demand or the legacy mempool page for the
 * default gas price of every transaction the wallet makes or a site asks for:
 * read as a Review opens and kept 30 seconds, so the Review and its Confirm
 * agree. Where the node can't say, what was read last, else nothing (`{}`),
 * and the default is the network's minimum.
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.forceRefresh=false] - Bypass cache and fetch fresh data.
 * @returns {Promise<{ summary?: ReturnType<typeof feeSummaryStats>, mempool?: Array<{ gasPrice: string, gasLimit: string }> }>}
 */
export async function getCachedGasPrice({ forceRefresh = false } = {}) {
  const nodeUrl = String(engineConfig.nodeUrl || "").trim();
  const now = Date.now();

  // Return cached if still fresh and same node
  if (
    !forceRefresh &&
    gasPriceCache.data &&
    gasPriceCache.nodeUrl === nodeUrl &&
    now - gasPriceCache.fetchedAt < GAS_PRICE_CACHE_TTL_MS
  ) {
    return gasPriceCache.data;
  }

  try {
    const data = await getMempoolGas();
    gasPriceCache.data = data;
    gasPriceCache.nodeUrl = nodeUrl;
    gasPriceCache.fetchedAt = now;
    return data;
  } catch {
    // On error, what was read last from this node, else nothing: the minimum.
    if (gasPriceCache.data && gasPriceCache.nodeUrl === nodeUrl) return gasPriceCache.data;
    return {};
  }
}

// ---------------------------------------------------------------------------
// Shielded
// ---------------------------------------------------------------------------

function setShieldedStatus(patch = {}) {
  state.shielded.status = {
    ...state.shielded.status,
    ...patch,
    updatedAt: Date.now(),
  };
  return state.shielded.status;
}

// How the wallet's pages are told: over the extension's messages, unless the host has its own way (localBus.js).
let tellPages = (message) => runtimeSendMessage(message, { allowLastError: true }).catch(() => {});

/** @param {(message: object) => void} hook */
export function setShieldedStatusHook(hook) {
  tellPages = hook;
}

function broadcastShieldedStatus(reason = "") {
  // Best-effort UI push for the wallet's pages (popup/full view).
  try {
    tellPages({
      type: "DUSK_UI_SHIELDED_STATUS",
      reason,
      status: getShieldedStatus(),
      walletId: getWalletId(),
      networkKey: getNetworkKey(),
      profileIndex: getSelectedProfileIndex(),
    });
  } catch {
    // ignore
  }
}

function toU8(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  // last resort
  try {
    return new Uint8Array(val);
  } catch {
    return new Uint8Array();
  }
}

function normalizeNullifierList(list) {
  const out = [];
  for (const v of list || []) {
    const u = toU8(v);
    if (u && u.length) out.push(u);
  }
  return out;
}

/**
 * Reconcile spent/unspent state for cached shielded notes.
 *
 * This is separate from note scanning:
 * - note scanning discovers owned notes
 * - spent reconciliation checks which cached nullifiers are now spent on chain
 *   (and can also "unspend" on reorg).
 */
async function reconcileSpentNotes(syncer, { netKey, walletId, profileIndex, signal, expectedEpoch, expectedWalletEpoch }) {
  const idx = Number(profileIndex) || 0;
  const unspent = await getUnspentNullifiers(netKey, walletId, idx);
  signal.throwIfAborted();
  if (unspent.length) {
    const spent = normalizeNullifierList(await syncer.spent(unspent));
    assertShieldedWriteAllowed();
    await markNullifiersSpent(netKey, walletId, idx, spent, signal, expectedEpoch, expectedWalletEpoch);
  }

  const spentCached = await getSpentNullifiers(netKey, walletId, idx);
  signal.throwIfAborted();
  if (spentCached.length) {
    const stillSpent = normalizeNullifierList(await syncer.spent(spentCached));
    signal.throwIfAborted();
    const stillSet = new Set(stillSpent.map((u8) => bytesToHex(u8)));
    const toRestore = spentCached.filter((n) => !stillSet.has(bytesToHex(n)));
    assertShieldedWriteAllowed();
    await unspendNullifiers(netKey, walletId, idx, toRestore, signal, expectedEpoch, expectedWalletEpoch);
  }
}

export function getShieldedStatus() {
  // Return a plain clone so callers can't mutate engine state.
  return { ...state.shielded.status };
}

async function ensureShieldedMetaForIndex(profileIndex) {
  const epoch = state.shielded.epoch;
  const netKey = getNetworkKey();
  const walletId = getWalletId();
  if (!walletId) throw new Error("No walletId (wallet locked?)");
  if (shieldedWriteFence && !shieldedWriteFence()) throw new Error("Wallet locked");
  const profile = getCurrentProfile();
  const isCurrent = () =>
    state.unlocked &&
    (!shieldedWriteFence || shieldedWriteFence()) &&
    getWalletId() === walletId &&
    getNetworkKey() === netKey &&
    getLoadedProfiles()[getSelectedProfileIndex()] === profile;
  const idx = resolveProfileIndex(profileIndex);
  let meta;
  try {
    const [storeEpoch, walletEpoch] = await Promise.all([getShieldedEpoch(), getWalletShieldedEpoch(walletId)]);
    if (!isCurrent()) throw new Error("Wallet locked");
    meta = await ensureShieldedMeta(netKey, walletId, idx, {
      checkpointBookmark: 0n,
      checkpointBlock: 0n,
      cursorBookmark: 0n,
      cursorBlock: 0n,
    }, storeEpoch, walletEpoch);
  } catch (err) {
    // Surface current meta failures without republishing an invalidated session.
    if (!isCurrent() || epoch !== state.shielded.epoch) throw err;
    setShieldedStatus({
      state: "error",
      lastError: err?.message ?? String(err),
    });
    throw err;
  }

  const cursor = metaCursor(meta);
  let n = 0;
  try {
    n = await countNotes(netKey, walletId, idx);
  } catch {
    n = 0;
  }

  if (!isCurrent()) throw new Error("Shielded metadata read was superseded");
  if (epoch === state.shielded.epoch && idx === getSelectedProfileIndex()) {
    setShieldedStatus({
      cursorBookmark: cursor.bookmark.toString(),
      cursorBlock: cursor.block.toString(),
      notes: n,
    });
  }

  return meta;
}

async function ensureShieldedMetaForCurrent() {
  return await ensureShieldedMetaForIndex(getSelectedProfileIndex());
}

export async function setShieldedCheckpointNow({ profileIndex = 0 } = {}) {
  if (!state.unlocked || (shieldedWriteFence && !shieldedWriteFence())) throw new Error("Wallet locked");
  invalidateShieldedSync();
  const controller = new AbortController();
  state.shielded.controller = controller;
  const { signal } = controller;
  const epoch = state.shielded.epoch;
  const netKey = getNetworkKey();
  const walletId = getWalletId();
  const idx = resolveProfileIndex(profileIndex);
  state.shielded.starting = true;
  try {
    const [storeEpoch, walletEpoch] = await Promise.all([getShieldedEpoch(), getWalletShieldedEpoch(walletId)]);
    const network = await ensureNetwork();
    signal.throwIfAborted();
    const block = toBigIntLike(await network.blockHeight);
    if (block === null || block < 0n) throw new Error("Cannot read chain height");
    const anchorHash = await readBlockHash(network, block);
    const bookmark = await readTransferContractBookmark(network);
    if (typeof bookmark !== "bigint" || bookmark < 0n) throw new Error("Cannot read note-tree size");
    if (toBigIntLike(await network.blockHeight) !== block || await readBlockHash(network, block) !== anchorHash) {
      throw new Error("Chain changed while creating checkpoint; retry");
    }
    signal.throwIfAborted();
    assertShieldedWriteAllowed();

    // Only newly created wallets deliberately skip historical notes.
    await clearNotes(netKey, walletId, idx, { signal, resetMeta: true, expectedEpoch: storeEpoch, expectedWalletEpoch: walletEpoch });
    assertShieldedWriteAllowed();
    await putShieldedMeta(netKey, walletId, idx, {
      checkpointBookmark: bookmark.toString(), checkpointBlock: block.toString(),
      cursorBookmark: bookmark.toString(), cursorBlock: block.toString(),
      anchorBlock: block.toString(), anchorHash,
    }, signal, storeEpoch, walletEpoch);
    signal.throwIfAborted();
    if (idx === getSelectedProfileIndex()) {
      setShieldedStatus({ state: "idle", progress: 0, notes: 0, cursorBookmark: bookmark.toString(), cursorBlock: block.toString(), lastError: "" });
    }
    return { bookmark: bookmark.toString(), block: block.toString() };
  } finally {
    if (epoch === state.shielded.epoch) state.shielded.starting = false;
  }
}

export async function startShieldedSync({ force = false } = {}) {
  if (!state.unlocked || (shieldedWriteFence && !shieldedWriteFence())) throw new Error("Wallet locked");

  // Prevent races where both the popup and the full view trigger an overview
  // refresh at the same time. Without this, both calls can pass the "not
  // syncing" check before `syncPromise` is assigned, starting 2 sync loops.
  if (!force) {
    if (state.shielded.syncPromise) {
      return { started: false, status: getShieldedStatus() };
    }
    if (state.shielded.starting) {
      return { started: false, status: getShieldedStatus() };
    }
  }

  invalidateShieldedSync();
  const controller = new AbortController();
  state.shielded.controller = controller;
  const { signal } = controller;
  const epoch = state.shielded.epoch;
  const walletId = getWalletId();
  const netKey = getNetworkKey();
  const idx = getSelectedProfileIndex();
  const profile = getCurrentProfile();
  state.shielded.starting = true;
  try {
    const [storeEpoch, walletEpoch] = await Promise.all([getShieldedEpoch(), getWalletShieldedEpoch(walletId)]);
    const network = await ensureNetwork();
    signal.throwIfAborted();
    const meta = await getShieldedMeta(netKey, walletId, idx);
    signal.throwIfAborted();
    let cursor = metaCursor(meta);
    const tipHeight = toBigIntLike(await network.blockHeight);
    if (tipHeight === null || tipHeight < 0n) throw new Error("Cannot read chain height");
    const anchor = { anchorBlock: tipHeight.toString(), anchorHash: await readBlockHash(network, tipHeight) };
    const targetBookmark = await readTransferContractBookmark(network);
    signal.throwIfAborted();
    if (targetBookmark === null || targetBookmark < 0n) throw new Error("Cannot read note-tree size");

    const resetCache = () => {
      assertShieldedWriteAllowed();
      return clearNotes(netKey, walletId, idx, {
        signal,
        resetMeta: true,
        preservePending: true,
        expectedEpoch: storeEpoch,
        expectedWalletEpoch: walletEpoch,
      });
    };
    const assertAnchor = async () => {
      const hash = await readBlockHash(network, tipHeight);
      signal.throwIfAborted();
      if (hash !== anchor.anchorHash) {
        await resetCache();
        await forgetShieldedActivity(engineConfig.nodeUrl);
        throw new Error("Chain changed during synchronization; retry to rebuild shielded notes");
      }
    };
    if (meta?.anchorHash) {
      const previousHeight = toBigIntLike(meta.anchorBlock);
      if (previousHeight === null || tipHeight < previousHeight) {
        throw new Error("Node is behind the shielded cache checkpoint; retry with a caught-up node");
      }
      const previousHash = await readBlockHash(network, previousHeight);
      signal.throwIfAborted();
      if (previousHash !== meta.anchorHash) {
        // ponytail: rare reorgs rebuild from genesis; per-note rollback metadata
        // is only needed if a full rescan becomes too expensive.
        await resetCache();
        await forgetShieldedActivity(engineConfig.nodeUrl);
        cursor = { bookmark: 0n, block: 0n };
      }
    } else {
      // Without an anchor, neither unspent nor spent cache data is trustworthy.
      await resetCache();
      cursor = { bookmark: 0n, block: 0n };
    }
    signal.throwIfAborted();
    if (cursor.bookmark > targetBookmark) throw new Error("Node note tree is behind the validated shielded cursor");

    // Avoid a syncing flash when discovery is caught up, but still verify spends.
    if (!force && cursor.bookmark === targetBookmark) {
      await reconcileSpentNotes(createAddressSyncer(network), {
        netKey,
        walletId,
        profileIndex: idx,
        signal,
        expectedEpoch: storeEpoch,
        expectedWalletEpoch: walletEpoch,
      });
      await assertAnchor();
      const n = await countNotes(netKey, walletId, idx);
      signal.throwIfAborted();
      assertShieldedWriteAllowed();
      await putShieldedMeta(
        netKey,
        walletId,
        idx,
        { ...anchor, cursorBookmark: cursor.bookmark.toString(), cursorBlock: cursor.block.toString() },
        signal,
        storeEpoch,
        walletEpoch
      );
      signal.throwIfAborted();
      setShieldedStatus({ state: "done", progress: 1, notes: n, cursorBookmark: cursor.bookmark.toString(), cursorBlock: cursor.block.toString(), lastError: "" });
      broadcastShieldedStatus("up_to_date");
      return { started: false, status: getShieldedStatus() };
    }

    // Snapshot the start cursor so we can compute progress even if the
    // `synciteration` event doesn't provide it.
    const startBookmark = cursor.bookmark;
    const startBlock = cursor.block;

    setShieldedStatus({
      state: "syncing",
      progress: 0,
      cursorBookmark: startBookmark.toString(),
      cursorBlock: startBlock.toString(),
      lastError: "",
    });

    const run = async () => {
      // A scan from the first note streams the whole note tree: its heights
      // are noted on the way, for the shielded history's decoy heights; kept
      // unless the wallet is reset meanwhile.
      const tap = startBookmark === 0n ? createLeafHeightTap() : null;
      const tapEpoch = tap ? getActivityEpoch().catch(() => undefined) : null;
      const syncer = createAddressSyncer(tap ? withLeafTap(network, tap) : network);
      let lastBookmark = startBookmark;

      let shouldStop = false;

      const onIter = (ev) => {
        if (epoch !== state.shielded.epoch) return;
        const d = ev?.detail || {};

        const evProg = toProgress01(d.progress);
        const position = toBigIntLike(d.bookmarks?.current);
        const curB = position === null ? null : position + 1n;
        const curH = toBigIntLike(d.blocks?.current);

        // Compute progress from bookmarks if needed.
        let prog = evProg;
        if (
          (prog === null || prog <= 0) &&
          typeof targetBookmark === "bigint" &&
          targetBookmark > startBookmark &&
          typeof curB === "bigint"
        ) {
          prog = ratioBigInt(curB - startBookmark, targetBookmark - startBookmark);
        }

        if (prog === null) prog = 0;

        // Producer events may describe a prefetched chunk. Stop only after
        // processChunk commits the matching cursor, not on preview progress.

        setShieldedStatus({
          state: "syncing",
          progress: Math.max(0, Math.min(1, prog)),
          cursorBookmark: typeof curB === "bigint" ? curB.toString() : state.shielded.status.cursorBookmark,
          cursorBlock: typeof curH === "bigint" ? curH.toString() : state.shielded.status.cursorBlock,
        });
      };

      try {
        syncer.addEventListener?.("synciteration", onIter);
      } catch {}

      try {
        const from = Bookmark.from(startBookmark);
        // ponytail: profile-local scans keep cache/anchor ownership aligned;
        // batch profiles only with matching per-profile cursor commits.
        const notesStream = await syncer.notes([profile], { from, signal });

        const processChunk = async (value) => {
          const owned = value?.[0];
          const syncInfo = value?.[1];

          signal.throwIfAborted();
          // W3sper reports the last scanned note's zero-based position, while
          // num_notes() is a count. Persist the NEXT position to avoid rescanning
          // the last note forever (and to handle the first note at position zero).
          const position = toBigIntLike(syncInfo?.bookmark);
          const b = position === null ? null : position + 1n;
          const h = toBigIntLike(syncInfo?.blockHeight);
          if (b === null || h === null || b <= lastBookmark || h < 0n) throw new Error("Invalid shielded scan cursor");
          // Do not cache a tail newer than the head we anchored before scanning.
          if (h > tipHeight) throw new Error("Chain advanced during sync; retry to scan the remaining notes");
          // ponytail: one header RPC per chunk; batch verified commits if latency dominates.
          await assertAnchor();
          if (!(owned?.[0] instanceof Map)) throw new Error("Invalid shielded notes");
          assertShieldedWriteAllowed();
          await putNotesMap(netKey, walletId, idx, owned[0], signal, {
            ...anchor,
            cursorBookmark: b.toString(),
            cursorBlock: h.toString(),
          }, storeEpoch, walletEpoch);
          signal.throwIfAborted();
          lastBookmark = b;

          // Update progress even if the event-based detail is unavailable.
          if (targetBookmark > startBookmark) {
            const p = ratioBigInt(b - startBookmark, targetBookmark - startBookmark);
            setShieldedStatus({ progress: Math.max(state.shielded.status.progress || 0, p) });
          }
          setShieldedStatus({ cursorBookmark: b.toString(), cursorBlock: h.toString() });
          if (b >= targetBookmark) shouldStop = true;
        };

        const isStale = () => epoch !== state.shielded.epoch;

        const reader = notesStream.getReader();
        const cancel = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          while (!shouldStop && !isStale()) {
            const { done, value } = await reader.read();
            if (done || isStale()) break;
            await processChunk(value);
          }
        } finally {
          signal.removeEventListener("abort", cancel);
          try { await reader.cancel(); } catch {}
          reader.releaseLock();
        }

        if (isStale()) return;

        if (lastBookmark < targetBookmark) throw new Error("Node did not provide notes through the scan target");
        if (tap && (!shieldedWriteFence || shieldedWriteFence())) keepNoteHeights(tap, targetBookmark, tapEpoch).catch(() => {});
        // After discovery, reconcile spent/unspent state.
        await reconcileSpentNotes(syncer, {
          netKey,
          walletId,
          profileIndex: idx,
          signal,
          expectedEpoch: storeEpoch,
          expectedWalletEpoch: walletEpoch,
        });
        await assertAnchor();

        if (isStale()) return;

        const n = await countNotes(netKey, walletId, idx);
        if (isStale()) return;

        setShieldedStatus({
          state: "done",
          progress: 1,
          notes: n,
          lastError: "",
        });
        broadcastShieldedStatus("done");
      } catch (e) {
        if (epoch !== state.shielded.epoch || e instanceof StaleShieldedEpochError) return;
        setShieldedStatus({
          state: "error",
          // What was kept, not the preview: a page tries again at once only after a scan that got further.
          cursorBookmark: lastBookmark.toString(),
          lastError: e?.message ? String(e.message) : String(e),
        });
        broadcastShieldedStatus("error");
      } finally {
        try {
          syncer.removeEventListener?.("synciteration", onIter);
        } catch {}
        if (epoch === state.shielded.epoch) {
          state.shielded.syncPromise = null;
        }
      }
    };

    // Fire-and-forget.
    state.shielded.syncPromise = run();

    return { started: true, status: getShieldedStatus() };
  } catch (e) {
    if (!signal.aborted) {
      setShieldedStatus({ state: "error", lastError: e?.message ?? String(e) });
      broadcastShieldedStatus("error");
    }
    return { started: false, status: getShieldedStatus() };
  } finally {
    if (epoch === state.shielded.epoch) state.shielded.starting = false;
  }
}

// The network as a shielded scan's syncer sees it, with the note-tree stream
// (`leaves_from_pos`) passing through `tap` on its way.
function withLeafTap(network, tap) {
  const transferContract = {
    get call() {
      const call = network.contracts.transferContract.call;
      return new Proxy(
        {},
        {
          get(_, topic) {
            const fn = call[topic];
            if (topic !== "leaves_from_pos" || typeof fn !== "function") return fn;
            return async (...args) => {
              const response = await fn(...args);
              if (!response?.body) return response;
              return new Response(response.body.pipeThrough(tap.stream()), {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              });
            };
          },
        }
      );
    },
  };
  const own = (target, prop) => {
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const contracts = new Proxy(network.contracts, {
    get: (target, prop) => (prop === "transferContract" ? transferContract : own(target, prop)),
  });
  return new Proxy(network, { get: (target, prop) => (prop === "contracts" ? contracts : own(target, prop)) });
}

// Keep the note tree's heights a scan from the first note saw, once they are all there.
async function keepNoteHeights(tap, total, epochPromise) {
  const heights = tap.heights(total);
  const epoch = await epochPromise;
  if (heights && epoch !== undefined) {
    await putNoteHeightPool(activityNetworkKey(engineConfig.nodeUrl), heights, Number(total), epoch);
  }
}

// One note's value, from the profile's keys.
async function noteValue(profile, { nullifier, leaf }) {
  const keeper = new Bookkeeper({ address: async () => new Map([[nullifier, leaf]]) });
  const balance = await keeper.balance(profile.address);
  return BigInt(balance?.value ?? 0n);
}

// A shielded history entry as this device keeps it, and back.
const shieldedRow = (e) => ({
  hash: e.hash, source: "shielded", privacy: "shielded", kind: e.kind, direction: e.direction,
  amount: e.direction === "self" ? undefined : e.value, feePaid: e.fee ?? undefined,
  status: e.success ? "executed" : "failed", error: e.error, timestamp: e.timestamp ?? undefined,
  blockHeight: e.blockHeight,
});
const shieldedEntry = (row) => ({
  hash: row.hash, kind: row.kind, direction: row.direction, value: row.amount ?? "0", fee: row.feePaid ?? null,
  success: row.status !== "failed", ...(row.error ? { error: row.error } : {}), timestamp: row.timestamp ?? null,
  blockHeight: row.blockHeight,
});
// A kept history as the package reads it, and one to keep as this device keeps it.
const shieldedRecordOf = (kept) => kept && { ...kept, entries: kept.entries.map(shieldedEntry) };
const shieldedRowsOf = (record) => ({ ...record, entries: record.entries.map(shieldedRow) });
// A write that rejects only for a wallet reset meanwhile: a store that can't
// keep a history asks again next time.
const unlessReset = (error) => {
  if (error instanceof StaleActivityError) throw error;
};

let shieldedHistoryRun = null;

// Bumped when the shielded sync finds its anchored chain replaced (a dev or
// local chain rebuilt at the same URL): the note tree's heights and the
// shielded histories kept for the network are the old chain's.
let shieldedChainGeneration = 0;
async function forgetShieldedActivity(nodeUrl) {
  shieldedChainGeneration += 1;
  await clearShieldedActivity(activityNetworkKey(nodeUrl)).catch(() => {});
}

/**
 * The selected profile's shielded history (@dusk-network/protocols/shielded),
 * worked out once its shielded notes are synced and kept from then on. A
 * profile without shielded notes reads nothing. One read at a time per
 * profile.
 *
 * @returns {Promise<{ walletId: string, nodeUrl: string, profileIndex: number, entries: object[], pending?: boolean }>}
 *   whose it is, as what's open may change before the answer's read: the wallet, node
 *   and profile it began with; `entries`: as the package gives them
 */
export async function getShieldedHistory() {
  if (!state.unlocked) throw new Error("Wallet locked");
  const netKey = getNetworkKey();
  const nodeUrl = engineConfig.nodeUrl;
  const walletId = getWalletId();
  const profileIndex = getSelectedProfileIndex();
  const generation = unlockGeneration;
  const chain = shieldedChainGeneration;
  // The keys the notes' values are read with: this profile's, whatever is selected later.
  const profile = getCurrentProfile();
  const network = activityNetworkKey(nodeUrl);
  const key = `${network}::${walletId}::${profileIndex}`;
  if (shieldedHistoryRun?.key === key && shieldedHistoryRun.generation === generation) return shieldedHistoryRun.promise;
  const promise = (async () => {
    // A reset of the activity store meanwhile refuses the write (StaleActivityError).
    const epoch = await getActivityEpoch();
    // The notes, then whether the sync is done: one that started over while
    // they were read leaves them unfinished, and the history pending.
    const [unspent, spent] = await Promise.all([
      getNotesMap(netKey, walletId, profileIndex),
      getSpentNotesMap(netKey, walletId, profileIndex),
    ]);
    const synced = state.shielded.status.state === "done";
    const { entries, pending } = await shieldedHistory({
      archive: archiveAt(historyArchiverUrl({ nodeUrl, archiverUrl: engineConfig.archiverUrl })),
      // A lock, a reset, another profile, another node or a replaced chain
      // since the read began: it stops, and keeps nothing.
      isCurrent: () =>
        state.unlocked &&
        unlockGeneration === generation &&
        shieldedChainGeneration === chain &&
        getWalletId() === walletId &&
        getSelectedProfileIndex() === profileIndex &&
        engineConfig.nodeUrl === nodeUrl,
      notes: async () => [
        ...[...unspent].map(([nullifier, leaf]) => ({ nullifier, leaf, spent: false })),
        ...[...spent].map(([nullifier, leaf]) => ({ nullifier, leaf, spent: true })),
      ],
      valueOf: (note) => noteValue(profile, note),
      tree: {
        size: async () => readTransferContractBookmark(await ensureNetwork()),
        leaves: async (from) =>
          (await ensureNetwork()).contracts.transferContract.call.leaves_from_pos(Bookmark.from(from).data, {
            headers: { "Rusk-Feeder": "true" },
          }),
      },
      store: {
        get: async () => shieldedRecordOf(await getShieldedHistoryRecord(key)),
        // Kept unless the wallet was reset meanwhile; a store that can't keep it asks again next time.
        put: (record) => putShieldedHistoryRecord(key, shieldedRowsOf(record), epoch).catch(unlessReset),
        // In one transaction: two reads of this history at once ask among the same decoys.
        update: (change) =>
          updateShieldedHistoryRecord(key, (kept) => shieldedRowsOf(change(shieldedRecordOf(kept))), epoch).then(shieldedRecordOf, unlessReset),
      },
      treeHeights: {
        get: () => getNoteHeightPool(network),
        put: ({ heights, notes }) => putNoteHeightPool(network, heights, notes, epoch),
      },
      synced,
    });
    return { walletId, nodeUrl, profileIndex, entries, ...(pending ? { pending } : {}) };
  })().finally(() => {
    if (shieldedHistoryRun?.promise === promise) shieldedHistoryRun = null;
  });
  shieldedHistoryRun = { key, generation, promise };
  return promise;
}

export async function getShieldedBalance() {
  if (!state.unlocked) throw new Error("Wallet locked");
  await ensureNetwork();
  await ensureShieldedMetaForCurrent();

  const profile = getCurrentProfile();
  return await withTimeout(
    (async () => {
      // We return both:
      // - value: total (includes locally pending nullifiers)
      // - spendable: available (excludes locally pending nullifiers)
      const total = await state.bookkeeperAll.balance(profile.address);
      const available = await state.bookkeeper.balance(profile.address);

      const value = total?.value ?? total;
      const spendable = available?.value ?? available;
      return { value, spendable };
    })(),
    15_000,
    "Shielded balance request timed out"
  );
}

function normalizeGas(gas) {
  if (!gas || typeof gas !== "object") return undefined;
  const out = {};
  if (gas.limit !== undefined && gas.limit !== null && gas.limit !== "") {
    out.limit = typeof gas.limit === "bigint" ? gas.limit : BigInt(gas.limit);
  }
  if (gas.price !== undefined && gas.price !== null && gas.price !== "") {
    out.price = typeof gas.price === "bigint" ? gas.price : BigInt(gas.price);
  }
  return Object.keys(out).length ? out : undefined;
}

async function ensureShieldedSpendReady(idx) {
  await ensureShieldedMetaForIndex(idx);
  try {
    const netKey = getNetworkKey();
    const walletId = getWalletId();
    if (walletId) {
      const n = await countNotes(netKey, walletId, idx);
      if (!n) {
        startShieldedSync({ force: false }).catch(() => {});
        throw new Error(
          "Shielded wallet is still syncing. Please wait for shielded sync to complete before sending shielded transactions."
        );
      }
    }
  } catch (e) {
    const msg = e?.message ? String(e.message) : String(e);
    if (msg.includes("Shielded wallet is still syncing")) throw e;
  }
}

function isShieldedPayment(params) {
  const payment = String(params?.payment ?? "").trim().toLowerCase();
  const privacy = String(params?.privacy ?? "").trim().toLowerCase();
  return payment === "address" || payment === "shielded" || privacy === "shielded";
}

async function stakeOwnerOptions(params, stakeProfile) {
  const options = {
    ownerProfiles: getLoadedProfileSnapshot(),
    payment: isShieldedPayment(params) ? "address" : "account",
  };

  if (params?.ownerProfileIndex !== undefined && params?.ownerProfileIndex !== null && params?.ownerProfileIndex !== "") {
    const ownerIdx = normalizeProfileIndex(params.ownerProfileIndex, +stakeProfile || 0);
    options.ownerProfile = await ensureProfileIndex(ownerIdx);
  }

  return options;
}

// Only transfers and contract calls take an explicit recipient. Privacy
// chooses the type, never the other way around.
function paymentBuilder(kind, params, profile) {
  const call = kind === TX_KIND.CONTRACT_CALL;
  const privacy = String(params.privacy ?? (call ? "public" : "")).trim().toLowerCase();
  if (!call && !privacy) throw new Error('Transfer privacy is required: expected "public" or "shielded"');
  if (privacy !== "shielded" && privacy !== "public") throw new Error('Invalid privacy: expected "public" or "shielded"');
  const shielded = privacy === "shielded";
  const explicitTo = !call || (params.to !== undefined && params.to !== null && params.to !== "");
  const rawTo = explicitTo ? params.to : (shielded ? profile.address : profile.account);
  const to = String(rawTo ?? "");
  if (explicitTo) {
    const untrimmed = typeof rawTo !== "string" || rawTo !== rawTo.trim();
    const type = untrimmed ? "" : classifyDuskIdentifier(to);
    if (!call && type !== "address" && type !== "account") throw new Error("Invalid recipient: expected a Dusk account or shielded address");
    if (shielded && (type !== "address" || !isAddress(to))) throw new Error(`Shielded ${kind} requires a shielded recipient (base58 address)`);
    if (!shielded && (type !== "account" || !isAccount(to))) throw new Error(`Public ${kind} requires a public recipient (base58 account)`);
  }

  if (!call) {
    const amount = BigInt(params.amount);
    const sendId = typeof params.sendId === "string" ? params.sendId : "";
    openSendGate(sendId);
    return { shielded, sendId, make(book) {
      const tx = book.transfer(amount).to(to);
      return typeof params.memo === "string" && params.memo ? tx.memo(params.memo) : tx;
    } };
  }

  if (params.memo) throw new Error("Contract calls cannot include a memo payload");
  const contractId = Array.from(toContractIdBytes(params.contractId));
  const fnName = functionName(params);
  if (fnName.length > 64) throw new Error("fnName too long (max 64 chars)");
  const fnArgs = toBytes(params.fnArgs);
  if (fnArgs.length > 64 * 1024) throw new Error("fnArgs too large (max 64KB)");
  const payload = Object.freeze({ fnName, fnArgs, contractId });
  const amount = toU64(params.amount, { name: "amount" });
  const deposit = toU64(params.deposit, { name: "deposit" });
  return { shielded, make(book) {
    const tx = book.transfer(amount).to(to).payload(payload);
    return deposit > 0n ? tx.deposit(deposit) : tx;
  } };
}

const operations = {
  [TX_KIND.SHIELD]: ["Shield", "your shielded address"],
  [TX_KIND.UNSHIELD]: ["Unshield", "your public account"],
  [TX_KIND.STAKE]: ["Stake"],
  [TX_KIND.UNSTAKE]: ["Unstake"],
  [TX_KIND.WITHDRAW_REWARD]: ["Withdraw reward"],
};

async function accountBuilder(kind, params, profile) {
  if (!Object.hasOwn(operations, kind)) throw new Error(`Unsupported transaction kind: ${params.kind}`);
  const [label, target] = operations[kind];
  if (params.to) throw new Error(`${label} does not accept a 'to' field` + (target ? ` (it always targets ${target})` : ""));
  if (params.memo) throw new Error(`${label} cannot include a memo payload`);
  const full = kind === TX_KIND.UNSTAKE && [undefined, null, "", 0, "0", 0n].includes(params.amount);
  let amount = full ? undefined : toU64(params.amount, { name: "amount" });
  if (!full && amount <= 0n && kind !== TX_KIND.WITHDRAW_REWARD) throw new Error("amount must be > 0");
  if (kind === TX_KIND.SHIELD) return { shielded: false, make: book => book.shield(amount) };
  if (kind === TX_KIND.UNSHIELD) return { shielded: true, make: book => book.unshield(amount) };

  let info;
  if (kind === TX_KIND.STAKE || (kind === TX_KIND.WITHDRAW_REWARD && !amount)) {
    try { info = await state.bookkeeper.stakeInfo(profile.account); } catch {}
  }
  if (kind === TX_KIND.WITHDRAW_REWARD && !amount) {
    amount = typeof info?.reward === "bigint" ? info.reward : 0n;
    if (amount <= 0n) throw new Error("No rewards available to withdraw");
  }
  const action = kind === TX_KIND.STAKE ? (info?.amount ? "topup" : "stake")
    : kind === TX_KIND.UNSTAKE ? "unstake" : "withdraw";
  const options = await stakeOwnerOptions(params, profile);
  return { shielded: options.payment === "address", make: book => book[action](amount, options) };
}

function toU64(value, { name } = { name: "value" }) {
  if (value === undefined || value === null || value === "") return 0n;
  try {
    const v = typeof value === "bigint" ? value : BigInt(value);
    if (v < 0n) throw new Error("negative");
    return v;
  } catch {
    throw new Error(`Invalid ${name}: must be a u64 decimal string`);
  }
}

function toContractIdBytes(contractId) {
  if (typeof contractId === "string") {
    const b = hexToBytes(contractId);
    if (b.length !== 32) throw new Error("contractId must be 32 bytes");
    return b;
  }
  if (contractId instanceof Uint8Array) {
    if (contractId.length !== 32) throw new Error("contractId must be 32 bytes");
    return contractId;
  }
  if (Array.isArray(contractId)) {
    const b = new Uint8Array(contractId);
    if (b.length !== 32) throw new Error("contractId must be 32 bytes");
    return b;
  }
  throw new Error("Invalid contractId (expected 32-byte hex string or number[32])");
}

async function sendTransactionUnlocked(params) {
  if (!state.unlocked) throw new Error("Wallet locked");
  if (!params || typeof params !== "object") {
    throw new Error("Invalid params: object required");
  }

  const kind = String(params.kind || "").toLowerCase();
  if (!kind) throw new Error("Invalid params: kind is required");

  const network = await ensureNetwork();
  if (kind === TX_KIND.TRANSFER) {
    const blocked = blockedRecipient(String(params.to ?? ""), nodeChainId());
    if (blocked) throw new Error(blocked);
  }
  const gas = normalizeGas(params.gas);
  const idx = resolveProfileIndex(params.profileIndex);
  const profile = await ensureProfileIndex(idx);
  const payment = kind === TX_KIND.TRANSFER || kind === TX_KIND.CONTRACT_CALL;
  const { shielded, make, sendId } = payment
    ? paymentBuilder(kind, params, profile)
    : await accountBuilder(kind, params, profile);

  const build = () => {
    const tx = make(state.bookkeeper.as(profile));
    return gas ? tx.gas(gas) : tx;
  };
  if (!shielded) {
    const tx = build();
    await assertApprovalContext(params, idx);
    const { hash, nonce } = await executeMoonlightTransaction(network, tx, idx, sendId, params._onBeforePropagate);
    return { hash, nonce };
  }

  // Keep the spend mutex through the durable reservation. The epoch and
  // wallet fences must describe the session from before propagation.
  return withPhoenixSpendMutex(idx, async () => {
    await ensureShieldedSpendReady(idx);
    const tx = build();
    if (payment) tx.obfuscated();
    await assertApprovalContext(params, idx);
    const session = walletSession();
    const result = await submit({ network, tx, sendId, profileIndex: idx, persist: params._onBeforePropagate });
    await persistPendingNullifiersForTx(result, idx, session);
    return { hash: result.hash, nullifiers: result.nullifiers };
  });
}

export function sendTransaction(params) {
  const profileIndex = resolveProfileIndex(params?.profileIndex);
  const walletId = getWalletId();
  const networkKey = getNetworkKey();
  return withProfileLock(transactionLocks, profileIndex, () => {
    if (getWalletId() !== walletId || getNetworkKey() !== networkKey) {
      throw new Error("Wallet or network changed while transaction was queued");
    }
    return sendTransactionUnlocked(
      params && typeof params === "object" ? { ...params, profileIndex } : params
    ).finally(forgetSharedReads);
  }).catch((error) => {
    // submit marks every outcome once propagation starts. Only earlier
    // connection failures are safe to retry as new transactions.
    if (error?.data?.sent === undefined && unreachable(error)) throw markSent(error, { sent: false });
    throw error;
  });
}

// ----------------------------------------------------------------------------
// Signing (dusk_signMessage / dusk_signAuth)
// ----------------------------------------------------------------------------

function u64le(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}

function concatBytes(chunks) {
  const parts = chunks.filter(Boolean);
  const total = parts.reduce((n, b) => n + b.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const b of parts) {
    out.set(b, o);
    o += b.byteLength;
  }
  return out;
}

function extractMoonlightSignature(txBytes) {
  const buf = txBytes instanceof Uint8Array ? txBytes : new Uint8Array(txBytes || []);
  if (buf.length < 1 + 8) throw new Error("Invalid signed buffer");
  const variant = buf[0];
  if (variant !== 1) {
    // dusk_core::transfer::Transaction enum: 1 => Moonlight
    throw new Error("Expected a Moonlight signature payload");
  }
  let off = 1;
  const payloadLen = Number(new DataView(buf.buffer, buf.byteOffset + off, 8).getBigUint64(0, true));
  off += 8;
  if (payloadLen < 0 || off + payloadLen > buf.length) throw new Error("Invalid Moonlight payload length");
  off += payloadLen;
  const sig = buf.slice(off);
  if (sig.length < 32) throw new Error("Invalid Moonlight signature length");
  return sig;
}

async function signMemoAsMoonlight(profile, memoText) {
  await ensureProtocolDriverLoaded();

  const memoBytes = new TextEncoder().encode(String(memoText ?? ""));
  if (memoBytes.length > 512) {
    throw new Error(`Signing message too large (max 512 bytes, got ${memoBytes.length})`);
  }

  // Build a deterministic Moonlight tx locally and extract its signature.
  // We intentionally use "dummy" fields so the produced signature cannot be
  // replayed as a valid on-chain transfer:
  // - nonce=0 (invalid, because on-chain nonces start at 1)
  // - chainId=0 (local), never a node's: the chain it's for is in the memo
  // - value=0, deposit=0
  // - gas limit/price kept tiny but non-zero (w3sper defaults otherwise)
  const bk =
    state.bookkeeper ??
    new Bookkeeper({
      // Should never be called because we set nonce/chain explicitly.
      account: async () => ({ nonce: 0n, value: 0n }),
      address: async () => new Map(),
      stakeInfo: async () => ({}),
    });

  let tx = bk.as(profile).transfer(0n).memo(memoText).to(profile.account.toString());
  if (typeof tx?.chain === "function") tx = tx.chain(0);
  if (typeof tx?.nonce === "function") tx = tx.nonce(-1n); // build() adds +1 => 0
  tx = tx.gas({ limit: 1n, price: 1n });

  const built = await tx.build();
  const txBytes = built?.buffer;
  const sigBytes = extractMoonlightSignature(txBytes);

  // Return the canonical signature-message bytes (what is actually signed).
  const signingPayload = concatBytes([
    Uint8Array.from([0]), // chain_id
    profile.account.valueOf(),
    u64le(0n), // value
    u64le(0n), // deposit
    u64le(1n), // gas_limit
    u64le(1n), // gas_price
    u64le(0n), // nonce
    memoBytes, // TransactionData::Memo bytes
  ]);

  return {
    account: profile.account.toString(),
    memo: memoText,
    signature: `0x${bytesToHex(sigBytes)}`,
    payload: `0x${bytesToHex(signingPayload)}`,
  };
}

/**
 * Sign an arbitrary message (bytes) for off-chain use.
 *
 * NOTE:
 * The wallet signs a domain-separated envelope that includes a SHA-256 hash of
 * the provided message bytes (not the full message), so large messages do not
 * inflate the on-chain memo format size.
 *
 * @param {{ origin: string, chainId: string, message: any }} params
 * @returns {Promise<{account:string, origin:string, chainId:string, messageHash:string, messageLen:number, signature:string, payload:string}>}
 */
export async function signMessage(params) {
  if (!state.unlocked) throw new Error("Wallet locked");
  if (!params || typeof params !== "object") throw new Error("Invalid params: object required");

  const origin = String(params.origin ?? "").trim();
  const chainId = String(params.chainId ?? "").trim();
  if (!origin) throw new Error("origin is required");
  if (!chainId) throw new Error("chainId is required");

  const msgBytes = messageBytes(params.message);
  const messageLen = msgBytes.length;
  const messageHash = await sha256Hex(msgBytes);

  const profileIndex = resolveProfileIndex(params.profileIndex);
  const profile = await ensureProfileIndex(profileIndex);
  const memo = [
    "Dusk Connect SignMessage v1",
    `Origin: ${origin}`,
    `Chain ID: ${chainId}`,
    `Account: ${profile.account.toString()}`,
    `Message Hash: 0x${messageHash}`,
    `Message Len: ${messageLen}`,
  ].join("\n");

  await assertApprovalContext(params, profileIndex);
  await assertNodeChain({ required: false });
  const signed = await signMemoAsMoonlight(profile, memo);
  return Object.freeze({
    account: signed.account,
    origin,
    chainId,
    messageHash: `0x${messageHash}`,
    messageLen,
    signature: signed.signature,
    payload: signed.payload,
  });
}

/**
 * Sign a canonical login/auth envelope.
 *
 * @param {{ origin: string, chainId: string, nonce: string, statement?: string, expiresAt?: string }} params
 * @returns {Promise<{account:string, origin:string, chainId:string, nonce:string, issuedAt:string, expiresAt:string, message:string, signature:string, payload:string}>}
 */
export async function signAuth(params) {
  if (!state.unlocked) throw new Error("Wallet locked");
  if (!params || typeof params !== "object") throw new Error("Invalid params: object required");

  const origin = String(params.origin ?? "").trim();
  const chainId = String(params.chainId ?? "").trim();
  const nonce = String(params.nonce ?? "").trim();
  const statement = params.statement != null ? String(params.statement).trim() : "";

  if (!origin) throw new Error("origin is required");
  if (!chainId) throw new Error("chainId is required");
  if (!nonce) throw new Error("nonce is required");
  if (nonce.length > 128) throw new Error("nonce too long");
  if (statement.length > 280) throw new Error("statement too long (max 280 chars)");

  const issuedAt = new Date().toISOString();
  let expiresAt = "";
  if (params.expiresAt != null && String(params.expiresAt).trim()) {
    const t = Date.parse(String(params.expiresAt));
    if (!Number.isFinite(t)) throw new Error("expiresAt must be an ISO timestamp");
    expiresAt = new Date(t).toISOString();
  } else {
    expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  }

  const profileIndex = resolveProfileIndex(params.profileIndex);
  const profile = await ensureProfileIndex(profileIndex);
  const lines = [
    "Dusk Connect SignAuth v1",
    `Account: ${profile.account.toString()}`,
    statement ? `Statement: ${statement}` : null,
    `URI: ${origin}`,
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`,
  ].filter(Boolean);
  const message = lines.join("\n");

  await assertApprovalContext(params, profileIndex);
  await assertNodeChain({ required: false });
  const signed = await signMemoAsMoonlight(profile, message);
  return Object.freeze({
    account: signed.account,
    origin,
    chainId,
    nonce,
    issuedAt,
    expiresAt,
    message,
    signature: signed.signature,
    payload: signed.payload,
  });
}

/**
 * Sign a typed-data digest (Dusk Connect typed-data v1, spec §12) for the
 * dApp-facing `dusk_signTypedData` RPC.
 *
 * The digest is signed via the tagged form (`SIG_TAG || digest`, see
 * `signProfileTypedDataDigest` in ./blsDigest.js) — never as a bare 32-byte
 * digest. There is deliberately no raw-digest signing export on this surface;
 * that is a separate design question tracked in issue #90.
 *
 * @param {{ digestHex: string, profileIndex?: number }} params
 * @returns {Promise<{account:string, publicKeyHex:string, signature:string}>}
 */
export async function signTypedData(params) {
  if (!state.unlocked) throw new Error("Wallet locked");
  if (!params || typeof params !== "object") throw new Error("Invalid params: object required");

  const digestBytes = hexToBytes(params.digestHex);
  if (!(digestBytes instanceof Uint8Array) || digestBytes.length !== 32) {
    throw new Error("digestHex must decode to exactly 32 bytes");
  }

  const profileIndex = resolveProfileIndex(params.profileIndex);
  const profile = await ensureProfileIndex(profileIndex);

  // Second, independent check that the wallet has not changed since the user
  // approved: the RPC layer compares its own snapshot, this compares the
  // engine's view (walletId, profile index, account, node URL). Sibling signing
  // paths do the same. Note the guard is a no-op when `_approvalContext` is
  // absent, so it protects only callers that pass one.
  await assertApprovalContext(params, profileIndex);
  await assertNodeChain({ required: false });

  const signed = await signProfileTypedDataDigest(profile, digestBytes);

  return Object.freeze({
    account: profile.account.toString(),
    publicKeyHex: signed.publicKeyHex,
    signature: signed.signatureHex,
  });
}

/**
 * Wait until a transaction becomes EXECUTED according to the node.
 *
 * @param {string} hash
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<any>} The executed event payload.
 */
export const waitTxExecuted = (hash, opts) => waitTx("executed", hash, opts);
export const waitTxRemoved = (hash, opts) => waitTx("removed", hash, opts);

async function waitTx(kind, hash, opts = {}) {
  if (!hash || typeof hash !== "string") throw new Error("hash is required");
  const timeoutMs = Number(opts.timeoutMs ?? 120_000);
  const network = await ensureNetwork();

  const txs = network?.transactions;
  if (!txs?.withId) throw new Error("Transaction watcher not available on this Network instance");
  const once = txs.withId(hash)?.once;
  if (!once?.[kind]) throw new Error(`Transaction ${kind} watcher not available`);
  const what = kind === "executed" ? "execution" : "removal";
  const event = await withTimeout(Promise.resolve(once[kind]()), timeoutMs,
    `Timed out waiting for transaction ${what} (${hash.slice(0, 12)}…)`);
  if (kind === "executed") forgetSharedReads();
  return event;
}
