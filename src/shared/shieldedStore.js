// Shielded note storage (IndexedDB)
// - Persist a per-network, per-profile note map for shielded balance computation.
// - Persist a sync cursor (bookmark + block height) so subsequent syncs are incremental.
//
// We intentionally use IndexedDB because chrome.storage is size-limited.

import { database, result, epochWrite } from "./idb.js";
import { bytesToHex, hexToBytes } from "./bytes.js";

const DB_NAME = "dusk_shielded_v1";
const DB_VERSION = 2;

const STORE_META = "meta";
const STORE_NOTES = "notes";
const STORE_SPENT = "spent";
const STORE_PENDING = "pending";
const RESET_EPOCH_KEY = "__reset_epoch__";
const walletEpochKey = (walletId) => `__wallet_epoch__::${String(walletId || "")}`;

export class StaleShieldedEpochError extends Error {
  constructor() {
    super("Shielded store was reset while syncing");
    this.name = "StaleShieldedEpochError";
  }
}

const openDb = database(DB_NAME, DB_VERSION, {
  [STORE_META]: ["ownerKey", { byNetwork: "networkKey" }],
  [STORE_NOTES]: ["id", { byOwner: "ownerKey" }],
  [STORE_SPENT]: ["id", { byOwner: "ownerKey" }],
  [STORE_PENDING]: ["id", { byOwner: "ownerKey", byOwnerTx: ["ownerKey", "txHash"] }],
});

async function readMeta(key) {
  const db = await openDb();
  return result(db.transaction(STORE_META).objectStore(STORE_META).get(key));
}

async function readEpochKey(key) {
  return Number((await readMeta(key))?.epoch) || 0;
}

export const getShieldedEpoch = () => readEpochKey(RESET_EPOCH_KEY);

export function getWalletShieldedEpoch(walletId) {
  const id = String(walletId ?? "").trim();
  return id ? readEpochKey(walletEpochKey(id)) : Promise.resolve(0);
}

function runEpochWriteTx(db, stores, { signal, expectedEpoch, walletId, expectedWalletEpoch, errorMessage }, write) {
  const checks = [];
  if (Number.isInteger(expectedEpoch)) checks.push([RESET_EPOCH_KEY, expectedEpoch]);
  const id = String(walletId ?? "").trim();
  if (id && Number.isInteger(expectedWalletEpoch)) checks.push([walletEpochKey(id), expectedWalletEpoch]);
  return epochWrite(db, stores, { meta: STORE_META, checks, stale: StaleShieldedEpochError, signal, errorMessage }, write);
}

function ownerKey(networkKey, walletId, profileIndex) {
  // IMPORTANT: Shielded note caches must be wallet-specific.
  const wid = String(walletId || "").trim();
  return `${String(networkKey)}::${wid}::${Number(profileIndex)}`;
}

function noteId(ownerKeyStr, noteKeyHex) {
  return `${ownerKeyStr}::${String(noteKeyHex)}`;
}

function asBigIntString(v) {
  try {
    return v === undefined || v === null ? "" : BigInt(v).toString();
  } catch {
    return "";
  }
}

function parseBigIntString(s, fallback = 0n) {
  try {
    if (typeof s !== "string" || !s) return fallback;
    return BigInt(s);
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

export async function getShieldedMeta(networkKey, walletId, profileIndex = 0) {
  return (await readMeta(ownerKey(networkKey, walletId, profileIndex))) ?? null;
}

export async function putShieldedMeta(networkKey, walletId, profileIndex, metaPatch, signal, expectedEpoch, expectedWalletEpoch) {
  const db = await openDb();
  const key = ownerKey(networkKey, walletId, profileIndex);

  signal?.throwIfAborted();
  let written = null;

  await runEpochWriteTx(
    db,
    [STORE_META],
    { signal, expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to write meta" },
    (tx) => {
      const metaStore = tx.objectStore(STORE_META);
      const req = metaStore.get(key);
      req.onsuccess = () => {
        const prev = req.result || {
          ownerKey: key,
          networkKey: String(networkKey),
          walletId: String(walletId || ""),
          profileIndex: Number(profileIndex),
        };
        written = {
          ...prev,
          ...metaPatch,
          ownerKey: key,
          networkKey: String(networkKey),
          walletId: String(walletId || ""),
          profileIndex: Number(profileIndex),
          updatedAt: Date.now(),
        };
        metaStore.put(written);
      };
    }
  );

  return written;
}

export async function ensureShieldedMeta(networkKey, walletId, profileIndex = 0, defaults = {}, expectedEpoch, expectedWalletEpoch) {
  let cur = await getShieldedMeta(networkKey, walletId, profileIndex);
  if (cur) return cur;

  const created = {
    ownerKey: ownerKey(networkKey, walletId, profileIndex),
    networkKey: String(networkKey),
    walletId: String(walletId || ""),
    profileIndex: Number(profileIndex),
    checkpointBookmark: asBigIntString(defaults.checkpointBookmark ?? 0n),
    checkpointBlock: asBigIntString(defaults.checkpointBlock ?? 0n),
    cursorBookmark: asBigIntString(defaults.cursorBookmark ?? defaults.checkpointBookmark ?? 0n),
    cursorBlock: asBigIntString(defaults.cursorBlock ?? defaults.checkpointBlock ?? 0n),
    updatedAt: Date.now(),
  };

  const db = await openDb();
  await runEpochWriteTx(
    db,
    [STORE_META],
    { expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to create meta" },
    (tx) => {
      // Recheck within the write transaction: a sync may have committed since the initial lookup.
      const store = tx.objectStore(STORE_META);
      const request = store.get(created.ownerKey);
      request.onsuccess = () => {
        cur = request.result;
        if (!cur) store.put(created);
      };
    }
  );
  return cur || created;
}

export function metaCursor(meta) {
  return {
    bookmark: parseBigIntString(meta?.cursorBookmark, 0n),
    block: parseBigIntString(meta?.cursorBlock, 0n),
  };
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

export async function clearNotes(networkKey, walletId, profileIndex = 0, { signal, resetMeta = false, preservePending = false, expectedEpoch, expectedWalletEpoch } = {}) {
  const db = await openDb();
  signal?.throwIfAborted();
  const ok = ownerKey(networkKey, walletId, profileIndex);
  const stores = preservePending ? [STORE_SPENT, STORE_NOTES] : [STORE_SPENT, STORE_NOTES, STORE_PENDING];
  const baseStores = resetMeta ? [...stores, STORE_META] : stores;

  await runEpochWriteTx(
    db,
    baseStores,
    { signal, expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to clear shielded cache" },
    (tx) => {
      if (resetMeta) tx.objectStore(STORE_META).delete(ok);
      for (const name of stores) {
        const req = tx.objectStore(name).index("byOwner").openCursor(IDBKeyRange.only(ok));
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
      }
    }
  );
}

export async function putNotesMap(networkKey, walletId, profileIndex, notesMap, signal, syncMeta, expectedEpoch, expectedWalletEpoch) {
  const db = await openDb();
  signal?.throwIfAborted();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  // notesMap is Map<Uint8Array, Uint8Array>
  const entries = [];
  try {
    for (const [k, v] of notesMap.entries()) {
      const keyHex = bytesToHex(k);
      const valueBytes = v instanceof Uint8Array ? v : new Uint8Array(v);
      // Clone into a standalone buffer to avoid subtle view slicing issues.
      const buf = valueBytes.buffer.slice(
        valueBytes.byteOffset,
        valueBytes.byteOffset + valueBytes.byteLength
      );
      entries.push({ keyHex, buf });
    }
  } catch {
    // If notesMap isn't iterable, just return.
    return 0;
  }

  if (!entries.length && !syncMeta) return 0;
  signal?.throwIfAborted();

  await runEpochWriteTx(
    db,
    syncMeta ? [STORE_NOTES, STORE_META] : [STORE_NOTES],
    { signal, expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to write notes" },
    (tx) => {
      const writeNotes = () => {
        const store = tx.objectStore(STORE_NOTES);
        for (const e of entries) {
          store.put({
            id: noteId(ok, e.keyHex),
            ownerKey: ok,
            networkKey: String(networkKey),
            walletId: String(walletId || ""),
            profileIndex: Number(profileIndex),
            noteKey: e.keyHex,
            noteValue: e.buf,
            updatedAt: Date.now(),
          });
        }
      };

      if (syncMeta) {
        const metaStore = tx.objectStore(STORE_META);
        const req = metaStore.get(ok);
        req.onsuccess = () => {
          metaStore.put({
            ...(req.result || null),
            ...syncMeta,
            ownerKey: ok,
            networkKey: String(networkKey),
            walletId: String(walletId || ""),
            profileIndex: Number(profileIndex),
            updatedAt: Date.now(),
          });
          writeNotes();
        };
      } else {
        writeNotes();
      }
    }
  );

  return entries.length;
}

export function getNotesMap(networkKey, walletId, profileIndex = 0) {
  return notesMap(STORE_NOTES, ownerKey(networkKey, walletId, profileIndex));
}

function rowsOf(tx, store, key, index = "byOwner") {
  return result(tx.objectStore(store).index(index).getAll(IDBKeyRange.only(key)));
}

function getPendingRowsForTx(db, ok, txHash) {
  const hash = String(txHash || "");
  return hash ? rowsOf(db.transaction(STORE_PENDING), STORE_PENDING, [ok, hash], "byOwnerTx") : [];
}

// A spend reads notes and reservations in one snapshot. A failed reservation
// read must never make reserved notes available for selection.
async function notesMap(store, owner, spendable = false) {
  const db = await openDb();
  const tx = db.transaction(spendable ? [store, STORE_PENDING] : [store]);
  const [rows, reservations] = await Promise.all([
    rowsOf(tx, store, owner),
    spendable ? rowsOf(tx, STORE_PENDING, owner) : [],
  ]);
  const pending = new Set(reservations.map(row => String(row.nullifier ?? row.noteKey ?? "")));
  const out = new Map();
  for (const row of rows) {
    const key = store === STORE_SPENT ? row.nullifier ?? row.noteKey : row.noteKey;
    if (pending.has(key) || (store === STORE_SPENT && !row.noteValue)) continue;
    try { out.set(hexToBytes(key), new Uint8Array(row.noteValue || [])); } catch {}
  }
  return out;
}

export function getSpendableNotesMap(networkKey, walletId, profileIndex = 0) {
  return notesMap(STORE_NOTES, ownerKey(networkKey, walletId, profileIndex), true);
}

export function getSpentNotesMap(networkKey, walletId, profileIndex = 0) {
  return notesMap(STORE_SPENT, ownerKey(networkKey, walletId, profileIndex));
}

async function nullifiersOf(store, owner) {
  const db = await openDb();
  const rows = await rowsOf(db.transaction(store), store, owner);
  const out = [];
  for (const row of rows) {
    try { out.push(hexToBytes(store === STORE_SPENT ? row.nullifier : row.noteKey)); } catch {}
  }
  return out;
}

export function getUnspentNullifiers(networkKey, walletId, profileIndex = 0) {
  return nullifiersOf(STORE_NOTES, ownerKey(networkKey, walletId, profileIndex));
}

export function getSpentNullifiers(networkKey, walletId, profileIndex = 0) {
  return nullifiersOf(STORE_SPENT, ownerKey(networkKey, walletId, profileIndex));
}

function nullifierHexes(nullifiers) {
  const hexes = [];
  for (const n of nullifiers || []) {
    try {
      const hex = bytesToHex(n instanceof Uint8Array ? n : new Uint8Array(n));
      if (hex) hexes.push(hex);
    } catch {}
  }
  return hexes;
}

/**
 * Store locally pending nullifiers for a submitted phoenix tx.
 * These are filtered out from spendable notes until they become spent on chain.
 * `fence`, when given, is asked right before the write: false keeps nothing
 * (the wallet that sent it was locked or reset meanwhile).
 */
export async function putPendingNullifiers(networkKey, walletId, profileIndex, nullifiers, txHash, { fence, expectedEpoch, expectedWalletEpoch } = {}) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);
  const hash = String(txHash || "");
  if (!hash) return 0;

  const rows = [];
  for (const n of nullifiers || []) {
    try {
      const u8 = n instanceof Uint8Array ? n : new Uint8Array(n);
      const hex = bytesToHex(u8);
      if (!hex) continue;
      rows.push({
        id: noteId(ok, hex),
        ownerKey: ok,
        networkKey: String(networkKey),
        walletId: String(walletId || ""),
        profileIndex: Number(profileIndex),
        nullifier: hex,
        txHash: hash,
        reservationStatus: "pending",
        createdAt: Date.now(),
        reservationUpdatedAt: Date.now(),
      });
    } catch {
      // ignore
    }
  }

  if (!rows.length) return 0;
  // Asked with no wait before the write begins, so a reset's clear comes after it or refuses it.
  if (fence && !fence()) return 0;

  try {
    await runEpochWriteTx(
      db,
      [STORE_PENDING],
      { expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to write pending" },
      (tx) => {
        const store = tx.objectStore(STORE_PENDING);
        for (const r of rows) store.put(r);
      }
    );
  } catch (err) {
    if (err instanceof StaleShieldedEpochError) return 0;
    throw err;
  }

  return rows.length;
}

/**
 * Return pending nullifiers reserved by a specific submitted tx.
 * @returns {Promise<string[]>}
 */
export async function getPendingNullifiersForTx(networkKey, walletId, profileIndex, txHash) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);
  const rows = await getPendingRowsForTx(db, ok, txHash);
  return rows.map((r) => String(r?.nullifier ?? "")).filter(Boolean);
}

/**
 * Mark tx-scoped pending rows as recoverable without making them spendable.
 */
export async function markPendingNullifiersRecoverable(networkKey, walletId, profileIndex, txHash, reason = "unknown") {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);
  const rows = await getPendingRowsForTx(db, ok, txHash);
  if (!rows.length) return 0;

  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_PENDING], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error("Failed to mark pending recoverable"));

    const store = tx.objectStore(STORE_PENDING);
    const now = Date.now();
    for (const row of rows) {
      store.put({
        ...row,
        reservationStatus: "recoverable",
        recoveryReason: String(reason || "unknown"),
        reservationUpdatedAt: now,
      });
    }
  });

  return rows.length;
}

/**
 * Explicitly release tx-scoped pending rows. This restores spendability and
 * must only be called by a deliberate recovery path, never by timeout alone.
 */
export async function clearPendingNullifiersForTx(networkKey, walletId, profileIndex, txHash) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);
  const rows = await getPendingRowsForTx(db, ok, txHash);
  if (!rows.length) return 0;

  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_PENDING], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error("Failed to clear pending tx rows"));

    const store = tx.objectStore(STORE_PENDING);
    for (const row of rows) store.delete(row.id);
  });

  return rows.length;
}

/**
 * Move notes from unspent -> spent for the provided nullifiers, and clear any
 * pending reservation for them.
 */
export async function markNullifiersSpent(networkKey, walletId, profileIndex, nullifiers, signal, expectedEpoch, expectedWalletEpoch) {
  const db = await openDb();
  signal?.throwIfAborted();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const hexes = nullifierHexes(nullifiers);
  if (!hexes.length) return 0;

  await runEpochWriteTx(
    db,
    [STORE_NOTES, STORE_SPENT, STORE_PENDING],
    { signal, expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to mark spent" },
    (tx) => {
      const notes = tx.objectStore(STORE_NOTES);
      const spent = tx.objectStore(STORE_SPENT);
      const pending = tx.objectStore(STORE_PENDING);

      for (const hex of hexes) {
        const id = noteId(ok, hex);
        const req = notes.get(id);
        req.onsuccess = () => {
          const row = req.result;
          if (row) {
            spent.put({
              id,
              ownerKey: ok,
              networkKey: String(networkKey),
              walletId: String(walletId || ""),
              profileIndex: Number(profileIndex),
              nullifier: hex,
              noteKey: row.noteKey,
              noteValue: row.noteValue,
              spentAt: Date.now(),
            });
            notes.delete(id);
          }
          pending.delete(id);
        };
      }
    }
  );

  return hexes.length;
}

/**
 * Move notes from spent -> unspent.
 */
export async function unspendNullifiers(networkKey, walletId, profileIndex, nullifiers, signal, expectedEpoch, expectedWalletEpoch) {
  const db = await openDb();
  signal?.throwIfAborted();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const hexes = nullifierHexes(nullifiers);
  if (!hexes.length) return 0;

  await runEpochWriteTx(
    db,
    [STORE_SPENT, STORE_NOTES],
    { signal, expectedEpoch, walletId, expectedWalletEpoch, errorMessage: "Failed to unspend" },
    (tx) => {
      const spent = tx.objectStore(STORE_SPENT);
      const notes = tx.objectStore(STORE_NOTES);

      for (const hex of hexes) {
        const id = noteId(ok, hex);
        const req = spent.get(id);
        req.onsuccess = () => {
          const row = req.result;
          if (row) {
            notes.put({
              id,
              ownerKey: ok,
              networkKey: String(networkKey),
              walletId: String(walletId || ""),
              profileIndex: Number(profileIndex),
              noteKey: row.noteKey ?? hex,
              noteValue: row.noteValue,
              updatedAt: Date.now(),
            });
            spent.delete(id);
          }
        };
      }
    }
  );

  return hexes.length;
}

/**
 * Forget one wallet's notes, cursors and reservations, on every network and
 * profile: a removed wallet's. Nothing of another wallet.
 * @param {string} walletId
 */
export async function forgetWalletNotes(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) return;
  const ofWallet = (key) => String(key ?? "").includes(`::${id}::`);
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_NOTES, STORE_SPENT, STORE_PENDING], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error("Failed to clear the wallet's shielded cache"));
    // Bump this wallet's durable epoch atomically with removing its rows so any late
    // in-flight write for this removed wallet aborts cleanly without disturbing other wallets.
    const metaStore = tx.objectStore(STORE_META);
    const wKey = walletEpochKey(id);
    const epochReq = metaStore.get(wKey);
    epochReq.onsuccess = () => {
      const nextEpoch = (Number(epochReq.result?.epoch ?? 0) || 0) + 1;
      metaStore.put({ ownerKey: wKey, epoch: nextEpoch });
    };
    for (const name of [STORE_META, STORE_NOTES, STORE_SPENT, STORE_PENDING]) {
      const req = tx.objectStore(name).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (ofWallet(cursor.value?.ownerKey)) cursor.delete();
        cursor.continue();
      };
    }
  });
}

/** Forget every owner's notes, cursors and reservations, for a wallet reset. */
export async function clearShieldedStore() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_NOTES, STORE_SPENT, STORE_PENDING], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error("Failed to clear the shielded cache"));
    const metaStore = tx.objectStore(STORE_META);
    const req = metaStore.get(RESET_EPOCH_KEY);
    req.onsuccess = () => {
      const nextEpoch = (Number(req.result?.epoch ?? 0) || 0) + 1;
      for (const name of [STORE_META, STORE_NOTES, STORE_SPENT, STORE_PENDING]) tx.objectStore(name).clear();
      metaStore.put({ ownerKey: RESET_EPOCH_KEY, epoch: nextEpoch });
    };
  });
}

export async function countNotes(networkKey, walletId, profileIndex = 0) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  return result(db.transaction(STORE_NOTES).objectStore(STORE_NOTES).index("byOwner").count(IDBKeyRange.only(ok)));
}
