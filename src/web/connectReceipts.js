// Post-authorization idempotency receipts for standalone web `/connect.html`.
//
// A signing/sending request that was approved and executed leaves a receipt keyed by
// (walletId, vaultRevision, origin, method, requestId) with a SHA-256 of its canonical
// params. For sends, a `"pending"` receipt is durably reserved under WALLET_LIFECYCLE_LOCK
// BEFORE handing off to the engine (fail-closed if storage refuses), upgraded to `"done"`
// on success, released ONLY when the engine proves nothing left the device (`sent === false`),
// or marked `"unknown"` when broadcast outcome is unclear. A matching retry replays `"done"`
// without signing again, surfaces `"pending"`/`"unknown"` as outcome-unknown (never re-prompts
// or double-pays), and rejects conflicting params with `-32602`.
//
// Reads and writes are synchronous `localStorage` operations that callers MUST run
// while holding WALLET_LIFECYCLE_LOCK (Web Locks are not re-entrant, so this module
// never takes the lock itself). Bounded to RECEIPTS_MAX entries and RECEIPT_TTL_MS;
// cleared with every wallet reset or wallet removal (walletReset.js), and stale after
// any vault change because the vault revision is part of the key.

import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { sha256Hex } from "../shared/bytes.js";
import { STORAGE_KEYS } from "../shared/storage.js";

export const RECEIPTS_MAX = 100;
export const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

/** Methods whose approved outcome gets a receipt: the ones that sign or send. */
export const RECEIPT_METHODS = /*#__PURE__*/ new Set(["dusk_sendTransaction", "dusk_signMessage", "dusk_signTypedData", "dusk_signAuth"]);

const KEY = STORAGE_KEYS.WEB_CONNECT_RECEIPTS;

/** Deterministic JSON: object keys sorted, arrays in order, `undefined` members dropped. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    const json = JSON.stringify(value);
    return json === undefined ? "null" : json;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

/** SHA-256 (hex) of the canonical JSON of what a request binds: its method, params and expected context. */
export function receiptParamsHash({ method, params, expected }) {
  return sha256Hex(new TextEncoder().encode(canonicalJson({ method, params: params ?? null, expected: expected ?? null })));
}

const keyOf = ({ walletId, vaultRevision, origin, method, requestId }) =>
  JSON.stringify([String(walletId ?? ""), String(vaultRevision ?? ""), String(origin ?? ""), String(method ?? ""), String(requestId ?? "")]);

const entryStateOf = (e) => (e?.s === "pending" || e?.s === "unknown" ? e.s : "done");

function readEntriesStrict(now) {
  let raw;
  try {
    const ls = globalThis.localStorage;
    if (!ls || typeof ls.getItem !== "function") return { ok: false, entries: [] };
    raw = ls.getItem(KEY);
  } catch {
    return { ok: false, entries: [] };
  }
  if (raw === null) return { ok: true, entries: [] };
  if (typeof raw !== "string" || !raw) return { ok: false, entries: [] };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1 || !Array.isArray(parsed.entries)) {
      return { ok: false, entries: [] };
    }
    for (const e of parsed.entries) {
      if (
        !e ||
        typeof e !== "object" ||
        typeof e.k !== "string" ||
        typeof e.h !== "string" ||
        !Number.isFinite(e.at) ||
        (e.s !== undefined && e.s !== "done" && e.s !== "pending" && e.s !== "unknown")
      ) {
        return { ok: false, entries: [] };
      }
    }
    const entries = parsed.entries.filter((e) => now - e.at < RECEIPT_TTL_MS && e.at <= now + 60_000);
    return { ok: true, entries };
  } catch {
    return { ok: false, entries: [] };
  }
}

function writeEntries(entries) {
  const kept = entries.slice(-RECEIPTS_MAX);
  const serialized = JSON.stringify({ v: 1, entries: kept });
  try {
    const ls = globalThis.localStorage;
    if (!ls || typeof ls.setItem !== "function") return false;
    ls.setItem(KEY, serialized);
    return ls.getItem(KEY) === serialized;
  } catch {
    return false;
  }
}

/**
 * The receipt for a request, if any. Caller holds WALLET_LIFECYCLE_LOCK.
 * @returns {{ status: "miss" } | { status: "hit", result: unknown } | { status: "unknown", hash: string } | { status: "conflict" } | { status: "unreadable" }}
 */
export function lookupConnectReceipt(keyParts, paramsHash, { now = Date.now() } = {}) {
  if (!keyParts?.walletId || !keyParts?.vaultRevision) return { status: "miss" };
  const read = readEntriesStrict(now);
  if (!read.ok) return { status: "unreadable" };
  const k = keyOf(keyParts);
  const entry = read.entries.find((e) => e.k === k);
  if (!entry) return { status: "miss" };
  if (entry.h !== paramsHash) return { status: "conflict" };
  const state = entryStateOf(entry);
  if (state === "pending" || state === "unknown") {
    return { status: "unknown", hash: typeof entry.hash === "string" ? entry.hash : "" };
  }
  return { status: "hit", result: entry.r === undefined ? null : entry.r };
}

/** `lookupConnectReceipt`, throwing -32602 on a conflicting reuse and INTERNAL on an unreadable ledger. */
export function replayConnectReceipt(keyParts, paramsHash, opts) {
  const found = lookupConnectReceipt(keyParts, paramsHash, opts);
  if (found.status === "conflict") {
    throw rpcError(ERROR_CODES.INVALID_PARAMS, "Conflicting reuse of requestId with different parameters");
  }
  if (found.status === "unreadable") {
    throw rpcError(ERROR_CODES.INTERNAL, "Could not read request history from browser storage. Nothing was sent.", { sent: false });
  }
  return found;
}

/**
 * Reserves a `"pending"` receipt BEFORE engine handoff (fail-closed: aborts on unreadable/corrupt
 * storage, duplicate entry, or read-back mismatch). Caller holds WALLET_LIFECYCLE_LOCK.
 */
export function reserveConnectReceipt(keyParts, paramsHash, { now = Date.now() } = {}) {
  if (!keyParts?.walletId || !keyParts?.vaultRevision) return false;
  const read = readEntriesStrict(now);
  if (!read.ok) return false;
  const k = keyOf(keyParts);
  if (read.entries.some((e) => e.k === k)) return false;
  read.entries.push({ k, h: String(paramsHash), s: "pending", at: now });
  return writeEntries(read.entries);
}

/** Records an executed request's result (`"done"`). Caller holds WALLET_LIFECYCLE_LOCK. */
export function putConnectReceipt(keyParts, paramsHash, result, { now = Date.now() } = {}) {
  if (!keyParts?.walletId || !keyParts?.vaultRevision) return false;
  const read = readEntriesStrict(now);
  if (!read.ok) return false;
  const k = keyOf(keyParts);
  const entries = read.entries.filter((e) => e.k !== k);
  entries.push({ k, h: String(paramsHash), s: "done", r: result === undefined ? null : result, at: now });
  return writeEntries(entries);
}

/**
 * Attaches the built transaction hash to a `"pending"` receipt right before broadcast,
 * keeping its state `"pending"` so clean pre-broadcast/refusal errors (`sent === false`)
 * can still release it while abrupt crashes mid-propagate still expose the hash on lookup.
 * Caller holds WALLET_LIFECYCLE_LOCK.
 */
export function attachConnectReceiptHash(keyParts, paramsHash, hash, { now = Date.now() } = {}) {
  const cleanHash = typeof hash === "string" && hash ? hash : "";
  if (!cleanHash || !keyParts?.walletId || !keyParts?.vaultRevision) return false;
  const read = readEntriesStrict(now);
  if (!read.ok) return false;
  const k = keyOf(keyParts);
  const idx = read.entries.findIndex((e) => e.k === k && e.h === String(paramsHash) && e.s === "pending");
  if (idx < 0) return false;
  read.entries[idx] = { ...read.entries[idx], hash: cleanHash };
  return writeEntries(read.entries);
}

/** Marks a reserved/attempted request's outcome `"unknown"` (preserving any known tx hash). Caller holds WALLET_LIFECYCLE_LOCK. */
export function markConnectReceiptUnknown(keyParts, paramsHash, { hash = "", now = Date.now() } = {}) {
  if (!keyParts?.walletId || !keyParts?.vaultRevision) return false;
  const read = readEntriesStrict(now);
  if (!read.ok) return false;
  const k = keyOf(keyParts);
  const entries = read.entries.filter((e) => e.k !== k);
  const cleanHash = typeof hash === "string" && hash ? hash : "";
  entries.push({ k, h: String(paramsHash), s: "unknown", ...(cleanHash ? { hash: cleanHash } : {}), at: now });
  return writeEntries(entries);
}

/**
 * Releases a `"pending"` receipt ONLY when nothing was sent (`sent === false`).
 * Never removes a `"done"` or `"unknown"` entry. Caller holds WALLET_LIFECYCLE_LOCK.
 */
export function releaseConnectReceipt(keyParts, paramsHash, { now = Date.now() } = {}) {
  if (!keyParts?.walletId || !keyParts?.vaultRevision) return false;
  const read = readEntriesStrict(now);
  if (!read.ok) return false;
  const k = keyOf(keyParts);
  const next = read.entries.filter((e) => !(e.k === k && e.h === String(paramsHash) && e.s === "pending"));
  if (next.length === read.entries.length) return false;
  return writeEntries(next);
}
