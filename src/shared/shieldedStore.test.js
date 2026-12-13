import { describe, expect, it, vi } from "vitest";

import "fake-indexeddb/auto";

import { bytesToHex } from "./bytes.js";
import * as store from "./shieldedStore.js";

let seq = 0;
function nextOwner() {
  seq += 1;
  return {
    networkKey: `netA-${seq}`,
    walletId: `walletA-${seq}`,
    profileIndex: 0,
  };
}

describe("shieldedStore (IndexedDB)", () => {
  it("retries opening the store after a transient failure without reloading", async () => {
    vi.resetModules();
    const cache = await import("./shieldedStore.js");
    const open = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => { throw new Error("temporarily unavailable"); });
    try {
      const owner = ["retry-net", "retry-wallet", 0];
      await expect(cache.getShieldedMeta(...owner)).rejects.toThrow("temporarily unavailable");
      await expect(cache.getShieldedMeta(...owner)).resolves.toBeNull();
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      open.mockRestore();
    }
  });

  it("does not offer reserved notes when reading reservations fails", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();
    const owner = [networkKey, walletId, profileIndex];
    const key = new Uint8Array([5]);
    await store.putNotesMap(...owner, new Map([[key, key]]));
    await store.putPendingNullifiers(...owner, [key], "tx");
    const getAll = IDBIndex.prototype.getAll;
    const spy = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(function (...args) {
      if (this.objectStore.name === "pending") throw new Error("reservation read failed");
      return getAll.apply(this, args);
    });
    try {
      await expect(store.getSpendableNotesMap(...owner)).rejects.toThrow("reservation read failed");
    } finally { spy.mockRestore(); }
    expect((await store.getSpendableNotesMap(...owner)).size).toBe(0);
  });

  it.each(["transaction", "signal"])("rolls back notes and anchor on %s cancellation", async (mode) => {
    const { networkKey, walletId, profileIndex } = nextOwner();
    const meta = await store.ensureShieldedMeta(networkKey, walletId, profileIndex);
    const controller = new AbortController();
    const original = IDBObjectStore.prototype.put;
    const abort = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (value, ...args) {
      const request = original.call(this, value, ...args);
      if (this.name === "notes") request.onsuccess = () => mode === "signal" ? controller.abort() : this.transaction.abort();
      return request;
    });
    try {
      await expect(store.putNotesMap(networkKey, walletId, profileIndex,
        new Map([[new Uint8Array([1]), new Uint8Array([2])]]), controller.signal,
        { cursorBookmark: "1", anchorBlock: "10", anchorHash: "block-10" }
      )).rejects.toThrow();
    } finally { abort.mockRestore(); }
    expect((await store.getNotesMap(networkKey, walletId, profileIndex)).size).toBe(0);
    expect(await store.getShieldedMeta(networkKey, walletId, profileIndex)).toEqual(meta);
  });

  it("creates the first notes and anchor when there is no previous metadata", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();
    expect(await store.getShieldedMeta(networkKey, walletId, profileIndex)).toBeNull();
    await store.putNotesMap(networkKey, walletId, profileIndex,
      new Map([[new Uint8Array([1]), new Uint8Array([2])]]), undefined,
      { cursorBookmark: "1", anchorBlock: "10", anchorHash: "block-10" }
    );
    expect((await store.getNotesMap(networkKey, walletId, profileIndex)).size).toBe(1);
    expect(await store.getShieldedMeta(networkKey, walletId, profileIndex)).toMatchObject({
      cursorBookmark: "1", anchorBlock: "10", anchorHash: "block-10",
    });
  });

  it("does not create cache writes from cancelled sync work", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();
    const key = new Uint8Array([1]), notes = new Map([[key, key]]);
    await store.putNotesMap(networkKey, walletId, profileIndex, notes);
    const meta = await store.ensureShieldedMeta(networkKey, walletId, profileIndex);
    const controller = new AbortController(); controller.abort();
    const { signal } = controller;
    const writes = [
      store.putNotesMap(networkKey, walletId, profileIndex, notes, signal),
      store.putShieldedMeta(networkKey, walletId, profileIndex, { cursorBookmark: "99" }, signal),
      store.markNullifiersSpent(networkKey, walletId, profileIndex, [key], signal),
      store.unspendNullifiers(networkKey, walletId, profileIndex, [key], signal),
      store.clearNotes(networkKey, walletId, profileIndex, { signal, resetMeta: true }),
    ];
    expect((await Promise.allSettled(writes)).map(r => r.status)).toEqual(writes.map(() => "rejected"));
    expect((await store.getNotesMap(networkKey, walletId, profileIndex)).size).toBe(1);
    expect(await store.getShieldedMeta(networkKey, walletId, profileIndex)).toEqual(meta);
  });

  it("does not overwrite a concurrently committed checkpoint with default metadata", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();
    await store.getShieldedMeta(networkKey, walletId, profileIndex);
    const checkpoint = { cursorBookmark: "512", anchorBlock: "10", anchorHash: "block-10" };
    const committing = store.putNotesMap(networkKey, walletId, profileIndex, new Map(), undefined, checkpoint);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const creating = store.ensureShieldedMeta(networkKey, walletId, profileIndex);
    const [, meta] = await Promise.all([committing, creating]);
    expect(meta).toMatchObject(checkpoint);
    expect(await store.getShieldedMeta(networkKey, walletId, profileIndex)).toMatchObject(checkpoint);
  });

  it("creates meta with defaults and returns cursor", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const meta = await store.ensureShieldedMeta(networkKey, walletId, profileIndex, {
      checkpointBookmark: 5n,
      checkpointBlock: 7n,
    });

    expect(meta.networkKey).toBe(networkKey);
    expect(meta.walletId).toBe(walletId);
    expect(meta.profileIndex).toBe(profileIndex);
    expect(meta.checkpointBookmark).toBe("5");
    expect(meta.checkpointBlock).toBe("7");
    expect(meta.cursorBookmark).toBe("5");
    expect(meta.cursorBlock).toBe("7");

    const cur = store.metaCursor(meta);
    expect(cur.bookmark).toBe(5n);
    expect(cur.block).toBe(7n);

    const meta2 = await store.getShieldedMeta(networkKey, walletId, profileIndex);
    expect(meta2).not.toBeNull();
    expect(meta2.ownerKey).toBe(meta.ownerKey);
  });

  it("round-trips notes Map", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const notes = new Map();
    notes.set(new Uint8Array([0x01, 0x02]), new Uint8Array([0xaa]));
    notes.set(new Uint8Array([0x03]), new Uint8Array([0xbb, 0xcc]));

    const written = await store.putNotesMap(networkKey, walletId, profileIndex, notes);
    expect(written).toBe(2);

    const out = await store.getNotesMap(networkKey, walletId, profileIndex);
    const got = Array.from(out.entries()).map(([k, v]) => [bytesToHex(k), bytesToHex(v)]);
    got.sort((a, b) => a[0].localeCompare(b[0]));

    expect(got).toEqual([
      ["0102", "aa"],
      ["03", "bbcc"],
    ]);
  });

  it("filters pending nullifiers out of spendable notes", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const n1 = new Uint8Array([0xaa]);
    const n2 = new Uint8Array([0xbb]);

    const notes = new Map();
    notes.set(n1, new Uint8Array([0x01]));
    notes.set(n2, new Uint8Array([0x02]));
    await store.putNotesMap(networkKey, walletId, profileIndex, notes);

    const pendingWritten = await store.putPendingNullifiers(
      networkKey,
      walletId,
      profileIndex,
      [n1],
      "0xdeadbeef"
    );
    expect(pendingWritten).toBe(1);

    const spendable = await store.getSpendableNotesMap(networkKey, walletId, profileIndex);
    const keys = Array.from(spendable.keys()).map((k) => bytesToHex(k));
    keys.sort();
    expect(keys).toEqual(["bb"]);
  });

  it("scopes pending nullifiers by network, wallet, and profile", async () => {
    const { networkKey, walletId } = nextOwner();
    const n1 = new Uint8Array([0xaa]);
    const note = new Uint8Array([0x01]);

    await store.putNotesMap(networkKey, walletId, 0, new Map([[n1, note]]));
    await store.putNotesMap(networkKey, walletId, 1, new Map([[n1, note]]));
    await store.putNotesMap(`${networkKey}-other`, walletId, 0, new Map([[n1, note]]));
    await store.putNotesMap(networkKey, `${walletId}-other`, 0, new Map([[n1, note]]));

    await store.putPendingNullifiers(networkKey, walletId, 0, [n1], "tx-profile-0");

    const spendableProfile0 = await store.getSpendableNotesMap(networkKey, walletId, 0);
    expect(Array.from(spendableProfile0.keys()).map((k) => bytesToHex(k))).toEqual([]);

    const spendableProfile1 = await store.getSpendableNotesMap(networkKey, walletId, 1);
    expect(Array.from(spendableProfile1.keys()).map((k) => bytesToHex(k))).toEqual(["aa"]);

    const spendableOtherNetwork = await store.getSpendableNotesMap(`${networkKey}-other`, walletId, 0);
    expect(Array.from(spendableOtherNetwork.keys()).map((k) => bytesToHex(k))).toEqual(["aa"]);

    const spendableOtherWallet = await store.getSpendableNotesMap(networkKey, `${walletId}-other`, 0);
    expect(Array.from(spendableOtherWallet.keys()).map((k) => bytesToHex(k))).toEqual(["aa"]);

    expect(await store.getPendingNullifiersForTx(networkKey, walletId, 0, "tx-profile-0")).toEqual(["aa"]);
    expect(await store.getPendingNullifiersForTx(networkKey, walletId, 1, "tx-profile-0")).toEqual([]);
  });

  it("tracks and clears pending nullifiers by tx hash", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const n1 = new Uint8Array([0xaa]);
    const n2 = new Uint8Array([0xbb]);

    const notes = new Map();
    notes.set(n1, new Uint8Array([0x01]));
    notes.set(n2, new Uint8Array([0x02]));
    await store.putNotesMap(networkKey, walletId, profileIndex, notes);
    await store.putPendingNullifiers(networkKey, walletId, profileIndex, [n1], "tx-a");
    await store.putPendingNullifiers(networkKey, walletId, profileIndex, [n2], "tx-b");

    expect(await store.getPendingNullifiersForTx(networkKey, walletId, profileIndex, "tx-a")).toEqual(["aa"]);

    const marked = await store.markPendingNullifiersRecoverable(
      networkKey,
      walletId,
      profileIndex,
      "tx-a",
      "removed"
    );
    expect(marked).toBe(1);

    let spendable = await store.getSpendableNotesMap(networkKey, walletId, profileIndex);
    expect(Array.from(spendable.keys()).map((k) => bytesToHex(k))).toEqual([]);

    const cleared = await store.clearPendingNullifiersForTx(networkKey, walletId, profileIndex, "tx-a");
    expect(cleared).toBe(1);

    spendable = await store.getSpendableNotesMap(networkKey, walletId, profileIndex);
    expect(Array.from(spendable.keys()).map((k) => bytesToHex(k))).toEqual(["aa"]);
    expect(await store.getPendingNullifiersForTx(networkKey, walletId, profileIndex, "tx-a")).toEqual([]);
    expect(await store.getPendingNullifiersForTx(networkKey, walletId, profileIndex, "tx-b")).toEqual(["bb"]);
  });

  it("moves nullifiers to spent and clears pending reservations", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const n1 = new Uint8Array([0xaa]);

    const notes = new Map();
    notes.set(n1, new Uint8Array([0x01, 0x02]));
    await store.putNotesMap(networkKey, walletId, profileIndex, notes);
    await store.putPendingNullifiers(networkKey, walletId, profileIndex, [n1], "0x01");

    const moved = await store.markNullifiersSpent(networkKey, walletId, profileIndex, [n1]);
    expect(moved).toBe(1);

    expect(await store.countNotes(networkKey, walletId, profileIndex)).toBe(0);

    const unspent = await store.getUnspentNullifiers(networkKey, walletId, profileIndex);
    expect(unspent).toEqual([]);

    const spent = await store.getSpentNullifiers(networkKey, walletId, profileIndex);
    expect(spent.map((b) => bytesToHex(b))).toEqual(["aa"]);

    const spendable = await store.getSpendableNotesMap(networkKey, walletId, profileIndex);
    expect(Array.from(spendable.keys()).length).toBe(0);
  });

  it("can unspend spent nullifiers (reorg handling)", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const n1 = new Uint8Array([0xaa]);

    const notes = new Map();
    notes.set(n1, new Uint8Array([0x01, 0x02]));
    await store.putNotesMap(networkKey, walletId, profileIndex, notes);
    await store.markNullifiersSpent(networkKey, walletId, profileIndex, [n1]);

    const restored = await store.unspendNullifiers(networkKey, walletId, profileIndex, [n1]);
    expect(restored).toBe(1);

    expect(await store.countNotes(networkKey, walletId, profileIndex)).toBe(1);
    const unspent = await store.getUnspentNullifiers(networkKey, walletId, profileIndex);
    expect(unspent.map((b) => bytesToHex(b))).toEqual(["aa"]);

    const spent = await store.getSpentNullifiers(networkKey, walletId, profileIndex);
    expect(spent).toEqual([]);
  });

  it("clearNotes clears notes/spent/pending for one owner only", async () => {
    const { networkKey, walletId, profileIndex } = nextOwner();

    const n1 = new Uint8Array([0xaa]);

    // Owner A: notes + pending + spent
    const notesA = new Map();
    notesA.set(n1, new Uint8Array([0x01]));
    await store.putNotesMap(networkKey, walletId, profileIndex, notesA);
    await store.putPendingNullifiers(networkKey, walletId, profileIndex, [n1], "0x01");
    await store.markNullifiersSpent(networkKey, walletId, profileIndex, [n1]);

    // Owner B: one note
    const notesB = new Map();
    notesB.set(new Uint8Array([0xbb]), new Uint8Array([0x02]));
    await store.putNotesMap(networkKey, `${walletId}-other`, profileIndex, notesB);

    await store.clearNotes(networkKey, walletId, profileIndex);

    expect(await store.countNotes(networkKey, walletId, profileIndex)).toBe(0);
    expect(await store.getSpentNullifiers(networkKey, walletId, profileIndex)).toEqual([]);

    expect(await store.countNotes(networkKey, `${walletId}-other`, profileIndex)).toBe(1);
  });

  it("clearShieldedStore forgets every owner's notes, cursors and reservations", async () => {
    const a = nextOwner();
    const b = nextOwner();
    const n = new Uint8Array([0xcc]);
    await store.ensureShieldedMeta(a.networkKey, a.walletId, a.profileIndex);
    await store.putNotesMap(a.networkKey, a.walletId, a.profileIndex, new Map([[n, new Uint8Array([0x01])]]));
    await store.putPendingNullifiers(a.networkKey, a.walletId, a.profileIndex, [new Uint8Array([0xdd])], "0x02");
    await store.putNotesMap(b.networkKey, b.walletId, b.profileIndex, new Map([[n, new Uint8Array([0x02])]]));
    await store.markNullifiersSpent(b.networkKey, b.walletId, b.profileIndex, [n]);

    await store.clearShieldedStore();

    for (const o of [a, b]) {
      expect(await store.countNotes(o.networkKey, o.walletId, o.profileIndex)).toBe(0);
      expect(await store.getSpentNullifiers(o.networkKey, o.walletId, o.profileIndex)).toEqual([]);
      expect(await store.getShieldedMeta(o.networkKey, o.walletId, o.profileIndex)).toBeNull();
    }
    expect(await store.getPendingNullifiersForTx(a.networkKey, a.walletId, a.profileIndex, "0x02")).toEqual([]);
  });
});
