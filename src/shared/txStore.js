import { storage, STORAGE_KEYS } from "./storage.js";
import { keyedStore } from "./keyedStore.js";

const { locked: mutate, read: getAll } = keyedStore(STORAGE_KEYS.TXS);

let defaultWriteFence = null;
let defaultWriteLock = null;

/**
 * Register a runtime-wide fail-closed write guard (used on standalone web so EVERY
 * txStore mutation — whether from localBus, txReconcile, activity.js, or txDetails.js —
 * is automatically fenced by active tab ownership and coordinated with WALLET_LIFECYCLE_LOCK).
 * @param {{ fence?: (() => boolean) | null, lock?: ((fn: () => Promise<any>) => Promise<any>) | null }} [guard]
 */
export function setTxWriteGuard({ fence = null, lock = null } = {}) {
  defaultWriteFence = typeof fence === "function" ? fence : null;
  defaultWriteLock = typeof lock === "function" ? lock : null;
}

function guardedMutate({ epoch, fence, lock, useDefaultFence = true, fallback = undefined } = {}, fn) {
  const allowed = () => (!useDefaultFence || !defaultWriteFence || defaultWriteFence()) && (!fence || fence());
  const effectiveLock = lock === false ? null : typeof lock === "function" ? lock : defaultWriteLock;
  const run = () =>
    mutate(async () => {
      if (epoch !== undefined && (await stale(epoch))) return fallback;
      if (!allowed()) return fallback;
      const current = await getAll();
      if (!allowed()) return fallback;
      return await fn(current);
    });
  return effectiveLock ? effectiveLock(run) : run();
}

// How many times a wallet reset cleared the store. A send or watcher reads it
// when its work begins (getTxEpoch) and passes it with its writes: after a
// reset since, they are dropped, so nothing of the old wallet comes back.
const readEpoch = async () => Number((await storage.get(STORAGE_KEYS.TXS_EPOCH))?.[STORAGE_KEYS.TXS_EPOCH]) || 0;
const stale = async (epoch) => epoch !== undefined && (await readEpoch()) !== epoch;

/** The store's reset count, for a writer to pass with its writes. */
export async function getTxEpoch() {
  return readEpoch();
}

/**
 * @typedef {Object} TxMeta
 * @property {string=} walletId The wallet that sent it: its first public account. Each wallet lists its own.
 * @property {string} origin
 * @property {string} nodeUrl
 * @property {string} kind
 * @property {number=} profileIndex
 * @property {string=} to
 * @property {string=} toName The .dusk name the recipient was typed as, for Activity.
 * @property {string=} amount
 * @property {string=} deposit
 * @property {string=} contractId
 * @property {string=} fnName
 * @property {string=} bridgeTo The DuskEVM address a deposit to DuskEVM pays, read from its call.
 * @property {string=} registeredName The .dusk name a registration registers, read from its call.
 * @property {string=} reservation A .dusk name's reservation, as its call makes it or a registration reveals it.
 * @property {string=} gasLimit
 * @property {string=} gasPrice
 * @property {any=} asset Optional UI hint for Activity labeling (e.g. DRC20/DRC721 summary).
 * @property {number} submittedAt
 * @property {"submitted"|"mempool"|"executed"|"failed"|"removed"|"unknown"|"unsent"|"not_sent"} status
 *   `unsent`: handed over, the node never had it, its nonce free; `not_sent`: another took its nonce
 * @property {string=} account A public send's account, kept with its nonce while it may go as signed.
 * @property {string=} nonce
 * @property {string=} signedTx A public send handed over without a clear answer, as it was signed (hex), sent again as it is with Send it now.
 * @property {string=} error
 * @property {"public"|"shielded"=} privacy
 * @property {string[]=} pendingNullifiers
 * @property {"pending"|"spent"|"recoverable"|"released"=} reservationStatus
 * @property {number=} reservationUpdatedAt
 * @property {string=} recoveryReason
 * @property {number=} lastCheckedAt
 * @property {number=} mempoolSeenAt
 * @property {number=} removedAt
 * @property {number=} executedAt
 * @property {string=} gasSpent
 * @property {string=} feePaid
 * @property {string=} blockHash
 * @property {string=} blockHeight
 * @property {string=} blockTimestamp
 * @property {number=} finalizedAt
 * @property {boolean=} settled Kept only for what the chain's row of it lacks (settleSends).
 * @property {string=} prePropagateAttemptId The site's send attempt that kept it before its hand-over
 *   (dappRpc.js), the only one that may drop it (dropUnclearTxMeta); gone once it's known the node had it.
 */

// A record forgotten once the chain's history said all of it (forgetTxs)
// keeps its place as this, so a watcher's late write brings back no part of
// it: none without its network, profile and kind. Pruned before any record.
const isForgotten = (meta) => meta?.forgotten === true;

async function setAll(next) {
  await storage.set({ [STORAGE_KEYS.TXS]: next });
}

// Each wallet keeps its newest `limit` (records of none, forgotten ones among
// them, count as one wallet's).
function prune(store, protectedHash = "", limit = 50) {
  const wallets = new Map();
  for (const entry of Object.entries(store)) {
    const wallet = String(entry[1]?.walletId ?? "");
    if (!wallets.has(wallet)) wallets.set(wallet, []);
    wallets.get(wallet).push(entry);
  }
  if ([...wallets.values()].every((entries) => entries.length <= limit)) return store;

  const timestamp = (meta) => meta.submittedAt ?? meta.executedAt ?? meta.lastCheckedAt ?? 0;
  const kept = [];
  for (const entries of wallets.values()) {
    entries.sort((a, b) => {
      if (a[0] === protectedHash) return 1;
      if (b[0] === protectedHash) return -1;
      return timestamp(a[1]) - timestamp(b[1]);
    });
    kept.push(...entries.slice(-limit));
  }
  return Object.fromEntries(kept);
}

// Records a site's send in this process kept before its hand-over and hasn't
// written the outcome of yet (dappRpc.js), by hash: a look-up meanwhile writes
// nothing short of an outcome on them (txReconcile.js). In memory alone, so a
// crash or a restart, which ends the send too, never leaves one marked.
const prePropagating = new Map();

/**
 * Marks `hash` as a send in this process is about to hand it over, till the
 * returned release is called, once its outcome is written.
 * @param {string} hash
 * @returns {() => void}
 */
export function markPrePropagateInFlight(hash) {
  const key = String(hash ?? "");
  prePropagating.set(key, (prePropagating.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (prePropagating.get(key) ?? 1) - 1;
    if (left > 0) prePropagating.set(key, left);
    else prePropagating.delete(key);
  };
}

/** Whether a send in this process is handing `hash` over now. */
export function isPrePropagateInFlight(hash) {
  return prePropagating.has(String(hash ?? ""));
}

/**
 * Add submission metadata without overwriting an earlier lifecycle observation.
 * @param {string} hash
 * @param {TxMeta} meta
 * @param {{ epoch?: number, attemptId?: string }} [opts] - `epoch`: getTxEpoch when the work began;
 *   `attemptId`: the site's send attempt keeping a pre-propagate record before hand-over, creating a
 *   brand-new record only when none exists yet (an existing unresolved, submitted, or terminal record
 *   is left untouched).
 */
export async function putTxMeta(hash, meta, { epoch, fence, lock, useDefaultFence = true, attemptId } = {}) {
  if (!hash) return false;
  return guardedMutate({ epoch, fence, lock, useDefaultFence, fallback: false }, async (current) => {
    if (isForgotten(current[hash])) return true;
    // A speculative pre-propagate write (identified by attemptId) only creates
    // a new record; never merge unknown/signedTx fields onto an existing
    // unresolved, submitted, or terminal record.
    if (attemptId && current[hash]) return true;
    const { prePropagateAttemptId: _owner, ...fields } = meta ?? {};
    const next = { ...fields, ...current[hash] };
    if (!current[hash] && attemptId) next.prePropagateAttemptId = String(attemptId);
    const terminal = next.status === "executed" || next.status === "failed";
    const shielded = next.privacy === "shielded" ||
      (Array.isArray(next.pendingNullifiers) && next.pendingNullifiers.length > 0);
    if (terminal && next.executedAt != null && shielded) {
      next.reservationStatus = "spent";
      next.reservationUpdatedAt = next.executedAt;
    }
    current[hash] = next;
    await setAll(prune(current, hash));
    return true;
  });
}

// What hears a send settle, executed or failed, from on its way: however the
// wallet learned it (its watcher, a look-up as the app comes back, a sync).
const settledListeners = new Set();

/**
 * Hears each send that settles: `fn(hash, record)`.
 * @param {(hash: string, tx: TxMeta) => void} fn
 * @returns {() => void} to stop
 */
export function onTxSettled(fn) {
  settledListeners.add(fn);
  return () => settledListeners.delete(fn);
}

/**
 * Patch tx metadata.
 * @param {string} hash
 * @param {Partial<TxMeta>} patch
 * @param {{ epoch?: number, existingOnly?: boolean, onlyIf?: (stored: TxMeta) => boolean }} [opts] -
 *   `epoch`: getTxEpoch when the work began; `existingOnly`: never makes a record, as for one dropped
 *   since it was read; `onlyIf`: written only where the record as it stands now, as the write comes, passes
 * @returns {Promise<TxMeta | null | undefined>} the record as written; nothing where nothing was
 */
export async function patchTxMeta(hash, patch, { epoch, fence, lock: writeLock, useDefaultFence = true, existingOnly = false, onlyIf } = {}) {
  if (!hash) return;
  let settled = null;
  let written = null;
  await guardedMutate({ epoch, fence, lock: writeLock, useDefaultFence }, async (current) => {
    if (isForgotten(current[hash])) return;
    if (existingOnly && !current[hash]) return;
    if (typeof onlyIf === "function" && !onlyIf(current[hash] ?? {})) return;
    const prev = current[hash] ?? {};
    const terminal = prev.status === "executed" || prev.status === "failed";
    const weaker = patch.status && patch.status !== "executed" && patch.status !== "failed";
    const clearsRemoval = patch.status && !["unknown", "removed", "unsent", "not_sent"].includes(patch.status);
    let nextPatch = clearsRemoval ? { ...patch, recoveryReason: undefined, removedAt: undefined } : patch;
    // Don't send never marks one that went already.
    if (terminal && "dontSendAt" in nextPatch) {
      const { dontSendAt: _late, ...rest } = nextPatch;
      nextPatch = rest;
    }
    current[hash] = terminal && weaker
      ? { ...prev, lastCheckedAt: patch.lastCheckedAt ?? prev.lastCheckedAt }
      : { ...prev, ...nextPatch };
    // Derive terminal shielded reservation state from the live stored record
    // under the lock so a concurrent putTxMeta and reconciliation lookup never
    // erase reservationStatus: "spent".
    const nextRecord = current[hash];
    const nextTerminal = nextRecord.status === "executed" || nextRecord.status === "failed";
    const nextShielded = nextRecord.privacy === "shielded" ||
      (Array.isArray(nextRecord.pendingNullifiers) && nextRecord.pendingNullifiers.length > 0);
    if (nextTerminal && nextShielded) {
      nextRecord.reservationStatus = "spent";
      nextRecord.reservationUpdatedAt = nextRecord.reservationUpdatedAt ?? nextRecord.executedAt ?? Date.now();
    }
    // Its signed bytes, and the claim of the attempt that kept it before its
    // hand-over, last only while nothing says the node had it.
    if (!["unknown", "unsent"].includes(current[hash].status)) {
      delete current[hash].signedTx;
      delete current[hash].prePropagateAttemptId;
    }
    const settles = !terminal && (current[hash].status === "executed" || current[hash].status === "failed");
    if (settles && current[hash].dontSendAt) {
      delete current[hash].dontSendAt;
      current[hash].wentAfterAll = Date.now();
    }
    await setAll(prune(current, hash));
    written = current[hash];
    if (settles) settled = current[hash];
  });
  if (!settled) return written;
  for (const fn of settledListeners) {
    try {
      fn(hash, settled);
    } catch {
      // One listener's trouble is its own.
    }
  }
  return written;
}

/**
 * Remove the record a site's send attempt kept before its hand-over, once the
 * engine said it never went (`sent === false`): that attempt's own alone, and
 * only while nothing says the node had it ("unknown", or "unsent" as a look-up
 * found it absent meanwhile). Never one an earlier attempt with the same signed
 * bytes kept, nor one submitted, in the mempool, or settled.
 * @param {string} hash
 * @param {{ epoch?: number, attemptId?: string, fence?: () => boolean, lock?: any, useDefaultFence?: boolean }} [opts]
 */
export async function dropUnclearTxMeta(hash, { epoch, attemptId, fence, lock: writeLock, useDefaultFence = true } = {}) {
  if (!hash || !attemptId) return false;
  return guardedMutate({ epoch, fence, lock: writeLock, useDefaultFence, fallback: false }, async (current) => {
    const meta = current[hash];
    if (meta?.prePropagateAttemptId !== String(attemptId) || !["unknown", "unsent"].includes(meta.status)) return false;
    delete current[hash];
    await setAll(current);
    return true;
  });
}

/**
 * Forget these transactions' metadata: the chain's history says all of them.
 * Each stays forgotten: a later write to it is dropped.
 * @param {string[]} hashes
 * @param {{ epoch?: number }} [opts] - `epoch`: getTxEpoch when the work began
 */
export async function forgetTxs(hashes, { epoch, fence, lock: writeLock } = {}) {
  if (!hashes.length) return;
  return guardedMutate({ epoch, fence, lock: writeLock }, async (current) => {
    for (const hash of hashes) current[hash] = { forgotten: true };
    await setAll(prune(current));
  });
}

export async function adoptLegacyTxs(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) return 0;
  return guardedMutate({ lock: false, fallback: 0 }, async (current) => {
    const legacy = Object.entries(current).filter(([, meta]) => !meta?.walletId && !isForgotten(meta) && meta?.submittedAt != null);
    if (!legacy.length) return 0;
    for (const [hash, meta] of legacy) current[hash] = { ...meta, walletId: id };
    await setAll(current);
    return legacy.length;
  });
}

/**
 * Forget one wallet's transactions: a removed wallet's. Others' stay, and so
 * does the reset count, so their sends keep writing.
 * @param {string} walletId
 */
export async function forgetWalletTxs(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) return;
  return mutate(async () => {
    const current = await getAll();
    await setAll(Object.fromEntries(Object.entries(current).filter(([, meta]) => meta?.walletId !== id)));
  });
}

/** Forget every transaction's metadata, for a wallet reset, and count the reset. */
export async function clearTxs() {
  return mutate(async () => {
    await storage.set({ [STORAGE_KEYS.TXS_EPOCH]: (await readEpoch()) + 1 });
    await storage.remove(STORAGE_KEYS.TXS);
  });
}

/**
 * @param {string} hash
 * @returns {Promise<TxMeta|null>}
 */
export async function getTxMeta(hash) {
  if (!hash) return null;
  const meta = (await getAll())[hash];
  return meta && !isForgotten(meta) ? meta : null;
}

/**
 * List transaction metadata ordered by newest first.
 *
 * NOTE: The store is pruned to a small fixed size (see `prune()`), so this
 * is safe to call frequently from UI rendering.
 *
 * @param {{ nodeUrl?: string, walletId?: string, limit?: number }} [opts] -
 *   `walletId`: that wallet's only (a locked wallet's "" lists none)
 * @returns {Promise<Array<{hash: string} & TxMeta>>}
 */
export async function listTxs(opts = {}) {
  const nodeUrl = typeof opts.nodeUrl === "string" && opts.nodeUrl.length ? opts.nodeUrl : null;
  const limit = Number.isFinite(Number(opts.limit)) ? Math.max(0, Number(opts.limit)) : null;

  const current = await getAll();
  let entries = Object.entries(current)
    .filter(([, meta]) => !isForgotten(meta))
    .map(([hash, meta]) => ({ hash, ...meta }));

  if (nodeUrl) {
    entries = entries.filter((e) => String(e.nodeUrl ?? "") === nodeUrl);
  }
  if (typeof opts.walletId === "string") {
    entries = entries.filter((e) => Boolean(opts.walletId) && e.walletId === opts.walletId);
  }

  entries.sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0));

  if (typeof limit === "number") {
    return entries.slice(0, limit);
  }
  return entries;
}
