import { memoryStorage } from "./fixtures/memoryStorage.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("txStore", () => {
  let prevLocalStorage = null;

  beforeEach(() => {
    prevLocalStorage = globalThis.localStorage ?? null;
    globalThis.localStorage = memoryStorage();
  });

  afterEach(() => {
    if (prevLocalStorage) globalThis.localStorage = prevLocalStorage;
    else delete globalThis.localStorage;
  });

  it("preserves expanded lifecycle and Phoenix reservation fields", async () => {
    const { getTxMeta, listTxs, patchTxMeta, putTxMeta } = await import("./txStore.js");

    await putTxMeta("hash-1", {
      origin: "Wallet",
      nodeUrl: "https://testnet.nodes.dusk.network",
      kind: "transfer",
      privacy: "shielded",
      pendingNullifiers: ["aa", "bb"],
      reservationStatus: "pending",
      reservationUpdatedAt: 10,
      submittedAt: 1,
      status: "submitted",
    });

    await patchTxMeta("hash-1", {
      status: "mempool",
      mempoolSeenAt: 20,
      lastCheckedAt: 20,
    });

    await patchTxMeta("hash-1", {
      status: "unknown",
      recoveryReason: "watcher_timeout",
      lastCheckedAt: 30,
    });

    const meta = await getTxMeta("hash-1");
    expect(meta).toMatchObject({
      status: "unknown",
      privacy: "shielded",
      pendingNullifiers: ["aa", "bb"],
      reservationStatus: "pending",
      recoveryReason: "watcher_timeout",
      mempoolSeenAt: 20,
      lastCheckedAt: 30,
    });

    const txs = await listTxs();
    expect(txs[0]).toMatchObject({ hash: "hash-1", status: "unknown" });
  });

  it("keeps early execution evidence when the activity store is full", async () => {
    const { getTxMeta, listTxs, patchTxMeta, putTxMeta } = await import("./txStore.js");
    for (let i = 0; i < 50; i++) {
      await putTxMeta(`hash-${i}`, { submittedAt: i, status: "submitted" });
    }

    await patchTxMeta("hash-early", { status: "failed", error: "OutOfGas", executedAt: 100 });
    await putTxMeta("hash-early", {
      origin: "Wallet",
      nodeUrl: "https://testnet.nodes.dusk.network",
      kind: "transfer",
      privacy: "shielded",
      pendingNullifiers: ["aa"],
      reservationStatus: "pending",
      reservationUpdatedAt: 90,
      submittedAt: 90,
      status: "submitted",
    });

    await expect(getTxMeta("hash-early")).resolves.toMatchObject({
      origin: "Wallet",
      status: "failed",
      error: "OutOfGas",
      pendingNullifiers: ["aa"],
      reservationStatus: "spent",
      reservationUpdatedAt: 100,
    });
    await expect(listTxs()).resolves.toHaveLength(50);
  });

  it("clears stale removal evidence when the transaction returns", async () => {
    const { getTxMeta, patchTxMeta, putTxMeta } = await import("./txStore.js");
    await putTxMeta("hash-removed", {
      submittedAt: 1,
      status: "removed",
      recoveryReason: "removed",
      removedAt: 10,
    });

    await patchTxMeta("hash-removed", { status: "mempool" });
    let meta = await getTxMeta("hash-removed");
    expect(meta.recoveryReason).toBeUndefined();
    expect(meta.removedAt).toBeUndefined();

    await patchTxMeta("hash-removed", {
      status: "removed",
      recoveryReason: "removed",
      removedAt: 20,
    });
    await patchTxMeta("hash-removed", { status: "executed", executedAt: 30 });
    meta = await getTxMeta("hash-removed");
    expect(meta.status).toBe("executed");
    expect(meta.recoveryReason).toBeUndefined();
    expect(meta.removedAt).toBeUndefined();
  });

  it("does not downgrade terminal execution evidence", async () => {
    const { getTxMeta, patchTxMeta, putTxMeta } = await import("./txStore.js");
    await putTxMeta("hash-terminal", {
      status: "failed",
      error: "OutOfGas",
      executedAt: 10,
      reservationStatus: "spent",
      reservationUpdatedAt: 10,
      submittedAt: 1,
    });

    await patchTxMeta("hash-terminal", {
      status: "removed",
      error: undefined,
      reservationStatus: "recoverable",
      reservationUpdatedAt: 20,
      removedAt: 20,
    });

    const meta = await getTxMeta("hash-terminal");
    expect(meta).toMatchObject({
      status: "failed",
      error: "OutOfGas",
      executedAt: 10,
      reservationStatus: "spent",
      reservationUpdatedAt: 10,
    });
    expect(meta.removedAt).toBeUndefined();
  });

  // Astra's, the second time: Don't send answered as the node was asked of it, and its answer, in its block, was
  // written over a record now marked Don't send, as the wallet had it before: it stayed out of every list, and nothing
  // said it went after all. The record as it is when the outcome's written decides.
  it("says one chosen not to be sent went after all as its outcome is written, and never marks one that went", async () => {
    const { getTxMeta, patchTxMeta, putTxMeta } = await import("./txStore.js");
    await putTxMeta("hash-chosen", { status: "unsent", nonce: "4", account: "acct", submittedAt: 1 });
    await patchTxMeta("hash-chosen", { dontSendAt: 5, signedTx: undefined });
    const stored = await patchTxMeta("hash-chosen", { status: "executed", executedAt: 9 });
    expect(stored).toMatchObject({ status: "executed", wentAfterAll: expect.any(Number) });
    const meta = await getTxMeta("hash-chosen");
    expect(meta).toMatchObject({ status: "executed", wentAfterAll: expect.any(Number) });
    expect(meta.dontSendAt).toBeUndefined();

    // Don't send on one that went meanwhile: nothing of it is kept.
    await putTxMeta("hash-went", { status: "executed", executedAt: 9, submittedAt: 1 });
    await patchTxMeta("hash-went", { dontSendAt: 10, signedTx: undefined });
    expect((await getTxMeta("hash-went")).dontSendAt).toBeUndefined();
  });

  it("drops what work begun before a reset writes after it", async () => {
    const { clearTxs, getTxEpoch, listTxs, patchTxMeta, putTxMeta } = await import("./txStore.js");
    const before = await getTxEpoch();
    await clearTxs();
    // A send and its watcher from before the reset.
    await putTxMeta("hash-old", { submittedAt: 1, status: "submitted" }, { epoch: before });
    await patchTxMeta("hash-old", { status: "executed", executedAt: 2 }, { epoch: before });
    await expect(listTxs()).resolves.toEqual([]);
    // The new wallet's own, from after it.
    const after = await getTxEpoch();
    expect(after).toBe(before + 1);
    await putTxMeta("hash-new", { submittedAt: 3, status: "submitted" }, { epoch: after });
    await patchTxMeta("hash-new", { status: "executed" }, { epoch: after });
    await expect(listTxs()).resolves.toMatchObject([{ hash: "hash-new", status: "executed" }]);
  });

  it("forgets every transaction when the wallet is reset", async () => {
    const { clearTxs, listTxs, putTxMeta } = await import("./txStore.js");
    await putTxMeta("hash-a", { status: "submitted", submittedAt: 1 });
    await putTxMeta("hash-b", { status: "executed", submittedAt: 2 });
    await clearTxs();
    expect(await listTxs()).toEqual([]);
  });

  it("lists each wallet's own transactions, and keeps the newest 50 of each", async () => {
    const { listTxs, putTxMeta } = await import("./txStore.js");
    for (let i = 0; i < 55; i++) await putTxMeta(`w1-${i}`, { walletId: "w1", nodeUrl: "n", submittedAt: 100 + i, status: "submitted" });
    await putTxMeta("w2-0", { walletId: "w2", nodeUrl: "n", submittedAt: 1, status: "submitted" });

    const one = await listTxs({ nodeUrl: "n", walletId: "w1" });
    expect(one).toHaveLength(50);
    expect(one.at(-1).hash).toBe("w1-5");
    // The other wallet's oldest isn't pushed out by the first's newer ones.
    await expect(listTxs({ walletId: "w2" })).resolves.toMatchObject([{ hash: "w2-0" }]);
    // A locked wallet lists none.
    await expect(listTxs({ walletId: "" })).resolves.toEqual([]);
  });

  it("makes the records from before its wallet's own, and nothing that's only part of one", async () => {
    const { adoptLegacyTxs, forgetTxs, listTxs, patchTxMeta, putTxMeta } = await import("./txStore.js");
    await putTxMeta("old-a", { nodeUrl: "n", kind: "transfer", submittedAt: 1, status: "executed" });
    await putTxMeta("old-b", { nodeUrl: "n", kind: "transfer", submittedAt: 2, status: "submitted" });
    await putTxMeta("w2-a", { walletId: "w2", nodeUrl: "n", submittedAt: 3, status: "submitted" });
    await forgetTxs(["old-gone"]);
    // A late watcher's write for a send no record holds.
    await patchTxMeta("stray", { status: "executed" });

    await expect(adoptLegacyTxs("w1")).resolves.toBe(2);
    await expect(listTxs({ walletId: "w1" })).resolves.toMatchObject([{ hash: "old-b" }, { hash: "old-a" }]);
    await expect(listTxs({ walletId: "w2" })).resolves.toMatchObject([{ hash: "w2-a" }]);
    await expect(adoptLegacyTxs("w2")).resolves.toBe(0);
  });

  it("forgets a removed wallet's transactions and no other's, and keeps the reset count", async () => {
    const { forgetWalletTxs, getTxEpoch, listTxs, putTxMeta } = await import("./txStore.js");
    const epoch = await getTxEpoch();
    await putTxMeta("w1-a", { walletId: "w1", submittedAt: 1, status: "submitted" });
    await putTxMeta("w2-a", { walletId: "w2", submittedAt: 2, status: "submitted" });

    await forgetWalletTxs("w1");
    await expect(listTxs({ walletId: "w1" })).resolves.toEqual([]);
    await expect(listTxs({ walletId: "w2" })).resolves.toMatchObject([{ hash: "w2-a" }]);
    await expect(getTxEpoch()).resolves.toBe(epoch);
    // The other wallet's send still writes.
    await putTxMeta("w2-b", { walletId: "w2", submittedAt: 3, status: "submitted" }, { epoch });
    await expect(listTxs({ walletId: "w2" })).resolves.toHaveLength(2);
  });

  it("dropUnclearTxMeta deletes only unknown records and patchTxMeta upgrades unknown to submitted while clearing signedTx", async () => {
    const { dropUnclearTxMeta, getTxMeta, patchTxMeta, putTxMeta } = await import("./txStore.js");
    await putTxMeta("u-drop", { status: "unknown", signedTx: "deadbeef", submittedAt: 1 }, { attemptId: "a-drop" });
    await putTxMeta("u-keep", { status: "unknown", signedTx: "cafebabe", submittedAt: 2 }, { attemptId: "a-keep" });

    await expect(dropUnclearTxMeta("u-drop", { attemptId: "a-drop" })).resolves.toBe(true);
    await expect(getTxMeta("u-drop")).resolves.toBeNull();

    await patchTxMeta("u-keep", { status: "submitted", submittedAt: 3 });
    const upgraded = await getTxMeta("u-keep");
    expect(upgraded).toMatchObject({ status: "submitted" });
    expect(upgraded.signedTx).toBeUndefined();
    expect(upgraded.prePropagateAttemptId).toBeUndefined();

    // Must never delete a submitted transaction
    await expect(dropUnclearTxMeta("u-keep", { attemptId: "a-keep" })).resolves.toBe(false);
    await expect(getTxMeta("u-keep")).resolves.toMatchObject({ status: "submitted" });
  });

  // A site's send kept before its hand-over (dappRpc.js) is its attempt's: a retry with the very same signed bytes (as
  // after a lock and unlock, its nonce read again) keeps under the same hash, and its refusal must leave the record an
  // earlier attempt kept, whose answer was lost, to be looked up on the node.
  it("makes a record its attempt's own only where that attempt makes it, never one kept already", async () => {
    const { getTxMeta, putTxMeta } = await import("./txStore.js");
    await putTxMeta("same", { status: "unknown", signedTx: "c0ffee", submittedAt: 1, prePropagateAttemptId: "planted" }, { attemptId: "first" });
    await expect(getTxMeta("same")).resolves.toMatchObject({ status: "unknown", signedTx: "c0ffee", submittedAt: 1, prePropagateAttemptId: "first" });

    await expect(putTxMeta("same", { status: "unknown", signedTx: "c0ffee", submittedAt: 2 }, { attemptId: "retry" })).resolves.toBe(true);
    await expect(getTxMeta("same")).resolves.toMatchObject({ submittedAt: 1, prePropagateAttemptId: "first" });

    // A speculative pre-propagate retry must never merge signedTx or recoveryReason
    // back onto a record that is already submitted.
    await putTxMeta("already-sub", { status: "submitted", submittedAt: 10, account: "acct0", nonce: "7" });
    await expect(
      putTxMeta("already-sub", { status: "unknown", signedTx: "deadbeef", recoveryReason: "handover_unclear", submittedAt: 11 }, { attemptId: "retry-sub" })
    ).resolves.toBe(true);
    const sub = await getTxMeta("already-sub");
    expect(sub).toMatchObject({ status: "submitted", submittedAt: 10, account: "acct0", nonce: "7" });
    expect(sub.signedTx).toBeUndefined();
    expect(sub.recoveryReason).toBeUndefined();
    expect(sub.prePropagateAttemptId).toBeUndefined();

    // Nor one kept by anything else: a submitted record, or an unclear one kept without an attempt (dappRpc.js, on a
    // hand-over whose answer was lost, or the wallet's own Send).
    await putTxMeta("sent", { status: "submitted", submittedAt: 3 });
    await putTxMeta("sent", { status: "unknown", submittedAt: 4 }, { attemptId: "retry" });
    await putTxMeta("plain", { status: "unknown", signedTx: "beef", submittedAt: 5 });
    await putTxMeta("plain", { status: "unknown", signedTx: "beef", submittedAt: 6 }, { attemptId: "retry" });
    for (const hash of ["sent", "plain"]) {
      expect((await getTxMeta(hash)).prePropagateAttemptId).toBeUndefined();
    }
  });

  it("drops a record for the attempt that kept it alone, while nothing says the node had it", async () => {
    const { dropUnclearTxMeta, getTxMeta, patchTxMeta, putTxMeta } = await import("./txStore.js");
    const keep = (hash) => putTxMeta(hash, { status: "unknown", signedTx: "c0ffee", account: "acct0", nonce: "5", submittedAt: 1 }, { attemptId: `own-${hash}` });

    // Another attempt's (an earlier one with the same signed bytes), or no attempt's: kept.
    await keep("earlier");
    for (const attemptId of ["retry", "", undefined]) {
      await expect(dropUnclearTxMeta("earlier", { attemptId })).resolves.toBe(false);
    }
    await expect(dropUnclearTxMeta("earlier")).resolves.toBe(false);
    await expect(getTxMeta("earlier")).resolves.toMatchObject({ status: "unknown", signedTx: "c0ffee" });
    await putTxMeta("unowned", { status: "unknown", signedTx: "beef", submittedAt: 2 });
    await expect(dropUnclearTxMeta("unowned", { attemptId: "own-unowned" })).resolves.toBe(false);
    await expect(getTxMeta("unowned")).resolves.toMatchObject({ status: "unknown" });

    // Its own, found absent on the node by a look-up meanwhile ("unsent", in another window): still its own to drop.
    await keep("looked-up");
    await patchTxMeta("looked-up", { status: "unsent", recoveryReason: "not_reached" });
    await expect(getTxMeta("looked-up")).resolves.toMatchObject({ status: "unsent", prePropagateAttemptId: "own-looked-up" });
    await expect(dropUnclearTxMeta("looked-up", { attemptId: "own-looked-up" })).resolves.toBe(true);
    await expect(getTxMeta("looked-up")).resolves.toBeNull();

    // Its own, but the node had it, or another took its nonce: kept, and no attempt's from then on.
    for (const status of ["submitted", "mempool", "executed", "failed", "not_sent"]) {
      await keep(status);
      await patchTxMeta(status, { status });
      expect((await getTxMeta(status)).prePropagateAttemptId).toBeUndefined();
      await expect(dropUnclearTxMeta(status, { attemptId: `own-${status}` })).resolves.toBe(false);
      await expect(getTxMeta(status)).resolves.toMatchObject({ status });
    }
  });

  // A look-up's word goes on the record as the write finds it (txReconcile.js): a record dropped since it was read,
  // as a site's send the engine said never went, isn't brought back without its wallet, network or kind.
  it("never makes a record for a write that's for one kept alone, nor writes where the record as it stands fails its check", async () => {
    const { getTxMeta, patchTxMeta, putTxMeta } = await import("./txStore.js");
    await expect(patchTxMeta("gone", { status: "unsent", lastCheckedAt: 1 }, { existingOnly: true })).resolves.toBeNull();
    await expect(patchTxMeta("gone", { status: "executed", executedAt: 1 }, { existingOnly: true })).resolves.toBeNull();
    await expect(getTxMeta("gone")).resolves.toBeNull();
    // Without it, as before: made.
    await patchTxMeta("made", { status: "unsent" });
    await expect(getTxMeta("made")).resolves.toMatchObject({ status: "unsent" });

    await putTxMeta("checked", { status: "submitted", walletId: "w1", submittedAt: 1 });
    const seen = [];
    const asRead = (stored) => {
      seen.push(stored.status);
      return stored.status === "unknown";
    };
    await expect(patchTxMeta("checked", { status: "unsent" }, { existingOnly: true, onlyIf: asRead })).resolves.toBeNull();
    await expect(getTxMeta("checked")).resolves.toMatchObject({ status: "submitted", walletId: "w1" });
    await expect(patchTxMeta("checked", { lastCheckedAt: 2 }, { existingOnly: true, onlyIf: () => true })).resolves.toMatchObject({ status: "submitted", lastCheckedAt: 2 });
    expect(seen).toEqual(["submitted"]);
  });

  it("marks a hash as a send in this process hands it over, till each mark is released, once", async () => {
    const { isPrePropagateInFlight, markPrePropagateInFlight } = await import("./txStore.js");
    expect(isPrePropagateInFlight("h")).toBe(false);
    const first = markPrePropagateInFlight("h");
    const second = markPrePropagateInFlight("h");
    expect(isPrePropagateInFlight("h")).toBe(true);
    expect(isPrePropagateInFlight("other")).toBe(false);
    first();
    first();
    expect(isPrePropagateInFlight("h")).toBe(true);
    second();
    expect(isPrePropagateInFlight("h")).toBe(false);
  });
});
