// Shielded note storage (IndexedDB)
// - Persist a per-network, per-profile note map for shielded balance computation.
// - Persist a sync cursor (bookmark + block height) so subsequent syncs are incremental.
//
// We intentionally use IndexedDB because chrome.storage is size-limited.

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

/** Read the current durable shielded reset epoch from IndexedDB. */
export async function getShieldedEpoch() {
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META], "readonly");
    const req = tx.objectStore(STORE_META).get(RESET_EPOCH_KEY);
    req.onsuccess = () => resolve(Number(req.result?.epoch ?? 0) || 0);
    req.onerror = () => reject(req.error || new Error("Failed to read shielded epoch"));
  });
}

/** Read the per-wallet durable removal epoch from IndexedDB. */
export async function getWalletShieldedEpoch(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) return 0;
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META], "readonly");
    const req = tx.objectStore(STORE_META).get(walletEpochKey(id));
    req.onsuccess = () => resolve(Number(req.result?.epoch ?? 0) || 0);
    req.onerror = () => reject(req.error || new Error("Failed to read wallet shielded epoch"));
  });
}

const needsEpochMeta = (expectedEpoch, walletId, expectedWalletEpoch) =>
  Number.isInteger(expectedEpoch) || (Boolean(String(walletId ?? "").trim()) && Number.isInteger(expectedWalletEpoch));

// Check the durable reset epoch (and optional per-wallet epoch) as the first
// request(s) in a readwrite transaction; aborting on mismatch rolls back all
// operations queued in the same transaction.
function checkEpochInTx(tx, expectedEpoch, onStale, { walletId = "", expectedWalletEpoch } = {}) {
  const abortIfStale = (actual, expected) => {
    if (actual !== expected) {
      onStale();
      try {
        tx.abort();
      } catch {}
    }
  };
  if (Number.isInteger(expectedEpoch)) {
    const req = tx.objectStore(STORE_META).get(RESET_EPOCH_KEY);
    req.onsuccess = () => abortIfStale(Number(req.result?.epoch ?? 0) || 0, expectedEpoch);
  }
  const wid = String(walletId ?? "").trim();
  if (wid && Number.isInteger(expectedWalletEpoch)) {
    const wreq = tx.objectStore(STORE_META).get(walletEpochKey(wid));
    wreq.onsuccess = () => abortIfStale(Number(wreq.result?.epoch ?? 0) || 0, expectedWalletEpoch);
  }
}

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null;

function abortWithSignal(tx, signal) {
  if (!signal) return;
  const abort = () => { try { tx.abort(); } catch {} }; // Already committed/aborted is harmless.
  const cleanup = () => signal.removeEventListener("abort", abort);
  tx.addEventListener("complete", cleanup, { once: true });
  tx.addEventListener("abort", cleanup, { once: true });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
}

function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this environment"));
      return;
    }

    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;

      // meta: one row per (networkKey, walletId, profileIndex)
      if (!db.objectStoreNames.contains(STORE_META)) {
        const meta = db.createObjectStore(STORE_META, { keyPath: "ownerKey" });
        meta.createIndex("byNetwork", "networkKey", { unique: false });
      }

      // notes: one row per note, keyed by `${ownerKey}::${noteKeyHex}` where ownerKey includes walletId
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const notes = db.createObjectStore(STORE_NOTES, { keyPath: "id" });
        notes.createIndex("byOwner", "ownerKey", { unique: false });
      }

      // spent: one row per spent note (kept so we can "unspend" on reorg)
      if (!db.objectStoreNames.contains(STORE_SPENT)) {
        const spent = db.createObjectStore(STORE_SPENT, { keyPath: "id" });
        spent.createIndex("byOwner", "ownerKey", { unique: false });
      }

      // pending: nullifiers reserved by locally submitted phoenix txs
      // (prevents double-spend before the chain marks them as spent)
      if (!db.objectStoreNames.contains(STORE_PENDING)) {
        const pending = db.createObjectStore(STORE_PENDING, { keyPath: "id" });
        pending.createIndex("byOwner", "ownerKey", { unique: false });
        // Query pending nullifiers by tx hash for a given owner.
        // IndexedDB supports compound index keys.
        pending.createIndex("byOwnerTx", ["ownerKey", "txHash"], { unique: false });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
  });

  return dbPromise;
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
  const db = await openDb();
  const key = ownerKey(networkKey, walletId, profileIndex);

  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META], "readonly");
    const store = tx.objectStore(STORE_META);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error("Failed to read meta"));
  });
}

export async function putShieldedMeta(networkKey, walletId, profileIndex, metaPatch, signal, expectedEpoch, expectedWalletEpoch) {
  const db = await openDb();
  const key = ownerKey(networkKey, walletId, profileIndex);

  signal?.throwIfAborted();
  let written = null;
  let staleEpoch = false;

  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to write meta"));
    abortWithSignal(tx, signal);
    checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });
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
  });

  return written;
}

export async function ensureShieldedMeta(networkKey, walletId, profileIndex = 0, defaults = {}, expectedEpoch, expectedWalletEpoch) {
  let cur = await getShieldedMeta(networkKey, walletId, profileIndex);
  if (cur) return cur;

  // defaults:
  // - checkpointBookmark, checkpointBlock
  // - cursorBookmark, cursorBlock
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
  let staleEpoch = false;
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () =>
      reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to create meta"));
    checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });
    // Recheck within the write transaction: a sync may have committed since
    // the initial lookup. Never replace its cursor/anchor with defaults.
    const store = tx.objectStore(STORE_META);
    const request = store.get(created.ownerKey);
    request.onsuccess = () => {
      cur = request.result;
      if (!cur) store.put(created);
    };
  });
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
  const stores = [STORE_SPENT, STORE_NOTES];
  if (!preservePending) stores.push(STORE_PENDING);
  const txStores = resetMeta || needsEpochMeta(expectedEpoch, walletId, expectedWalletEpoch) ? [...stores, STORE_META] : stores;
  let staleEpoch = false;

  // Clear notes and their cursor atomically. Reorg recovery keeps reservations
  // until the transaction lifecycle decides whether they can be released.
  await new Promise((resolve, reject) => {
    const tx = db.transaction(txStores, "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to clear shielded cache"));
    abortWithSignal(tx, signal);
    checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });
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
  });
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

  const needsMetaStore = Boolean(syncMeta) || needsEpochMeta(expectedEpoch, walletId, expectedWalletEpoch);
  let staleEpoch = false;

  // Discovered notes must never be committed without their matching chain anchor,
  // and previous metadata + reset/wallet epochs are checked inside the same write transaction.
  await new Promise((resolve, reject) => {
    const tx = db.transaction(needsMetaStore ? [STORE_NOTES, STORE_META] : [STORE_NOTES], "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to write notes"));
    abortWithSignal(tx, signal);
    checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });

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
        const previousMeta = req.result || null;
        metaStore.put({
          ...previousMeta,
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
  });

  return entries.length;
}

export async function getNotesMap(networkKey, walletId, profileIndex = 0) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NOTES], "readonly");
    const store = tx.objectStore(STORE_NOTES);
    const index = store.index("byOwner");
    const req = index.getAll(IDBKeyRange.only(ok));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Failed to read notes"));
  });

  const out = new Map();
  for (const r of rows) {
    try {
      const k = hexToBytes(r.noteKey);
      const v = r.noteValue instanceof ArrayBuffer ? new Uint8Array(r.noteValue) : new Uint8Array(r.noteValue || []);
      out.set(k, v);
    } catch {
      // ignore bad rows
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// helpers (spent/pending tracking)
// ---------------------------------------------------------------------------

function makeId(ownerKeyStr, nullifierHex) {
  return noteId(ownerKeyStr, nullifierHex);
}

async function getPendingRows(db, ok) {
  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_PENDING], "readonly");
    const store = tx.objectStore(STORE_PENDING);
    const index = store.index("byOwner");
    const req = index.getAll(IDBKeyRange.only(ok));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Failed to read pending"));
  });
}

async function getPendingRowsForTx(db, ok, txHash) {
  const hash = String(txHash || "");
  if (!hash) return [];

  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_PENDING], "readonly");
    const store = tx.objectStore(STORE_PENDING);
    const index = store.index("byOwnerTx");
    const req = index.getAll(IDBKeyRange.only([ok, hash]));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Failed to read pending tx rows"));
  });
}

/**
 * Returns a Map of spendable notes (unspent notes minus locally pending nullifiers).
 */
export async function getSpendableNotesMap(networkKey, walletId, profileIndex = 0) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const [rows, pendingRows] = await Promise.all([
    new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_NOTES], "readonly");
      const store = tx.objectStore(STORE_NOTES);
      const index = store.index("byOwner");
      const req = index.getAll(IDBKeyRange.only(ok));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error || new Error("Failed to read notes"));
    }),
    getPendingRows(db, ok).catch(() => []),
  ]);

  const pending = new Set();
  for (const r of pendingRows) {
    const h = String(r?.nullifier ?? r?.noteKey ?? "");
    if (h) pending.add(h);
  }

  const out = new Map();
  for (const r of rows) {
    try {
      const keyHex = String(r.noteKey || "");
      if (keyHex && pending.has(keyHex)) continue;
      const k = hexToBytes(keyHex);
      const v = r.noteValue instanceof ArrayBuffer ? new Uint8Array(r.noteValue) : new Uint8Array(r.noteValue || []);
      out.set(k, v);
    } catch {
      // ignore bad rows
    }
  }

  return out;
}

/**
 * List all currently cached unspent nullifiers for this owner.
 * @returns {Promise<Uint8Array[]>}
 */
export async function getUnspentNullifiers(networkKey, walletId, profileIndex = 0) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NOTES], "readonly");
    const store = tx.objectStore(STORE_NOTES);
    const index = store.index("byOwner");
    const req = index.getAll(IDBKeyRange.only(ok));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Failed to read notes"));
  });

  const out = [];
  for (const r of rows) {
    try {
      out.push(hexToBytes(r.noteKey));
    } catch {
      // ignore
    }
  }
  return out;
}

/**
 * The owner's spent notes, as getNotesMap gives the unspent ones: nullifier
 * to the note tree leaf, for the shielded history.
 * @returns {Promise<Map<Uint8Array, Uint8Array>>}
 */
export async function getSpentNotesMap(networkKey, walletId, profileIndex = 0) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_SPENT], "readonly");
    const req = tx.objectStore(STORE_SPENT).index("byOwner").getAll(IDBKeyRange.only(ok));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Failed to read spent"));
  });

  const out = new Map();
  for (const r of rows) {
    try {
      if (!r.noteValue) continue;
      const v = r.noteValue instanceof ArrayBuffer ? new Uint8Array(r.noteValue) : new Uint8Array(r.noteValue);
      out.set(hexToBytes(r.nullifier ?? r.noteKey), v);
    } catch {
      // ignore bad rows
    }
  }
  return out;
}

/**
 * List all cached spent nullifiers for this owner.
 * @returns {Promise<Uint8Array[]>}
 */
export async function getSpentNullifiers(networkKey, walletId, profileIndex = 0) {
  const db = await openDb();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_SPENT], "readonly");
    const store = tx.objectStore(STORE_SPENT);
    const index = store.index("byOwner");
    const req = index.getAll(IDBKeyRange.only(ok));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Failed to read spent"));
  });

  const out = [];
  for (const r of rows) {
    try {
      out.push(hexToBytes(r.nullifier));
    } catch {
      // ignore
    }
  }
  return out;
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
        id: makeId(ok, hex),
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

  let staleEpoch = false;
  const stores = needsEpochMeta(expectedEpoch, walletId, expectedWalletEpoch) ? [STORE_PENDING, STORE_META] : [STORE_PENDING];
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(stores, "readwrite");
      tx.oncomplete = () => resolve(true);
      tx.onerror = tx.onabort = () =>
        reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to write pending"));
      checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });
      const store = tx.objectStore(STORE_PENDING);
      for (const r of rows) store.put(r);
    });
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

  const hexes = [];
  for (const n of nullifiers || []) {
    try {
      const u8 = n instanceof Uint8Array ? n : new Uint8Array(n);
      const hex = bytesToHex(u8);
      if (hex) hexes.push(hex);
    } catch {
      // ignore
    }
  }
  if (!hexes.length) return 0;

  let staleEpoch = false;
  const stores = needsEpochMeta(expectedEpoch, walletId, expectedWalletEpoch)
    ? [STORE_NOTES, STORE_SPENT, STORE_PENDING, STORE_META]
    : [STORE_NOTES, STORE_SPENT, STORE_PENDING];

  await new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () =>
      reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to mark spent"));
    abortWithSignal(tx, signal);
    checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });

    const notes = tx.objectStore(STORE_NOTES);
    const spent = tx.objectStore(STORE_SPENT);
    const pending = tx.objectStore(STORE_PENDING);

    for (const hex of hexes) {
      const id = makeId(ok, hex);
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
        // Always clear pending reservation if present.
        pending.delete(id);
      };
      req.onerror = () => {
        if (staleEpoch) return;
        // still clear pending best-effort
        try {
          pending.delete(id);
        } catch {}
      };
    }
  });

  return hexes.length;
}

/**
 * Move notes from spent -> unspent.
 */
export async function unspendNullifiers(networkKey, walletId, profileIndex, nullifiers, signal, expectedEpoch, expectedWalletEpoch) {
  const db = await openDb();
  signal?.throwIfAborted();
  const ok = ownerKey(networkKey, walletId, profileIndex);

  const hexes = [];
  for (const n of nullifiers || []) {
    try {
      const u8 = n instanceof Uint8Array ? n : new Uint8Array(n);
      const hex = bytesToHex(u8);
      if (hex) hexes.push(hex);
    } catch {
      // ignore
    }
  }
  if (!hexes.length) return 0;

  let staleEpoch = false;
  const stores = needsEpochMeta(expectedEpoch, walletId, expectedWalletEpoch)
    ? [STORE_SPENT, STORE_NOTES, STORE_META]
    : [STORE_SPENT, STORE_NOTES];

  await new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () =>
      reject(staleEpoch ? new StaleShieldedEpochError() : tx.error || new Error("Failed to unspend"));
    abortWithSignal(tx, signal);
    checkEpochInTx(tx, expectedEpoch, () => { staleEpoch = true; }, { walletId, expectedWalletEpoch });

    const spent = tx.objectStore(STORE_SPENT);
    const notes = tx.objectStore(STORE_NOTES);

    for (const hex of hexes) {
      const id = makeId(ok, hex);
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
  });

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

  const n = await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NOTES], "readonly");
    const store = tx.objectStore(STORE_NOTES);
    const index = store.index("byOwner");
    const req = index.count(IDBKeyRange.only(ok));
    req.onsuccess = () => resolve(Number(req.result || 0));
    req.onerror = () => reject(req.error || new Error("Failed to count notes"));
  });

  return n;
}
