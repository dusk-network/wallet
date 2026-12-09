import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../shared/storage.js";
import {
  clearNotes,
  clearShieldedStore,
  ensureShieldedMeta,
  forgetWalletNotes,
  getNotesMap,
  getPendingNullifiersForTx,
  getShieldedEpoch,
  getShieldedMeta,
  getWalletShieldedEpoch,
  markNullifiersSpent,
  putNotesMap,
  putPendingNullifiers,
  putShieldedMeta,
  StaleShieldedEpochError,
  unspendNullifiers,
} from "../shared/shieldedStore.js";
import {
  dropLocalWaitingQueue,
  noteHandingOver,
  sendWhenReachable,
} from "../shared/waitingSends.js";
import {
  createWebSessionController,
  currentWebVaultRevision,
  readWebResetEpoch,
  readWebSessionRecord,
  requireWebMultiTabCapabilities,
} from "./session.js";

function installFakeWebEnvironment() {
  const store = new Map();
  const storageListeners = new Set();
  const channels = new Set();

  const localStorage = {
    get length() {
      return store.size;
    },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.listeners = new Set();
      channels.add(this);
    }
    addEventListener(type, fn) {
      if (type === "message") this.listeners.add(fn);
    }
    removeEventListener(type, fn) {
      if (type === "message") this.listeners.delete(fn);
    }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name) {
          for (const fn of [...peer.listeners]) fn({ data });
        }
      }
    }
    close() {
      channels.delete(this);
    }
  }

  const win = {
    addEventListener(type, fn) {
      if (type === "storage") storageListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "storage") storageListeners.delete(fn);
    },
    dispatchStorage(key) {
      for (const fn of [...storageListeners]) {
        fn({ key, storageArea: localStorage });
      }
    },
  };

  const lockQueues = new Map();
  const navigator = {
    locks: {
      request(name, optsOrCb, maybeCb) {
        const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
        const prev = lockQueues.get(name) ?? Promise.resolve();
        const next = prev.then(() => cb(), () => cb());
        lockQueues.set(name, next.catch(() => {}));
        return next;
      },
    },
  };

  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", navigator);

  return { localStorage, win, channels };
}

describe("web/session multi-tab ownership & storage fences", () => {
  beforeEach(() => {
    installFakeWebEnvironment();
    globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify({ version: 2, wallets: [{ id: "w1" }] }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enforces single-active-tab ownership and revokes the previous tab on takeover", () => {
    const revokedA = vi.fn();
    const revokedB = vi.fn();
    const tabA = createWebSessionController({ onRevoked: revokedA });
    const tabB = createWebSessionController({ onRevoked: revokedB });
    tabA.start();
    tabB.start();

    tabA.claim({ reason: "unlock" });
    expect(tabA.isCurrentOwner()).toBe(true);
    expect(tabB.isCurrentOwner()).toBe(false);

    // Tab B unlocks -> claims ownership -> pokes channel -> Tab A immediately revokes!
    tabB.claim({ reason: "unlock" });
    expect(tabB.isCurrentOwner()).toBe(true);
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(revokedA).toHaveBeenCalledWith("other_tab");
    expect(revokedB).not.toHaveBeenCalled();

    tabA.destroy();
    tabB.destroy();
  });

  it("does NOT fire onExternalChange on no-op reconcile (visibilitychange return) or active-owner writes, and fires exact flags only on real changes", () => {
    const changes = [];
    const tabA = createWebSessionController({ onExternalChange: (info) => changes.push(info) });
    tabA.start();

    // No-op reconcile (simulating visibilitychange -> visible return from password manager): MUST NOT fire!
    expect(tabA.reconcile()).toEqual({ revoked: false, reason: "" });
    expect(changes).toHaveLength(0);

    // Settings change in another tab -> fires once with settingsChanged: true, walletsChanged: false.
    globalThis.localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify({ hideBalances: true }));
    expect(tabA.reconcile()).toEqual({ revoked: false, reason: "" });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ settingsChanged: true, walletsChanged: false });

    // Immediate repeat no-op reconcile MUST NOT re-fire!
    expect(tabA.reconcile()).toEqual({ revoked: false, reason: "" });
    expect(changes).toHaveLength(1);

    // Wallet metadata change in another tab -> fires once with settingsChanged: false, walletsChanged: true.
    globalThis.localStorage.setItem(STORAGE_KEYS.ACCOUNT_NAMES, JSON.stringify({ w1: { 0: "Savings" } }));
    expect(tabA.reconcile()).toEqual({ revoked: false, reason: "" });
    expect(changes).toHaveLength(2);
    expect(changes[1]).toMatchObject({ settingsChanged: false, walletsChanged: true });

    // While Tab A is the valid active owner, background writes (e.g. keepWalletShown / rememberNodeChain)
    // followed by visibilitychange reconcile MUST NOT fire spurious onExternalChange!
    tabA.claim({ reason: "unlock" });
    globalThis.localStorage.setItem(STORAGE_KEYS.WALLETS, JSON.stringify({ active: "w1" }));
    globalThis.localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify({ hideBalances: true, nodeChains: {} }));
    expect(tabA.reconcile()).toEqual({ revoked: false, reason: "" });
    expect(changes).toHaveLength(2);

    // Even on a non-owner tab, internal nodeChains cache updates MUST NOT fire spurious onExternalChange!
    const nonOwnerChanges = [];
    const tabB = createWebSessionController({ onExternalChange: (info) => nonOwnerChanges.push(info) });
    tabB.start();
    globalThis.localStorage.setItem(
      STORAGE_KEYS.SETTINGS,
      JSON.stringify({ hideBalances: true, nodeChains: { "https://nodes.dusk.network": 1 } })
    );
    expect(tabB.reconcile()).toEqual({ revoked: false, reason: "" });
    expect(nonOwnerChanges).toHaveLength(0);

    tabA.destroy();
    tabB.destroy();
  });

  it("keeps isCurrentOwner() pure so calling it before reconcile() NEVER suppresses onRevoked(), and release() compare-and-clear never clobbers a newer winner", () => {
    const revokedA = vi.fn();
    const tabA = createWebSessionController({ onRevoked: revokedA });
    // Intentionally do NOT call tabB.start() / channel poke so we control exact ordering.
    const tabB = createWebSessionController();
    tabA.start();

    tabA.claim({ reason: "unlock" });
    expect(tabA.isCurrentOwner()).toBe(true);

    // Tab B takes over in localStorage (no channel poke delivered yet).
    const before = readWebSessionRecord();
    globalThis.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({
        ...before,
        epoch: before.epoch + 1,
        ownerTabId: tabB.tabId,
        sessionId: "tabB-session-1",
        reason: "unlock",
      })
    );

    // 1. Pure fence check BEFORE storage/reconcile returns false synchronously.
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(revokedA).not.toHaveBeenCalled();

    // 2. Storage event / reconcile STILL invokes onRevoked("other_tab") exactly once!
    globalThis.window.dispatchStorage(STORAGE_KEYS.WEB_SESSION);
    expect(revokedA).toHaveBeenCalledTimes(1);
    expect(revokedA).toHaveBeenCalledWith("other_tab");

    // 3. Delayed release() from a tab whose localSessionId is STILL set (before reconcile)
    //    must compare-and-clear and NEVER revoke the newer winner in localStorage!
    const tabC = createWebSessionController();
    tabC.claim({ reason: "unlock" });
    const cRec = readWebSessionRecord();
    globalThis.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...cRec, epoch: cRec.epoch + 1, ownerTabId: "winner-tab", sessionId: "winner-sess", reason: "unlock" })
    );
    expect(tabC.release({ reason: "auto_lock" })).toBe(false);
    expect(readWebSessionRecord().ownerTabId).toBe("winner-tab");
    expect(readWebSessionRecord().sessionId).toBe("winner-sess");

    tabA.destroy();
  });

  it("fences withVaultMutation beforeCommit and suspends vaultSig mismatch only between beforeCommit and onCommitted", async () => {
    const revokedA = vi.fn();
    const tabA = createWebSessionController({ onRevoked: revokedA });
    tabA.start();
    tabA.claim({ reason: "unlock" });
    const revBefore = currentWebVaultRevision();
    const nextRecord = { version: 2, wallets: [{ id: "w1" }, { id: "w2" }] };

    await tabA.withVaultMutation("add_wallet", async ({ beforeCommit, onCommitted, canRollback }) => {
      beforeCommit();
      globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(nextRecord));
      // Mid-commit overlap check MUST NOT treat owner's own write as a foreign mutation!
      expect(tabA.isCurrentOwner()).toBe(true);
      expect(tabA.reconcile({ key: STORAGE_KEYS.VAULT_V2 }).revoked).toBe(false);
      expect(canRollback()).toBe(true);
      onCommitted(nextRecord);
    });

    expect(revokedA).not.toHaveBeenCalled();
    expect(tabA.isCurrentOwner()).toBe(true);
    expect(currentWebVaultRevision()).not.toBe(revBefore);

    // BEFORE beforeCommit() (e.g. during async openForChange/seal), vaultSig mismatch stays LIVE and revokes immediately.
    const replacedBeforeCommit = { version: 2, wallets: [{ id: "replaced" }] };
    await expect(
      tabA.withVaultMutation("password_changed", async ({ beforeCommit }) => {
        globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(replacedBeforeCommit));
        expect(tabA.isCurrentOwner()).toBe(false);
        beforeCommit();
      })
    ).rejects.toMatchObject({ code: 4100, message: "Wallet locked" });
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(revokedA).toHaveBeenCalledWith("storage_changed");

    // If storage is cleared before beforeCommit() runs, beforeCommit() fails closed with 4100 and revokes ownership.
    globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(nextRecord));
    revokedA.mockClear();
    tabA.claim({ reason: "unlock" });
    await expect(
      tabA.withVaultMutation("password_changed", async ({ beforeCommit }) => {
        globalThis.localStorage.clear();
        beforeCommit();
      })
    ).rejects.toMatchObject({ code: 4100, message: "Wallet locked" });
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(revokedA).toHaveBeenCalledWith("storage_changed");

    // If VAULT_V2 (foreign OR reverted to exact pre-commit bytes), VAULT (v1), or RESET_PENDING changes between beforeCommit() and onCommitted(), onCommitted() refuses and revokes ownership.
    for (const tamper of [
      () => globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify({ version: 2, wallets: [{ id: "foreign" }] })),
      () => globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(nextRecord)),
      () => globalThis.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify({ data: "v1-injected" })),
      () => globalThis.localStorage.setItem(STORAGE_KEYS.RESET_PENDING, JSON.stringify({ at: 1 })),
    ]) {
      globalThis.localStorage.clear();
      globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(nextRecord));
      revokedA.mockClear();
      tabA.claim({ reason: "unlock" });
      const written = { version: 2, wallets: [{ id: "w1" }] };
      await expect(
        tabA.withVaultMutation("password_changed", async ({ beforeCommit, onCommitted }) => {
          beforeCommit();
          globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(written));
          tamper();
          onCommitted(written);
        })
      ).rejects.toMatchObject({ code: 4100, message: "Wallet locked" });
      expect(tabA.isCurrentOwner()).toBe(false);
      expect(revokedA).toHaveBeenCalledWith("storage_changed");
    }

    // canRollback() returns false once session loses authority (pagehide revokeLocally or another-tab takeover).
    globalThis.localStorage.clear();
    globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(nextRecord));
    tabA.claim({ reason: "unlock" });
    await tabA.withVaultMutation("password_changed", async ({ beforeCommit, onAbort, canRollback }) => {
      beforeCommit();
      expect(canRollback()).toBe(true);
      tabA.revokeLocally();
      expect(canRollback()).toBe(false);
      onAbort();
    });

    tabA.destroy();
  });

  it("blocks claim() after revokeLocally() via monotonic lifecycleGen (pagehide during unlock)", () => {
    const tabA = createWebSessionController();
    const gen = tabA.lifecycleGen();
    tabA.revokeLocally();
    expect(tabA.lifecycleGen()).toBe(gen + 1);
    expect(() => tabA.claim({ reason: "unlock", expectedLifecycleGen: gen })).toThrow(/wallet locked/i);
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(readWebSessionRecord()).toBeNull();
  });

  it("includes updated resetEpoch in onExternalChange notifications", () => {
    const changes = [];
    const tabA = createWebSessionController({ onExternalChange: (info) => changes.push(info) });
    const tabB = createWebSessionController();
    tabA.start();
    tabB.start();

    const nextEpoch = tabB.beginDestructiveReset({ reason: "restore" });
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.at(-1)).toMatchObject({ resetEpoch: nextEpoch, reason: "restore", walletsChanged: true });

    tabA.destroy();
    tabB.destroy();
  });

  it("revokes owner on external localStorage.clear() and external vault mutation", () => {
    const revokedA = vi.fn();
    const tabA = createWebSessionController({ onRevoked: revokedA });
    tabA.start();

    tabA.claim({ reason: "unlock" });
    expect(tabA.isCurrentOwner()).toBe(true);

    // Simulate external clear in another tab or DevTools.
    globalThis.localStorage.clear();
    globalThis.window.dispatchStorage(null);
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(revokedA).toHaveBeenCalledWith("storage_changed");

    tabA.destroy();
  });

  it("keeps owner valid after owner vault mutations via refreshOwnerVaultSig while updating vaultRevision", () => {
    const tabA = createWebSessionController();
    tabA.start();
    tabA.claim({ reason: "unlock" });
    const revBefore = currentWebVaultRevision();

    // Simulate owner adding a second wallet to VAULT_V2.
    globalThis.localStorage.setItem(
      STORAGE_KEYS.VAULT_V2,
      JSON.stringify({ version: 2, wallets: [{ id: "w1" }, { id: "w2" }] })
    );
    expect(tabA.refreshOwnerVaultSig({ reason: "add_wallet" })).toBe(true);
    expect(tabA.isCurrentOwner()).toBe(true);
    expect(currentWebVaultRevision()).not.toBe(revBefore);

    tabA.destroy();
  });

  it("advances resetEpoch before destructive reset and invalidates stale owner", () => {
    const revokedA = vi.fn();
    const tabA = createWebSessionController({ onRevoked: revokedA });
    const tabB = createWebSessionController();
    tabA.start();
    tabB.start();

    tabA.claim({ reason: "unlock" });
    const epochBefore = readWebResetEpoch();

    // Tab B begins reset before wiping storage -> Tab A classifies revocation as "reset"
    // even while VAULT_V2 has not been cleared yet!
    const staleGen = tabB.lifecycleGen();
    tabB.revokeLocally();
    expect(() => tabB.beginDestructiveReset({ reason: "reset", expectedLifecycleGen: staleGen })).toThrow(/wallet locked/i);
    expect(readWebResetEpoch()).toBe(epochBefore);

    const nextEpoch = tabB.beginDestructiveReset({ reason: "reset", expectedLifecycleGen: tabB.lifecycleGen() });
    expect(nextEpoch).toBe(epochBefore + 1);
    expect(tabA.isCurrentOwner()).toBe(false);
    expect(revokedA).toHaveBeenCalledTimes(1);
    expect(revokedA).toHaveBeenCalledWith("reset");

    // Re-claim on Tab A and verify restore classifies as "restore" even after VAULT_V2 is temporarily cleared!
    revokedA.mockClear();
    tabA.claim({ reason: "unlock" });
    tabB.beginDestructiveReset({ reason: "restore", expectedLifecycleGen: tabB.lifecycleGen() });
    expect(revokedA).toHaveBeenCalledWith("restore");
    // Also verify when VAULT_V2 was already removed before reconcile runs:
    const revokedC = vi.fn();
    const tabC = createWebSessionController({ onRevoked: revokedC });
    tabC.start();
    tabC.claim({ reason: "unlock" });
    const recBefore = readWebSessionRecord();
    globalThis.localStorage.removeItem(STORAGE_KEYS.VAULT_V2);
    globalThis.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...recBefore, epoch: recBefore.epoch + 1, resetEpoch: recBefore.resetEpoch + 1, ownerTabId: null, sessionId: null, reason: "restore" })
    );
    tabC.reconcile({ key: STORAGE_KEYS.WEB_SESSION });
    expect(revokedC).toHaveBeenCalledWith("restore");
    tabC.destroy();

    tabA.destroy();
    tabB.destroy();
  });

  it("fails closed when Web Locks API is unavailable", () => {
    vi.stubGlobal("navigator", {});
    expect(() => requireWebMultiTabCapabilities()).toThrow(/tab locking/i);
  });

  it("atomically fences shieldedStore writes across reset via durable IDB reset epoch", async () => {
    const net = "https://nodes.dusk.network";
    const wallet = "wallet-epoch-test";
    const epochBefore = await getShieldedEpoch();

    // Another tab resets the shielded store, incrementing durable IDB epoch.
    await clearShieldedStore();
    expect(await getShieldedEpoch()).toBe(epochBefore + 1);

    // Stale sync from before reset cannot resurrect notes, meta, or pending nullifiers!
    await expect(
      putNotesMap(
        net,
        wallet,
        0,
        new Map([[new Uint8Array([0x11]), new Uint8Array([0x22])]]),
        undefined,
        { cursorBookmark: "10", anchorBlock: "5", anchorHash: "0xabc" },
        epochBefore
      )
    ).rejects.toThrow(StaleShieldedEpochError);

    await expect(
      putShieldedMeta(net, wallet, 0, { cursorBookmark: "99" }, undefined, epochBefore)
    ).rejects.toThrow(StaleShieldedEpochError);

    expect(
      await putPendingNullifiers(net, wallet, 0, [new Uint8Array([0xaa])], "0xstale", { expectedEpoch: epochBefore })
    ).toBe(0);

    expect((await getNotesMap(net, wallet, 0)).size).toBe(0);
    expect(await getShieldedMeta(net, wallet, 0)).toBeNull();
    expect(await getPendingNullifiersForTx(net, wallet, 0, "0xstale")).toEqual([]);
  });

  it("atomically fences stale shielded sync writes after forgetWalletNotes without disturbing surviving wallets", async () => {
    const net = "https://nodes.dusk.network";
    const removed = "wallet-removed-sync";
    const survivor = "wallet-survivor-sync";
    const globalEpoch = await getShieldedEpoch();
    const removedEpochBefore = await getWalletShieldedEpoch(removed);
    const survivorEpochBefore = await getWalletShieldedEpoch(survivor);

    // Another tab removes `removed` -> bumps ONLY `removed`'s per-wallet epoch.
    await forgetWalletNotes(removed);
    expect(await getShieldedEpoch()).toBe(globalEpoch);
    expect(await getWalletShieldedEpoch(removed)).toBe(removedEpochBefore + 1);
    expect(await getWalletShieldedEpoch(survivor)).toBe(survivorEpochBefore);

    // Stale sync writes for `removed` using its pre-removal walletEpoch MUST abort atomically.
    await expect(
      putNotesMap(
        net,
        removed,
        0,
        new Map([[new Uint8Array([0x31]), new Uint8Array([0x32])]]),
        undefined,
        { cursorBookmark: "12", anchorBlock: "6", anchorHash: "0xdef" },
        globalEpoch,
        removedEpochBefore
      )
    ).rejects.toThrow(StaleShieldedEpochError);
    await expect(
      putShieldedMeta(net, removed, 0, { cursorBookmark: "12" }, undefined, globalEpoch, removedEpochBefore)
    ).rejects.toThrow(StaleShieldedEpochError);
    await expect(
      ensureShieldedMeta(net, removed, 0, { cursorBookmark: "12" }, globalEpoch, removedEpochBefore)
    ).rejects.toThrow(StaleShieldedEpochError);
    await expect(
      clearNotes(net, removed, 0, { resetMeta: true, expectedEpoch: globalEpoch, expectedWalletEpoch: removedEpochBefore })
    ).rejects.toThrow(StaleShieldedEpochError);
    await expect(
      markNullifiersSpent(net, removed, 0, [new Uint8Array([0x31])], undefined, globalEpoch, removedEpochBefore)
    ).rejects.toThrow(StaleShieldedEpochError);
    await expect(
      unspendNullifiers(net, removed, 0, [new Uint8Array([0x31])], undefined, globalEpoch, removedEpochBefore)
    ).rejects.toThrow(StaleShieldedEpochError);
    expect((await getNotesMap(net, removed, 0)).size).toBe(0);
    expect(await getShieldedMeta(net, removed, 0)).toBeNull();

    // Surviving wallet's sync writes with its captured epochs continue undisturbed.
    await putNotesMap(
      net,
      survivor,
      0,
      new Map([[new Uint8Array([0x41]), new Uint8Array([0x42])]]),
      undefined,
      { cursorBookmark: "20", anchorBlock: "9", anchorHash: "0x123" },
      globalEpoch,
      survivorEpochBefore
    );
    expect((await getNotesMap(net, survivor, 0)).size).toBe(1);
    expect((await getShieldedMeta(net, survivor, 0))?.cursorBookmark).toBe("20");
  });

  it("dropLocalWaitingQueue rejects handed-over/unclear items with sent:'unknown' (never sent:false) and preserves WAITING_SENDS", async () => {
    const host = {
      answers: async () => false,
      cancelInEngine: async () => ({ cancelled: false }),
      follow: async () => {},
      tell: () => {},
    };
    const unknownErr = Object.assign(new Error("Connection dropped"), {
      data: { sent: "unknown", hash: "0xhanded123" },
    });
    const sendPromise = sendWhenReachable({
      sendId: "send-unclear-drop",
      record: {
        walletId: "w1",
        nodeUrl: "https://nodes.dusk.network",
        profileIndex: 0,
        account: "acct1",
        privacy: "public",
        to: "alice.dusk",
        lux: "1000000000",
        feeLux: "1000000",
        memo: "",
      },
      attempt: async () => {
        await noteHandingOver("send-unclear-drop", { hash: "0xhanded123", nonce: "9" }, host);
        throw unknownErr;
      },
      host,
    });
    // Wait for first attempt to enter the local queue in state="unclear".
    await new Promise((r) => setTimeout(r, 20));
    dropLocalWaitingQueue("locked");

    let caught;
    try {
      await sendPromise;
    } catch (err) {
      caught = err;
    }
    expect(caught?.data?.sent).toBe("unknown");
    expect(caught?.data?.hash).toBe("0xhanded123");
    // Shared WAITING_SENDS record MUST stay intact with its hash for the new owner tab to reconcile.
    const persisted = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS));
    expect(persisted["send-unclear-drop"]).toMatchObject({ hash: "0xhanded123", nonce: "9" });
  });

  it("refuses claim() when no durable vault exists or when expectedVaultSig does not match", () => {
    const ctrl = createWebSessionController();
    globalThis.localStorage.clear();

    // Empty storage: claim() MUST fail closed and never mark this tab as current owner.
    expect(() => ctrl.claim({ reason: "unlock" })).toThrow(/vault is missing/i);
    expect(ctrl.isCurrentOwner()).toBe(false);

    // Seed vault, then mutate it before claim({ expectedVaultSig }): MUST fail closed.
    globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify({ version: 2, wallets: [{ id: "w1" }] }));
    const oldSig = ctrl.vaultSignature();
    globalThis.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify({ version: 2, wallets: [{ id: "w2" }] }));
    expect(() => ctrl.claim({ reason: "unlock", expectedVaultSig: oldSig })).toThrow(/changed in another tab/i);
    expect(ctrl.isCurrentOwner()).toBe(false);

    // Matching expectedVaultSig succeeds cleanly.
    const curSig = ctrl.vaultSignature();
    ctrl.claim({ reason: "unlock", expectedVaultSig: curSig });
    expect(ctrl.isCurrentOwner()).toBe(true);

    // hasRawVault fails closed when reading VAULT_V2 throws even if legacy VAULT is readable.
    globalThis.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify({ data: "v1" }));
    const origGet = globalThis.localStorage.getItem;
    globalThis.localStorage.getItem = (k) => {
      if (k === STORAGE_KEYS.VAULT_V2) throw new Error("storage denied");
      return origGet.call(globalThis.localStorage, k);
    };
    try {
      expect(ctrl.hasRawVault()).toBe(false);
    } finally {
      globalThis.localStorage.getItem = origGet;
    }
  });
});
