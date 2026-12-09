import { beforeEach, describe, expect, it } from "vitest";

import { ERROR_CODES } from "../shared/errors.js";
import { STORAGE_KEYS } from "../shared/storage.js";
import {
  RECEIPTS_MAX,
  RECEIPT_TTL_MS,
  canonicalJson,
  lookupConnectReceipt,
  markConnectReceiptUnknown,
  putConnectReceipt,
  receiptParamsHash,
  releaseConnectReceipt,
  replayConnectReceipt,
  reserveConnectReceipt,
} from "./connectReceipts.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

const KEY = { walletId: "W1", vaultRevision: "0:v2(a)", origin: "https://app.example", method: "dusk_sendTransaction", requestId: "req-1" };

beforeEach(() => {
  globalThis.localStorage = memoryStorage();
});

describe("connect receipts", () => {
  it("hashes canonical params independent of key order and bound to method and expected context", async () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: undefined }] })).toBe('{"a":[2,{"d":3}],"b":1}');
    const a = await receiptParamsHash({ method: "dusk_signAuth", params: { nonce: "n", statement: "s" } });
    const b = await receiptParamsHash({ method: "dusk_signAuth", params: { statement: "s", nonce: "n" } });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(await receiptParamsHash({ method: "dusk_signMessage", params: { nonce: "n", statement: "s" } })).not.toBe(a);
    expect(await receiptParamsHash({ method: "dusk_signAuth", params: { nonce: "n", statement: "s" }, expected: { chainId: "dusk:1" } })).not.toBe(a);
  });

  it("replays a matching receipt, refuses conflicting reuse with -32602, and keys on wallet, vault revision, origin, method and requestId", () => {
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "miss" });
    expect(putConnectReceipt(KEY, "h1", { hash: "abc" })).toBe(true);
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "hit", result: { hash: "abc" } });
    expect(lookupConnectReceipt(KEY, "h2")).toEqual({ status: "conflict" });
    expect(() => replayConnectReceipt(KEY, "h2")).toThrow(expect.objectContaining({ code: ERROR_CODES.INVALID_PARAMS }));
    for (const field of ["walletId", "vaultRevision", "origin", "method", "requestId"]) {
      expect(lookupConnectReceipt({ ...KEY, [field]: "other" }, "h1"), field).toEqual({ status: "miss" });
    }
    // No wallet or revision: never a receipt.
    expect(putConnectReceipt({ ...KEY, walletId: "" }, "h1", 1)).toBe(false);
    expect(lookupConnectReceipt({ ...KEY, vaultRevision: "" }, "h1")).toEqual({ status: "miss" });
  });

  it("expires after the TTL, keeps at most RECEIPTS_MAX entries, and fails closed without overwriting corrupt or unreadable storage", () => {
    const now = 1_000_000;
    putConnectReceipt(KEY, "h1", "r", { now });
    expect(lookupConnectReceipt(KEY, "h1", { now: now + RECEIPT_TTL_MS - 1 }).status).toBe("hit");
    expect(lookupConnectReceipt(KEY, "h1", { now: now + RECEIPT_TTL_MS }).status).toBe("miss");

    for (let i = 0; i < RECEIPTS_MAX + 5; i++) putConnectReceipt({ ...KEY, requestId: `r${i}` }, "h", i, { now });
    const stored = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.WEB_CONNECT_RECEIPTS));
    expect(stored.entries).toHaveLength(RECEIPTS_MAX);
    expect(lookupConnectReceipt({ ...KEY, requestId: "r0" }, "h", { now }).status).toBe("miss");
    expect(lookupConnectReceipt({ ...KEY, requestId: `r${RECEIPTS_MAX + 4}` }, "h", { now })).toEqual({ status: "hit", result: RECEIPTS_MAX + 4 });

    // Corrupt, empty-string, or malformed-entry ledgers MUST fail closed and never be overwritten as empty.
    for (const damaged of [
      "{not json",
      "",
      JSON.stringify({ v: 1, entries: [{ k: JSON.stringify(["W1", "0:v2(a)", "https://app.example", "dusk_sendTransaction", "req-1"]), h: "h1", s: "pending" }] }),
    ]) {
      globalThis.localStorage.setItem(STORAGE_KEYS.WEB_CONNECT_RECEIPTS, damaged);
      expect(lookupConnectReceipt(KEY, "h1"), damaged || "(empty)").toEqual({ status: "unreadable" });
      expect(() => replayConnectReceipt(KEY, "h1"), damaged || "(empty)").toThrow(expect.objectContaining({ code: ERROR_CODES.INTERNAL }));
      expect(reserveConnectReceipt(KEY, "h1"), damaged || "(empty)").toBe(false);
      expect(putConnectReceipt(KEY, "h1", "again"), damaged || "(empty)").toBe(false);
      expect(globalThis.localStorage.getItem(STORAGE_KEYS.WEB_CONNECT_RECEIPTS), damaged || "(empty)").toBe(damaged);
    }
  });

  it("reserves pending send receipts fail-closed, transitions to done/unknown, and releases only pending", () => {
    expect(reserveConnectReceipt(KEY, "h1")).toBe(true);
    // Duplicate reserve refuses cleanly.
    expect(reserveConnectReceipt(KEY, "h1")).toBe(false);
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "unknown", hash: "" });
    expect(() => replayConnectReceipt(KEY, "h2")).toThrow(expect.objectContaining({ code: ERROR_CODES.INVALID_PARAMS }));

    // Release clears pending when nothing left the device.
    expect(releaseConnectReceipt(KEY, "h2")).toBe(false);
    expect(releaseConnectReceipt(KEY, "h1")).toBe(true);
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "miss" });

    // Unknown outcome preserves hash and cannot be released as pending.
    expect(reserveConnectReceipt(KEY, "h1")).toBe(true);
    expect(markConnectReceiptUnknown(KEY, "h1", { hash: "ab".repeat(32) })).toBe(true);
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "unknown", hash: "ab".repeat(32) });
    expect(releaseConnectReceipt(KEY, "h1")).toBe(false);
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "unknown", hash: "ab".repeat(32) });

    // Fail-closed when storage refuses reads or writes.
    const prev = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(lookupConnectReceipt(KEY, "h1")).toEqual({ status: "unreadable" });
    expect(reserveConnectReceipt({ ...KEY, requestId: "req-read-fail" }, "h1")).toBe(false);
    globalThis.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    expect(reserveConnectReceipt({ ...KEY, requestId: "req-fail" }, "h1")).toBe(false);
    globalThis.localStorage = prev;
  });
});
