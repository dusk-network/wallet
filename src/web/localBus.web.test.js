import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../shared/storage.js";
import { currentWebVaultRevision, readWebResetEpoch, readWebSessionRecord } from "./session.js";

const engine = vi.hoisted(() => ({
  unlocked: false,
  wallet: "",
  key: "",
  held: [],
  sendTransaction: vi.fn(),
  seedMoonlightNonces: vi.fn(),
  abortShieldedSync: vi.fn(),
  prePropagateFence: null,
  shieldedWriteFence: null,
  pendingNullifierFence: null,
}));

vi.mock("../shared/walletEngine.js", () => ({
  ...Object.fromEntries(
    [
      "getMinimumStake",
      "getStakeInfo",
      "getStakeOwnerStatus",
      "getSozuStatus",
      "getDrc20Metadata",
      "getDrc20Balance",
      "encodeDrc20Input",
      "decodeDrc20Input",
      "getDrc721Metadata",
      "getDrc721OwnerOf",
      "getDrc721TokenUri",
      "decodeDrc721Input",
      "setShieldedCheckpointNow",
      "getShieldedHistory",
      "selectAccountIndex",
      "configure",
      "startShieldedSync",
      "getShieldedBalance",
      "getShieldedStatus",
      "getPublicBalance",
      "getCachedGasPrice",
      "openContactsRecords",
      "sealContactsRecord",
      "resendSend",
      "forgetHandedOver",
      "handedOverTx",
      "rebroadcastTx",
      "lastOwnNonce",
      "setHandOverHook",
      "walletAccountsOf",
      "waitTxExecuted",
      "waitTxRemoved",
      "cancelSend",
    ].map((n) => [n, vi.fn(async () => ({}))])
  ),
  isUnlocked: () => engine.unlocked,
  lock: () => {
    engine.unlocked = false;
    engine.held = [];
    engine.key = "";
    engine.wallet = "";
  },
  unlockWallets: async ({ wallets, walletKey }) => {
    const chosen = wallets.find((w) => w.id === walletKey) ?? wallets[0];
    engine.held = wallets.map(({ id, n, mnemonic }) => ({ id, n, mnemonic }));
    engine.key = chosen.id;
    engine.wallet = chosen.mnemonic;
    engine.unlocked = true;
  },
  addWallet: async ({ walletKey, n, mnemonic }) => {
    engine.held = [...engine.held, { id: walletKey, n, mnemonic }];
  },
  removeWallet: async ({ walletKey }) => {
    engine.held = engine.held.filter((w) => w.id !== walletKey);
  },
  switchWallet: async ({ walletKey }) => {
    const chosen = engine.held.find((w) => w.id === walletKey);
    if (!chosen) throw new Error("Unknown wallet");
    engine.key = chosen.id;
    engine.wallet = chosen.mnemonic;
  },
  getAccounts: () => (engine.unlocked ? [`account:${engine.wallet}`] : []),
  getAddresses: () => (engine.unlocked ? [`addr:${engine.wallet}`] : []),
  getSelectedAccountIndex: () => 0,
  getWallets: () => (engine.unlocked ? engine.held.map(({ id, n }) => ({ key: id, n })) : []),
  getWalletKey: () => (engine.unlocked ? engine.key : ""),
  walletIdOf: async (mnemonic) => `account:${mnemonic}`,
  sendTransaction: (...args) => engine.sendTransaction(...args),
  sendUnderWay: () => ({ underWay: false }),
  seedMoonlightNonces: (...args) => engine.seedMoonlightNonces(...args),
  abortShieldedSync: (...args) => engine.abortShieldedSync(...args),
  setPrePropagateFence: (fn) => {
    engine.prePropagateFence = fn;
  },
  setShieldedWriteFence: (fn) => {
    engine.shieldedWriteFence = fn;
  },
  setPendingNullifierFence: (fn) => {
    engine.pendingNullifierFence = fn;
  },
}));

const handedOverStateMock = vi.hoisted(() => vi.fn(async () => ({ state: "absent" })));
const classifyTxPresenceMock = vi.hoisted(() => vi.fn(async () => ({ state: "not_found" })));
vi.mock("../shared/txLifecycle.js", async () => {
  const actual = await vi.importActual("../shared/txLifecycle.js");
  return {
    ...actual,
    handedOverState: (...args) => handedOverStateMock(...args),
    classifyTxPresence: (...args) => classifyTxPresenceMock(...args),
  };
});

const vaultHooks = vi.hoisted(() => ({ beforeCheckResetPassword: null, afterUnlockVault: null }));
vi.mock("../shared/vault.js", async () => {
  const actual = await vi.importActual("../shared/vault.js");
  return {
    ...actual,
    checkResetPassword: async (...args) => {
      if (vaultHooks.beforeCheckResetPassword) await vaultHooks.beforeCheckResetPassword();
      return actual.checkResetPassword(...args);
    },
    unlockVault: async (...args) => {
      const res = await actual.unlockVault(...args);
      if (vaultHooks.afterUnlockVault) await vaultHooks.afterUnlockVault(res);
      return res;
    },
  };
});

const settingsHooks = vi.hoisted(() => ({ beforeGetSettings: null }));
vi.mock("../shared/settings.js", async () => {
  const actual = await vi.importActual("../shared/settings.js");
  return {
    ...actual,
    getSettings: async (...args) => {
      if (settingsHooks.beforeGetSettings) await settingsHooks.beforeGetSettings();
      return actual.getSettings(...args);
    },
  };
});

function installWebGlobals() {
  const store = new Map();
  const storageListeners = new Set();
  const windowListeners = new Map();
  const localStorage = {
    get length() {
      return store.size;
    },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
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
  const dispatched = [];
  const win = {
    dispatchEvent(ev) {
      dispatched.push(ev?.detail);
    },
    addEventListener(type, fn) {
      if (type === "storage") storageListeners.add(fn);
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "storage") storageListeners.delete(fn);
      windowListeners.get(type)?.delete(fn);
    },
    triggerStorage(key) {
      for (const fn of [...storageListeners]) fn({ key, storageArea: localStorage });
    },
  };
  vi.stubGlobal("__DUSK_TARGET__", "web");
  vi.stubGlobal("__DUSK_BACKEND__", "local");
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("window", win);
  return { localStorage, win, dispatched };
}

describe("localBus web multi-tab invariants (__DUSK_TARGET__ === 'web')", () => {
  let env;

  beforeEach(() => {
    vi.resetModules();
    engine.unlocked = false;
    engine.wallet = "";
    engine.key = "";
    engine.held = [];
    engine.sendTransaction.mockReset();
    engine.seedMoonlightNonces.mockReset();
    engine.abortShieldedSync.mockReset();
    engine.prePropagateFence = null;
    engine.shieldedWriteFence = null;
    handedOverStateMock.mockClear();
    classifyTxPresenceMock.mockReset();
    classifyTxPresenceMock.mockResolvedValue({ state: "not_found" });
    vaultHooks.beforeCheckResetPassword = null;
    vaultHooks.afterUnlockVault = null;
    settingsHooks.beforeGetSettings = null;
    env = installWebGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does NOT run followHandedOver or mark another tab's handed-over payment 'not sent' when a locked tab loads or fetches Overview", async () => {
    // Seed a handed-over waiting payment owned by another live tab (Tab A).
    const handedOverRecord = {
      sendId: "send-12345678",
      walletId: "account:wallet A",
      nodeUrl: "https://nodes.dusk.network",
      profileIndex: 0,
      account: "account:wallet A",
      privacy: "public",
      to: "alice.dusk",
      lux: "1000000000",
      feeLux: "10000000",
      memo: "",
      at: Date.now(),
      hash: "0xdeadbeef",
      nonce: "7",
    };
    env.localStorage.setItem(
      STORAGE_KEYS.WAITING_SENDS,
      JSON.stringify({ [handedOverRecord.sendId]: handedOverRecord })
    );

    const { localSend } = await import("../wallet/localBus.js");
    // Allow microtasks from module load to flush.
    await new Promise((r) => setTimeout(r, 20));
    await localSend({ type: "DUSK_UI_OVERVIEW" });
    await new Promise((r) => setTimeout(r, 20));

    // Locked Tab B must NEVER probe the node or strip Tab A's handoff hash!
    expect(handedOverStateMock).not.toHaveBeenCalled();
    const persisted = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS));
    expect(persisted[handedOverRecord.sendId]).toMatchObject({
      hash: "0xdeadbeef",
      nonce: "7",
    });
    expect(persisted[handedOverRecord.sendId].ended).toBeUndefined();
  });

  it("rejects stale DUSK_UI_RESTORE_WALLET when vaultRevision changed in another tab, preserving the newer vault", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    expect(created.ok).toBe(true);
    const rev1 = currentWebVaultRevision();

    // Lock so restore is eligible.
    await localSend({ type: "DUSK_UI_LOCK" });

    // Simulate another tab mutating VAULT_V2 (e.g. password change or wallet add) after Restore opened.
    const originalVaultRaw = env.localStorage.getItem(STORAGE_KEYS.VAULT_V2);
    const mutatedVault = JSON.stringify({ ...JSON.parse(originalVaultRaw), updatedAt: Date.now() });
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, mutatedVault);
    expect(currentWebVaultRevision()).not.toBe(rev1);

    // Missing expectedVaultRevision MUST also fail closed on web!
    const missingRev = await localSend({
      type: "DUSK_UI_RESTORE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "NewPassword123!",
    });
    expect(missingRev.error?.message).toMatch(/changed in another tab/i);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(mutatedVault);

    const res = await localSend({
      type: "DUSK_UI_RESTORE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "NewPassword123!",
      expectedVaultRevision: rev1,
    });
    expect(res.error?.message).toMatch(/changed in another tab/i);
    // Newer vault must remain intact!
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(mutatedVault);
  });

  it("blocks DUSK_UI_SEND_TX and prePropagateFence immediately when ownership is taken by another tab, and preserves existing owner on wrong password", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    expect(created.ok).toBe(true);
    const leaseBefore = readWebSessionRecord();
    expect(leaseBefore.ownerTabId).toBeTruthy();
    expect(engine.prePropagateFence()).toBe(true);

    // Simulate another tab claiming ownership in localStorage.
    env.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({
        ...leaseBefore,
        epoch: leaseBefore.epoch + 1,
        ownerTabId: "foreign-tab-id",
        sessionId: "foreign-session-id",
        reason: "unlock",
      })
    );

    // Pre-propagation and shielded write fences flip false synchronously even before storage event fires!
    expect(engine.prePropagateFence()).toBe(false);
    expect(engine.shieldedWriteFence()).toBe(false);

    // Calling fence BEFORE storage event MUST NOT suppress onRevoked -> storage event still locks engine & notifies UI!
    env.win.triggerStorage(STORAGE_KEYS.WEB_SESSION);
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.abortShieldedSync).toHaveBeenCalled();
    expect(engine.unlocked).toBe(false);
    expect(env.dispatched).toContainEqual({
      type: "DUSK_UI_LOCK_STATE",
      isUnlocked: false,
      reason: "other_tab",
      fromOtherTab: true,
    });

    // Attempting a send or mutating settings/txs/contacts fails closed with Wallet locked!
    const sendRes = await localSend({
      type: "DUSK_UI_SEND_TX",
      params: { kind: "transfer", privacy: "public", to: "alice.dusk", amount: "1000000000" },
    });
    expect(sendRes.error?.message).toMatch(/wallet locked/i);
    expect(engine.sendTransaction).not.toHaveBeenCalled();

    for (const fencedMsg of [
      { type: "DUSK_UI_SET_AUTO_LOCK", autoLockTimeoutMinutes: 30 },
      { type: "DUSK_UI_SET_CUSTOM_GAS", customGas: { limit: "1000000", price: "2" } },
      { type: "DUSK_UI_SET_HIDE_BALANCES", hideBalances: true },
      { type: "DUSK_UI_SET_LOCK_ON_LEAVE", lockOnLeave: true },
      { type: "DUSK_UI_SET_INCOMING_NOTICES", on: true },
      { type: "DUSK_UI_SET_NODE_URL", nodeUrl: "https://testnet.nodes.dusk.network" },
      { type: "DUSK_UI_DROP_TX", hash: "0xabc" },
      { type: "DUSK_UI_RECHECK_TX", hash: "0xabc" },
      { type: "DUSK_UI_SET_SEND_PASSWORD", password: "Password123!", limitLux: "100" },
      { type: "DUSK_UI_SEND_PASSWORD_PROVE", password: "Password123!", params: { kind: "transfer", amount: "100" } },
      { type: "DUSK_UI_CONTACTS", op: "list" },
    ]) {
      const r = await localSend(fencedMsg);
      expect(r.error?.message, fencedMsg.type).toMatch(/wallet locked/i);
    }

    // A wrong-password unlock attempt MUST NOT overwrite the foreign tab's active lease!
    const badUnlock = await localSend({ type: "DUSK_UI_UNLOCK", password: "WrongPassword!" });
    expect(badUnlock.error).toBeTruthy();
    expect(readWebSessionRecord().ownerTabId).toBe("foreign-tab-id");
    expect(readWebSessionRecord().sessionId).toBe("foreign-session-id");
  });

  it("requires non-empty matching walletId on DUSK_UI_SET_ACCOUNT_NAME and DUSK_UI_REMEMBER_REQUEST", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    expect(created.ok).toBe(true);
    const walletId = created.accounts[0];

    expect((await localSend({ type: "DUSK_UI_SET_ACCOUNT_NAME", index: 0, name: "Main" })).error).toBeTruthy();
    expect((await localSend({ type: "DUSK_UI_SET_ACCOUNT_NAME", index: 0, name: "Main", walletId: "wrong-wallet" })).error).toBeTruthy();
    expect((await localSend({ type: "DUSK_UI_SET_ACCOUNT_NAME", index: 0, name: "Main", walletId })).ok).toBe(true);

    expect((await localSend({ type: "DUSK_UI_REMEMBER_REQUEST", request: { to: "alice.dusk", lux: "1", memo: "", network: "dusk:1" } })).error).toBeTruthy();
    expect((await localSend({ type: "DUSK_UI_REMEMBER_REQUEST", walletId, request: { to: "alice.dusk", lux: "1", memo: "", network: "dusk:1" } })).ok).toBe(true);
  });

  it("locks synchronously on DUSK_UI_WEB_PAGEHIDE without touching WEB_SESSION and aborts in-flight unlock before ending other tabs' waiting sends", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    const rawBefore = env.localStorage.getItem(STORAGE_KEYS.WEB_SESSION);

    let finishSend;
    engine.sendTransaction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSend = () => resolve({ hash: "0xfeed", nonce: 5n });
        })
    );

    const sendPromise = localSend({
      type: "DUSK_UI_SEND_TX",
      params: { kind: "transfer", privacy: "public", to: "alice.dusk", amount: "1000000000" },
    });
    await vi.waitFor(() => expect(engine.sendTransaction).toHaveBeenCalledTimes(1));

    // Page hides while sendTransaction is in flight:
    // fences flip false, shielded sync aborts, and engine locks synchronously immediately
    // without touching WEB_SESSION.
    await localSend({ type: "DUSK_UI_WEB_PAGEHIDE" });
    expect(engine.prePropagateFence()).toBe(false);
    expect(engine.abortShieldedSync).toHaveBeenCalled();
    expect(engine.unlocked).toBe(false);
    expect(env.localStorage.getItem(STORAGE_KEYS.WEB_SESSION)).toBe(rawBefore);

    finishSend();
    await sendPromise;
    expect(engine.unlocked).toBe(false);

    // Seed an un-handed waiting send owned by another live tab.
    env.localStorage.setItem(
      STORAGE_KEYS.WAITING_SENDS,
      JSON.stringify({
        "send-live-other": {
          sendId: "send-live-other",
          walletId,
          nodeUrl: "https://nodes.dusk.network",
          profileIndex: 0,
          account: walletId,
          privacy: "public",
          to: "alice.dusk",
          lux: "1000000000",
          feeLux: "10000000",
          memo: "",
          at: Date.now(),
        },
      })
    );

    // Page hides while a subsequent unlock is in flight: unlock MUST fail closed, NOT claim WEB_SESSION,
    // and NOT mark another tab's live WAITING_SENDS record as ended ("claim" runs before endAbandonedWaitingSends)!
    const unlockPromise = localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    await localSend({ type: "DUSK_UI_WEB_PAGEHIDE" });
    const unlockRes = await unlockPromise;
    expect(unlockRes.error?.message).toMatch(/wallet locked/i);
    expect(engine.unlocked).toBe(false);
    expect(env.localStorage.getItem(STORAGE_KEYS.WEB_SESSION)).toBe(rawBefore);
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS))["send-live-other"].ended).toBeUndefined();

    // Once a real unlock succeeds and claims ownership, waitingSendsOf surfaces the inactive
    // no-hash record as ended ("closed") without mutating/mislabeling shared storage.
    const realUnlock = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    expect(realUnlock.ok).toBe(true);
    const { waitingSendsOf } = await import("../shared/waitingSends.js");
    const listed = await waitingSendsOf({ walletId, nodeUrl: "https://nodes.dusk.network" });
    expect(listed.find((r) => r.sendId === "send-live-other")).toMatchObject({ ended: "closed", waiting: false });
  });

  it("seeds pending Moonlight nonces from BOTH TXS and handed-over WAITING_SENDS on unlock", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    const settings = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.SETTINGS) || "{}");
    const nodeUrl = settings.nodeUrl || "https://nodes.dusk.network";
    await localSend({ type: "DUSK_UI_LOCK" });

    // Seed one submitted tx in TXS (nonce 4) and one handed-over waiting tx in WAITING_SENDS (nonce 5).
    env.localStorage.setItem(
      STORAGE_KEYS.TXS,
      JSON.stringify({
        "0xtx4": { hash: "0xtx4", walletId, nodeUrl, profileIndex: 0, privacy: "public", status: "submitted", nonce: "4", submittedAt: Date.now() },
      })
    );
    env.localStorage.setItem(
      STORAGE_KEYS.WAITING_SENDS,
      JSON.stringify({
        "send-waiting-5": {
          sendId: "send-waiting-5",
          walletId,
          nodeUrl,
          profileIndex: 0,
          privacy: "public",
          to: "alice.dusk",
          lux: "1",
          feeLux: "1",
          memo: "",
          at: Date.now(),
          hash: "0xtx5",
          nonce: "5",
        },
      })
    );

    engine.seedMoonlightNonces.mockClear();
    const unlocked = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    expect(unlocked.ok).toBe(true);
    expect(engine.seedMoonlightNonces).toHaveBeenCalled();
    const seeded = engine.seedMoonlightNonces.mock.calls[0][0];
    expect(seeded.some((r) => r.hash === "0xtx4" && r.nonce === "4")).toBe(true);
    expect(seeded.some((r) => r.hash === "0xtx5" && r.nonce === "5" && r.status === "unknown")).toBe(true);
  });

  it("rejects stale or missing expectedVaultRevision on DUSK_UI_RESET_WALLET, preserving replacement vault with same password", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const rev1 = currentWebVaultRevision();

    // Simulate another tab restoring a different wallet using the SAME password.
    const originalVaultRaw = env.localStorage.getItem(STORAGE_KEYS.VAULT_V2);
    const replacedVault = JSON.stringify({ ...JSON.parse(originalVaultRaw), updatedAt: Date.now() + 99 });
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, replacedVault);
    const rev2 = currentWebVaultRevision();
    expect(rev2).not.toBe(rev1);

    // Missing expectedVaultRevision fails closed.
    const missing = await localSend({ type: "DUSK_UI_RESET_WALLET", password: "Password123!" });
    expect(missing.error?.message).toMatch(/changed in another tab/i);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(replacedVault);

    // Stale rev1 fails closed even with matching password!
    const stale = await localSend({
      type: "DUSK_UI_RESET_WALLET",
      password: "Password123!",
      expectedVaultRevision: rev1,
    });
    expect(stale.error?.message).toMatch(/changed in another tab/i);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(replacedVault);

    // Matching rev2 succeeds cleanly.
    const ok = await localSend({
      type: "DUSK_UI_RESET_WALLET",
      password: "Password123!",
      expectedVaultRevision: rev2,
    });
    expect(ok.ok).toBe(true);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
  });

  it("fences slow DUSK_UI_RECHECK_TX writes so a tab revoked mid-lookup cannot overwrite the new owner's TXS status", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    const hash = "0xslowrecheck";
    env.localStorage.setItem(
      STORAGE_KEYS.TXS,
      JSON.stringify({
        [hash]: { hash, walletId, nodeUrl: "https://nodes.dusk.network", status: "submitted", submittedAt: Date.now() },
      })
    );

    let finishLookup;
    classifyTxPresenceMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLookup = () => resolve({ state: "not_found" });
        })
    );

    const recheckPromise = localSend({ type: "DUSK_UI_RECHECK_TX", hash });
    await vi.waitFor(() => expect(classifyTxPresenceMock).toHaveBeenCalledTimes(1));

    // While Tab A's lookup is in flight, Tab B claims ownership and records "mempool" in TXS.
    const lease = readWebSessionRecord();
    env.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...lease, epoch: lease.epoch + 1, ownerTabId: "tab-B", sessionId: "sess-B", reason: "unlock" })
    );
    const txs = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.TXS));
    txs[hash].status = "mempool";
    env.localStorage.setItem(STORAGE_KEYS.TXS, JSON.stringify(txs));

    // Tab A's slow lookup resolves with "not_found" -> MUST NOT overwrite Tab B's "mempool" status!
    finishLookup();
    await recheckPromise;
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.TXS))[hash].status).toBe("mempool");
  });

  it("enforces fail-closed default txStore write guard so direct forgetTxs/patchTxMeta (e.g. Activity settle) from a revoked tab cannot write tombstones", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const { forgetTxs, patchTxMeta } = await import("../shared/txStore.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    const hash = "0xactivitysettle";
    env.localStorage.setItem(
      STORAGE_KEYS.TXS,
      JSON.stringify({
        [hash]: { hash, walletId, nodeUrl: "https://nodes.dusk.network", status: "submitted", submittedAt: Date.now() },
      })
    );

    // Tab B takes over ownership without changing TXS_EPOCH.
    const lease = readWebSessionRecord();
    env.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...lease, epoch: lease.epoch + 1, ownerTabId: "tab-B", sessionId: "sess-B", reason: "unlock" })
    );

    // Direct calls with NO fence/lock arguments (as Activity / txDetails make) MUST fail closed!
    await forgetTxs([hash]);
    await patchTxMeta(hash, { status: "unknown", settled: true });
    const persisted = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.TXS));
    expect(persisted[hash]).toMatchObject({ hash, status: "submitted" });
    expect(persisted[hash].forgotten).toBeUndefined();
    expect(persisted[hash].settled).toBeUndefined();

    // Also verify an independent background forgetTxs queues on WALLET_LIFECYCLE_LOCK when another
    // operation holds it (never skips lock via shared depth!) and adoptLegacyTxs fails closed when revoked!
    const { adoptLegacyTxs } = await import("../shared/txStore.js");
    const { WALLET_LIFECYCLE_LOCK, withStorageLock } = await import("../shared/storageLock.js");
    await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    const legacyHash = "0xlegacytx";
    env.localStorage.setItem(
      STORAGE_KEYS.TXS,
      JSON.stringify({
        [hash]: { hash, walletId, nodeUrl: "https://nodes.dusk.network", status: "submitted", submittedAt: Date.now() },
        [legacyHash]: { hash: legacyHash, nodeUrl: "https://nodes.dusk.network", status: "executed", submittedAt: Date.now() },
      })
    );
    let releaseOuterLock;
    let enteredOuterLock;
    const outerLockHeld = new Promise((r) => (enteredOuterLock = r));
    const outerPromise = withStorageLock(WALLET_LIFECYCLE_LOCK, () => {
      enteredOuterLock();
      return new Promise((r) => (releaseOuterLock = r));
    });
    await outerLockHeld;

    // Start independent forgetTxs while WALLET_LIFECYCLE_LOCK is held: it MUST wait for outerPromise!
    let forgetDone = false;
    const forgetPromise = forgetTxs([hash]).then(() => {
      forgetDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(forgetDone).toBe(false);

    // Revoke before releasing the outer lock -> queued forgetTxs sees lost ownership once it acquires the lock!
    const lease2 = readWebSessionRecord();
    env.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...lease2, epoch: lease2.epoch + 1, ownerTabId: "tab-C", sessionId: "sess-C", reason: "unlock" })
    );
    releaseOuterLock();
    await Promise.all([outerPromise, forgetPromise]);
    expect(forgetDone).toBe(true);
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.TXS))[hash].forgotten).toBeUndefined();

    // adoptLegacyTxs while revoked MUST return 0 and leave legacy record untouched!
    expect(await adoptLegacyTxs(walletId)).toBe(0);
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.TXS))[legacyHash].walletId).toBeUndefined();
  });

  it("production app.js pagehide listener revokes ownership and locks engine SYNCHRONOUSLY before returning (no microtask delay)", async () => {
    const savedNavigator = globalThis.navigator;
    const { installFakeDom } = await import("../ui/testing/fakeDom.js");
    const dom = installFakeDom({ pathname: "/wallet/" });
    // Preserve our fake localStorage & navigator.locks while wiring app.js to the real fakeDom window/document.
    dom.document.body.innerHTML = "";
    const headerHost = dom.document.createElement("div");
    headerHost.id = "header-actions";
    const appHost = dom.document.createElement("div");
    appHost.id = "app";
    dom.document.body.append(headerHost, appHost);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("localStorage", env.localStorage);
    vi.stubGlobal("navigator", savedNavigator);

    // Load real production app.js (registers production window.addEventListener("pagehide", ...))
    // and real bus.js -> localBus.js.
    const { send } = await import("../wallet/bus.js");
    const { render } = await import("../ui/popup/app.js");

    const created = await send({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    expect(created.ok).toBe(true);
    expect(engine.unlocked).toBe(true);
    expect(engine.prePropagateFence()).toBe(true);
    await render({ forceRefresh: true });
    // Verify unlocked header renders profile chip before pagehide.
    expect(headerHost.querySelector(".account-chip")).not.toBeNull();
    expect(headerHost.textContent).toMatch(/Profile 1/i);
    const rawBefore = env.localStorage.getItem(STORAGE_KEYS.WEB_SESSION);

    // Dispatch pagehide directly on the REAL production listener in app.js and assert SYNCHRONOUSLY (zero await!).
    dom.window.dispatchEvent(new Event("pagehide"));
    expect(engine.unlocked).toBe(false);
    expect(engine.prePropagateFence()).toBe(false);
    expect(engine.abortShieldedSync).toHaveBeenCalled();
    expect(env.localStorage.getItem(STORAGE_KEYS.WEB_SESSION)).toBe(rawBefore);
    // Header profile chip MUST also be scrubbed synchronously before pagehide returns!
    expect(headerHost.querySelector(".account-chip")).toBeNull();
    expect(headerHost.textContent).not.toMatch(/Profile 1/i);
  });

  it("preserves shared WAITING_SENDS record when ownership is lost before followHandedOver persists TXS", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    await localSend({ type: "DUSK_UI_LOCK" });

    // Seed a handed-over waiting record owned by this wallet.
    const sendId = "send-handed-race";
    env.localStorage.setItem(
      STORAGE_KEYS.WAITING_SENDS,
      JSON.stringify({
        [sendId]: {
          sendId,
          walletId,
          nodeUrl: "https://nodes.dusk.network",
          profileIndex: 0,
          account: walletId,
          privacy: "public",
          to: "alice.dusk",
          lux: "1000000000",
          feeLux: "10000000",
          memo: "",
          at: Date.now(),
          hash: "0xhandedrace",
          nonce: "11",
        },
      })
    );

    // Pause handedOverState check, hold WALLET_LIFECYCLE_LOCK via a suspended DUSK_UI_SEND_TX,
    // revoke ownership before putTxMeta acquires the lock, then release: WAITING_SENDS MUST survive!
    let finishCheck;
    handedOverStateMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = () => resolve({ state: "in" });
        })
    );

    await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    await vi.waitFor(() => expect(handedOverStateMock).toHaveBeenCalledTimes(1));

    let finishSend;
    engine.sendTransaction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSend = () => resolve({ hash: "0xother", nonce: 12n });
        })
    );
    const sendPromise = localSend({
      type: "DUSK_UI_SEND_TX",
      params: { kind: "transfer", privacy: "public", to: "bob.dusk", amount: "1000000000" },
    });
    await vi.waitFor(() => expect(engine.sendTransaction).toHaveBeenCalledTimes(1));

    // Resolve handedOverState -> followHandedOver calls waitingHost.follow -> putTxMeta queues on WALLET_LIFECYCLE_LOCK!
    finishCheck();
    await new Promise((r) => setTimeout(r, 20));

    // Tab B takes over ownership while putTxMeta is queued on WALLET_LIFECYCLE_LOCK.
    const lease = readWebSessionRecord();
    env.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...lease, epoch: lease.epoch + 1, ownerTabId: "tab-B", sessionId: "sess-B", reason: "unlock" })
    );
    finishSend();
    await sendPromise;
    await new Promise((r) => setTimeout(r, 30));

    // Because putTxMeta failed closed (returned false), WAITING_SENDS MUST still contain send-handed-race!
    const kept = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS) || "{}");
    expect(kept[sendId]).toMatchObject({ hash: "0xhandedrace", nonce: "11" });
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.TXS) || "{}")["0xhandedrace"]).toBeUndefined();
  });

  it("does NOT deadlock when followHandedOver queues a guarded WAITING_SENDS write while DUSK_UI_RESET_WALLET holds WALLET_LIFECYCLE_LOCK", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    await localSend({ type: "DUSK_UI_LOCK" });

    const sendId = "send-deadlock-check";
    env.localStorage.setItem(
      STORAGE_KEYS.WAITING_SENDS,
      JSON.stringify({
        [sendId]: {
          sendId,
          walletId,
          nodeUrl: "https://nodes.dusk.network",
          profileIndex: 0,
          account: walletId,
          privacy: "public",
          to: "alice.dusk",
          lux: "1000000000",
          feeLux: "10000000",
          memo: "",
          at: Date.now(),
          hash: "0xdeadlockcheck",
          nonce: "15",
        },
      })
    );

    // Pause handedOverState("absent") so we can fire endKept(..., { lock: WALLET_LIFECYCLE_LOCK })
    // right while DUSK_UI_RESET_WALLET is holding WALLET_LIFECYCLE_LOCK inside checkResetPassword!
    let finishCheck;
    handedOverStateMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = () => resolve({ state: "absent" });
        })
    );
    await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    await vi.waitFor(() => expect(handedOverStateMock).toHaveBeenCalledTimes(1));

    const rev = currentWebVaultRevision();
    let enteredResetCheck;
    let resumeResetCheck;
    const atResetCheck = new Promise((r) => (enteredResetCheck = r));
    vaultHooks.beforeCheckResetPassword = () =>
      new Promise((resolve) => {
        enteredResetCheck();
        resumeResetCheck = resolve;
      });

    // DUSK_UI_RESET_WALLET acquires WALLET_LIFECYCLE_LOCK and pauses in checkResetPassword.
    const resetPromise = localSend({
      type: "DUSK_UI_RESET_WALLET",
      password: "Password123!",
      expectedVaultRevision: rev,
    });
    await atResetCheck;

    // Now followHandedOver resolves "absent" and attempts guarded endKept() while Reset holds WALLET_LIFECYCLE_LOCK!
    finishCheck();
    await new Promise((r) => setTimeout(r, 20));

    // Resume Reset -> clearWaitingSends() MUST NOT deadlock behind endKept()!
    resumeResetCheck();
    const resetRes = await Promise.race([
      resetPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("DEADLOCK: Reset hung waiting on waitingSends writes!")), 2000)),
    ]);
    expect(resetRes.ok).toBe(true);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS)).toBeNull();
  });

  it("aborts DUSK_UI_RESET_WALLET when pagehide fires DURING checkResetPassword (after first gen check), preserving resetEpoch and vault", async () => {
    const { send, teardownWebPageSync } = await import("../wallet/bus.js");
    await send({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const rev = currentWebVaultRevision();
    const epochBefore = readWebResetEpoch();
    const vaultBefore = env.localStorage.getItem(STORAGE_KEYS.VAULT_V2);

    // Pause strictly INSIDE checkResetPassword — AFTER the first entryLifecycleGen check has already passed!
    let enteredPasswordCheck;
    let resumePasswordCheck;
    const atPasswordCheck = new Promise((r) => (enteredPasswordCheck = r));
    vaultHooks.beforeCheckResetPassword = () =>
      new Promise((resolve) => {
        enteredPasswordCheck();
        resumePasswordCheck = resolve;
      });

    const resetPromise = send({
      type: "DUSK_UI_RESET_WALLET",
      password: "Password123!",
      expectedVaultRevision: rev,
    });
    await atPasswordCheck;
    // Page hides while checkResetPassword is in flight -> MUST be rejected by beginDestructiveReset(expectedLifecycleGen)!
    teardownWebPageSync();
    resumePasswordCheck();

    const resetRes = await resetPromise;
    expect(resetRes.error?.message).toMatch(/wallet locked/i);
    expect(readWebResetEpoch()).toBe(epochBefore);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(vaultBefore);
  });

  it("aborts DUSK_UI_RESTORE_WALLET when pagehide fires DURING getSettings (after post-walletIdOf gen check), preserving resetEpoch and vault", async () => {
    const { send, teardownWebPageSync } = await import("../wallet/bus.js");
    const mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    await send({ type: "DUSK_UI_CREATE_WALLET", mnemonic, password: "Password123!" });
    await send({ type: "DUSK_UI_LOCK" });
    const rev = currentWebVaultRevision();
    const epochBefore = readWebResetEpoch();
    const vaultBefore = env.localStorage.getItem(STORAGE_KEYS.VAULT_V2);

    // Pause strictly INSIDE getSettings during DUSK_UI_RESTORE_WALLET (first getSettings call after lockIfIdle is inside restore!).
    let enteredRestoreSettings;
    let resumeRestoreSettings;
    const atRestoreSettings = new Promise((r) => (enteredRestoreSettings = r));
    let seenWalletId = false;
    // Arm hook for restore's `await getSettings()` right before `beginDestructiveReset()`
    // (lockIfIdle returns early when already locked, so call #1 is restore's getSettings!).
    let getSettingsCalls = 0;
    settingsHooks.beforeGetSettings = () => {
      getSettingsCalls += 1;
      if (getSettingsCalls !== 1) return;
      seenWalletId = true;
      return new Promise((resolve) => {
        enteredRestoreSettings();
        resumeRestoreSettings = resolve;
      });
    };

    const restorePromise = send({
      type: "DUSK_UI_RESTORE_WALLET",
      mnemonic,
      password: "NewPassword123!",
      expectedVaultRevision: rev,
    });
    await atRestoreSettings;
    expect(seenWalletId).toBe(true);
    teardownWebPageSync();
    resumeRestoreSettings();

    const restoreRes = await restorePromise;
    expect(restoreRes.error?.message).toMatch(/wallet locked/i);
    expect(readWebResetEpoch()).toBe(epochBefore);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(vaultBefore);
  });

  it("refuses DUSK_UI_UNLOCK if localStorage is cleared mid-decrypt (never claims ownership on empty vault)", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic, password: "Password123!" });
    await localSend({ type: "DUSK_UI_LOCK" });

    // Simulate external localStorage.clear() right after unlockVault() decrypts the vault.
    vaultHooks.afterUnlockVault = () => {
      env.localStorage.clear();
    };
    try {
      const res = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
      expect(res.error?.message).toMatch(/vault is missing|cleared/i);
      expect(engine.unlocked).toBe(false);
      expect(readWebSessionRecord()).toBeNull();
    } finally {
      vaultHooks.afterUnlockVault = null;
    }

    // Legitimate v1 -> v2 migration during DUSK_UI_UNLOCK still succeeds and claims ownership cleanly!
    const v1Fixtures = (await import("../shared/fixtures/vault-v1.json")).default;
    env.localStorage.clear();
    env.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify(v1Fixtures.twelve.vault));
    const migrated = await localSend({ type: "DUSK_UI_UNLOCK", password: v1Fixtures.twelve.password });
    expect(migrated.ok).toBe(true);
    expect(engine.unlocked).toBe(true);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeTruthy();
    expect(readWebSessionRecord()?.sessionId).toBeTruthy();
  });

  it("scrubs first-wallet onboarding mnemonic DOM and state.onboard synchronously on pagehide", async () => {
    const savedNavigator = globalThis.navigator;
    const { installFakeDom } = await import("../ui/testing/fakeDom.js");
    const dom = installFakeDom({ pathname: "/wallet/" });
    dom.document.body.innerHTML = "";
    const headerHost = dom.document.createElement("div");
    headerHost.id = "header-actions";
    const appHost = dom.document.createElement("div");
    appHost.id = "app";
    dom.document.body.append(headerHost, appHost);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("localStorage", env.localStorage);
    vi.stubGlobal("navigator", savedNavigator);

    await import("../ui/popup/app.js");
    const { state } = await import("../ui/popup/state.js");

    // First-wallet Create (hasVault === false, isUnlocked === false, adding unset):
    // phrase words rendered in div elements and secrets in state.onboard.
    state.overview = { hasVault: false, isUnlocked: false };
    state.route = "onboard_create_phrase";
    state.onboard = {
      mode: "create",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "SuperSecretPassword1!",
      reveal: true,
    };
    const wordEl = dom.document.createElement("div");
    wordEl.className = "srp-word-text";
    wordEl.textContent = "abandon";
    appHost.appendChild(wordEl);

    // Fire real production pagehide listener and assert SYNCHRONOUSLY.
    dom.window.dispatchEvent(new Event("pagehide"));
    expect(appHost.textContent).not.toContain("abandon");
    expect(appHost.children.length).toBe(0);
    expect(state.onboard.mnemonic).toBeNull();
    expect(state.onboard.password).toBe("");
    expect(state.route).toBe("onboard_welcome");
  });

  it("preserves WAITING_SENDS with hash/nonce if putTxMeta fails (e.g. quota error) after a successful send handover", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    const sendId = "send-quota-preserve";
    let handOverFn = null;
    const engineMod = await import("../shared/walletEngine.js");
    // Capture the real handOver hook registered by localBus via noteHandingOver -> WAITING_SENDS.
    const setHookCalls = engineMod.setHandOverHook.mock.calls;
    handOverFn = setHookCalls[setHookCalls.length - 1]?.[0];
    expect(typeof handOverFn).toBe("function");

    // Simulate storage quota failure ONLY when persisting TXS (putTxMeta), while WAITING_SENDS succeeds.
    const origSetItem = env.localStorage.setItem.bind(env.localStorage);
    env.localStorage.setItem = (k, v) => {
      if (k === STORAGE_KEYS.TXS) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return origSetItem(k, v);
    };
    engine.sendTransaction.mockImplementationOnce(async () => {
      await handOverFn({ sendId, hash: "0xquota_tx", nonce: "7" });
      return { hash: "0xquota_tx", nonce: "7" };
    });

    try {
      const res = await localSend({
        type: "DUSK_UI_SEND_TX",
        sendId,
        walletId,
        params: { kind: "transfer", privacy: "public", to: "alice.dusk", amount: "1000000000" },
      });
      expect(res.ok).toBe(true);
      expect(res.result.hash).toBe("0xquota_tx");
      // TXS write failed -> WAITING_SENDS MUST retain the record with hash + nonce!
      const waiting = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS) || "{}");
      expect(waiting[sendId]).toMatchObject({ hash: "0xquota_tx", nonce: "7" });
    } finally {
      env.localStorage.setItem = origSetItem;
    }
  });

  it("blocks revoked tab DUSK_UI_DROP_UNSENT from deleting WAITING_SENDS while queued on WALLET_LIFECYCLE_LOCK", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const { WALLET_LIFECYCLE_LOCK, withStorageLock } = await import("../shared/storageLock.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    const walletId = created.accounts[0];
    env.localStorage.setItem(
      STORAGE_KEYS.WAITING_SENDS,
      JSON.stringify({
        "send-unsent-fence": {
          sendId: "send-unsent-fence",
          walletId,
          nodeUrl: "https://nodes.dusk.network",
          profileIndex: 0,
          privacy: "public",
          to: "alice.dusk",
          lux: "1000000000",
          feeLux: "1000000",
          memo: "",
          at: Date.now(),
          ended: "closed",
        },
      })
    );

    // Hold WALLET_LIFECYCLE_LOCK while Tab A initiates DUSK_UI_DROP_UNSENT, then another tab steals ownership!
    let releaseLock;
    let enteredLock;
    const atLock = new Promise((r) => (enteredLock = r));
    const lockHold = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
      enteredLock();
      await new Promise((r) => (releaseLock = r));
    });
    await atLock;

    const dropPromise = localSend({ type: "DUSK_UI_DROP_UNSENT", sendId: "send-unsent-fence" });
    await new Promise((r) => setTimeout(r, 15));
    // Tab B takes over ownership in localStorage before WALLET_LIFECYCLE_LOCK is released.
    const cur = readWebSessionRecord();
    env.localStorage.setItem(
      STORAGE_KEYS.WEB_SESSION,
      JSON.stringify({ ...cur, epoch: cur.epoch + 1, ownerTabId: "tab-other", sessionId: "sess-other" })
    );
    releaseLock();
    await lockHold;

    const res = await dropPromise;
    expect(res.error?.message).toMatch(/wallet locked/i);
    // Revoked tab MUST NOT have deleted WAITING_SENDS!
    const kept = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS) || "{}");
    expect(kept["send-unsent-fence"]).toBeTruthy();
  });

  it("does NOT resurrect a v1 vault cleared while PBKDF2 decryption is in flight, leaving vault keys and WEB_SESSION absent", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const v1Fixtures = (await import("../shared/fixtures/vault-v1.json")).default;
    env.localStorage.clear();
    env.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify(v1Fixtures.twelve.vault));

    // Clear storage strictly DURING decryption (before moveV1() runs).
    const origDecrypt = globalThis.crypto.subtle.decrypt.bind(globalThis.crypto.subtle);
    let clearedDuringDecrypt = false;
    const decryptSpy = vi.spyOn(globalThis.crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const plain = await origDecrypt(...args);
      if (!clearedDuringDecrypt) {
        clearedDuringDecrypt = true;
        env.localStorage.clear();
      }
      return plain;
    });

    try {
      const res = await localSend({ type: "DUSK_UI_UNLOCK", password: v1Fixtures.twelve.password });
      expect(clearedDuringDecrypt).toBe(true);
      expect(res.error).toBeTruthy();
      expect(engine.unlocked).toBe(false);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBeNull();
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
      expect(readWebSessionRecord()).toBeNull();
    } finally {
      decryptSpy.mockRestore();
    }
  });

  it("awaits waiting-send settlement before completing DUSK_UI_LOCK or DUSK_UI_SWITCH_WALLET (even while WAITING_SENDS lock is held)", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const { withStorageLock } = await import("../shared/storageLock.js");
    const m1 = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const m2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    const created = await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: m1, password: "Password123!" });
    const wallet1 = created.accounts[0];
    const added = await localSend({ type: "DUSK_UI_ADD_WALLET", mnemonic: m2, password: "Password123!" });
    expect(added.ok).toBe(true);
    const wallets = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).wallets;
    const key1 = wallets[0].id;
    const key2 = wallets[1].id;
    // Switch back to wallet 1 (adding wallet 2 made wallet 2 active).
    await localSend({ type: "DUSK_UI_SWITCH_WALLET", walletKey: key1, index: 0 });

    // Queue a waiting send on wallet 1 by rejecting first attempt with unreachableBeforeSent error.
    const offlineErr = () => Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
    engine.sendTransaction.mockRejectedValueOnce(offlineErr());
    const send1 = localSend({
      type: "DUSK_UI_SEND_TX",
      sendId: "send-lock-settle",
      walletId: wallet1,
      params: { kind: "transfer", privacy: "public", to: "alice.dusk", amount: "1000000000" },
    });
    await new Promise((r) => setTimeout(r, 25));

    // Hold STORAGE_KEYS.WAITING_SENDS lock, then trigger DUSK_UI_LOCK.
    let releaseLock1;
    let enteredLock1;
    const atLock1 = new Promise((r) => (enteredLock1 = r));
    const hold1 = withStorageLock(STORAGE_KEYS.WAITING_SENDS, async () => {
      enteredLock1();
      await new Promise((r) => (releaseLock1 = r));
    });
    await atLock1;

    let lockCompleted = false;
    const lockPromise = localSend({ type: "DUSK_UI_LOCK" }).then((r) => {
      lockCompleted = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(lockCompleted).toBe(false);

    releaseLock1();
    await hold1;
    const lockRes = await lockPromise;
    await send1.catch(() => {});
    expect(lockRes.ok).toBe(true);
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS))["send-lock-settle"].ended).toBe("locked");

    // Re-unlock, queue a second waiting send, hold WAITING_SENDS lock, then trigger DUSK_UI_SWITCH_WALLET.
    await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    engine.sendTransaction.mockRejectedValueOnce(offlineErr());
    const send2 = localSend({
      type: "DUSK_UI_SEND_TX",
      sendId: "send-switch-settle",
      walletId: wallet1,
      params: { kind: "transfer", privacy: "public", to: "alice.dusk", amount: "1000000000" },
    });
    await new Promise((r) => setTimeout(r, 25));

    let releaseLock2;
    let enteredLock2;
    const atLock2 = new Promise((r) => (enteredLock2 = r));
    const hold2 = withStorageLock(STORAGE_KEYS.WAITING_SENDS, async () => {
      enteredLock2();
      await new Promise((r) => (releaseLock2 = r));
    });
    await atLock2;

    let switchCompleted = false;
    const switchPromise = localSend({ type: "DUSK_UI_SWITCH_WALLET", walletKey: key2, index: 0 }).then((r) => {
      switchCompleted = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(switchCompleted).toBe(false);

    releaseLock2();
    await hold2;
    const switchRes = await switchPromise;
    await send2.catch(() => {});
    expect(switchRes.ok).toBe(true);
    expect(JSON.parse(env.localStorage.getItem(STORAGE_KEYS.WAITING_SENDS))["send-switch-settle"].ended).toBe("switched");
  });

  it("registers a web pending-nullifier fence that survives pagehide and cross-tab takeover but aborts on reset or storage clear", async () => {
    const { localSend, teardownWebPageSync } = await import("../wallet/localBus.js");
    const { createWebSessionController } = await import("./session.js");

    const mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic, password: "Password123!" });

    expect(typeof engine.pendingNullifierFence).toBe("function");
    const fence = engine.pendingNullifierFence();
    expect(fence()).toBe(true);

    // 1) Synchronous pagehide teardown revokes local ownership and locks keys,
    //    but the pending-nullifier fence stays true so a confirmed Phoenix tx still reserves its notes.
    teardownWebPageSync();
    expect(engine.unlocked).toBe(false);
    expect(fence()).toBe(true);

    // 2) Another tab claiming the SAME wallet (non-destructive takeover) keeps the fence true
    //    so confirmed spent nullifiers still land in IDB before/while the new tab selects notes.
    const tabB = createWebSessionController();
    tabB.claim({ reason: "unlock" });
    expect(fence()).toBe(true);

    // 3) A destructive reset bumps resetEpoch -> fence flips false immediately.
    tabB.beginDestructiveReset({ reason: "reset" });
    expect(fence()).toBe(false);

    // 4) A fresh send started at the new resetEpoch fails closed if browser storage is wiped.
    const fence2 = engine.pendingNullifierFence();
    expect(fence2()).toBe(true);
    env.localStorage.clear();
    expect(fence2()).toBe(false);
  });

  it("refuses Create and Restore session claim when VAULT_V2 is replaced during post-creation ensureEngineConfigured()", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const mnemonicA = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const vaultB = JSON.stringify({ version: 2, wallets: [{ id: "vault-b", n: 1, data: "b", iv: "b", salt: "b", iterations: 900000 }] });

    // 1) DUSK_UI_CREATE_WALLET: replace VAULT_V2 during post-createVault ensureEngineConfigured().
    settingsHooks.beforeGetSettings = () => {
      env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, vaultB);
      settingsHooks.beforeGetSettings = null;
    };
    const createRes = await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" });
    expect(createRes.error?.message).toMatch(/changed in another tab/i);
    expect(engine.unlocked).toBe(false);
    expect(readWebSessionRecord()).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(vaultB);

    // 2) DUSK_UI_RESTORE_WALLET: seed clean vault, lock, then replace VAULT_V2 during post-createVault ensureEngineConfigured().
    env.localStorage.clear();
    const seeded = await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" });
    expect(seeded.ok).toBe(true);
    const rev = currentWebVaultRevision();
    await localSend({ type: "DUSK_UI_LOCK" });

    let getSettingsCalls = 0;
    settingsHooks.beforeGetSettings = () => {
      getSettingsCalls += 1;
      // 1st call reads listedSettings() before beginDestructiveReset; 2nd call is ensureEngineConfigured() after createVault().
      if (getSettingsCalls === 2) {
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, vaultB);
        settingsHooks.beforeGetSettings = null;
      }
    };
    const restoreRes = await localSend({
      type: "DUSK_UI_RESTORE_WALLET",
      mnemonic: mnemonicA,
      password: "NewPassword123!",
      expectedVaultRevision: rev,
    });
    expect(restoreRes.error?.message).toMatch(/changed in another tab/i);
    expect(engine.unlocked).toBe(false);
    expect(readWebSessionRecord()?.ownerTabId).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(vaultB);
  });

  it("blocks Change password and Add wallet from recreating a cleared vault or clobbering a replacement vault during seal()", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const mnemonicA = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const mnemonicB = "legal winner thank year wave sausage worth useful legal winner thank yellow";

    const created = await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" });
    expect(created.ok).toBe(true);

    // 1) External localStorage.clear() + storage event while DUSK_UI_CHANGE_PASSWORD awaits seal().
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let clearedOnce = false;
    const encryptSpy1 = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      const out = await realEncrypt(...args);
      if (!clearedOnce) {
        clearedOnce = true;
        env.localStorage.clear();
        env.win.triggerStorage(null);
      }
      return out;
    });
    try {
      const res = await localSend({
        type: "DUSK_UI_CHANGE_PASSWORD",
        password: "Password123!",
        newPassword: "NewPassword123!",
      });
      expect(res.error?.message).toMatch(/wallet locked/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
      expect(readWebSessionRecord()).toBeNull();
    } finally {
      encryptSpy1.mockRestore();
    }

    // Wait for revoke drain to lock the in-memory engine cleanly.
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.unlocked).toBe(false);

    // 2) Silent external VAULT_V2 replacement (no storage event) during DUSK_UI_ADD_WALLET seal().
    const created2 = await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" });
    expect(created2.ok).toBe(true);
    const foreignVault = JSON.stringify({ version: 2, wallets: [{ id: "foreign", n: 1, data: "x", iv: "x", salt: "x", iterations: 900000 }] });
    let replacedOnce = false;
    const encryptSpy2 = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      const out = await realEncrypt(...args);
      if (!replacedOnce) {
        replacedOnce = true;
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreignVault);
      }
      return out;
    });
    try {
      const addRes = await localSend({
        type: "DUSK_UI_ADD_WALLET",
        mnemonic: mnemonicB,
        password: "Password123!",
      });
      expect(addRes.error?.code).toBe(4100);
      expect(addRes.error?.message).toMatch(/wallet locked/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreignVault);
    } finally {
      encryptSpy2.mockRestore();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.unlocked).toBe(false);
  });

  it("refuses Create and Restore when a foreign vault appears during seal() or before Restore clearVault()", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const mnemonicA = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const foreignVault = JSON.stringify({ version: 2, wallets: [{ id: "foreign-seal", n: 1, data: "f", iv: "f", salt: "f", iterations: 900000 }] });
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);

    // 1) DUSK_UI_CREATE_WALLET: foreign vault appears while createVault() awaits seal() -> requireEmpty rejects & keeps foreign vault.
    let planted = false;
    const encCreate = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      const out = await realEncrypt(...args);
      if (!planted) {
        planted = true;
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreignVault);
      }
      return out;
    });
    try {
      const res = await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" });
      expect(res.error?.message).toMatch(/already exists/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreignVault);
      expect(engine.unlocked).toBe(false);
    } finally {
      encCreate.mockRestore();
    }

    // 2) DUSK_UI_RESTORE_WALLET: foreign vault appears while createVault() awaits seal() -> requireEmpty rejects & keeps foreign vault.
    env.localStorage.clear();
    expect((await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" })).ok).toBe(true);
    const rev1 = currentWebVaultRevision();
    await localSend({ type: "DUSK_UI_LOCK" });
    let plantedRestore = false;
    const encRestore = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      const out = await realEncrypt(...args);
      if (!plantedRestore) {
        plantedRestore = true;
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreignVault);
      }
      return out;
    });
    try {
      const res = await localSend({
        type: "DUSK_UI_RESTORE_WALLET",
        mnemonic: mnemonicA,
        password: "NewPassword123!",
        expectedVaultRevision: rev1,
      });
      expect(res.error?.message).toMatch(/already exists/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreignVault);
      expect(engine.unlocked).toBe(false);
    } finally {
      encRestore.mockRestore();
    }

    // 3) DUSK_UI_RESTORE_WALLET: silent replacement while clearVault() is queued on vaultLock is NOT deleted.
    const { withStorageLock } = await import("../shared/storageLock.js");
    env.localStorage.clear();
    expect((await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" })).ok).toBe(true);
    const rev2 = currentWebVaultRevision();
    await localSend({ type: "DUSK_UI_LOCK" });
    let releaseVaultLock;
    let enteredVaultLock;
    const vaultLockHeld = new Promise((r) => (enteredVaultLock = r));
    const holdVaultLock = withStorageLock(STORAGE_KEYS.VAULT_V2, async () => {
      enteredVaultLock();
      await new Promise((r) => (releaseVaultLock = r));
    });
    await vaultLockHeld;
    let reachedClearVault;
    const clearVaultQueued = new Promise((r) => (reachedClearVault = r));
    const origLockReq = globalThis.navigator.locks.request.bind(globalThis.navigator.locks);
    globalThis.navigator.locks.request = (name, optsOrCb, maybeCb) => {
      if (name === `dusk-wallet:${STORAGE_KEYS.VAULT_V2}`) reachedClearVault();
      return origLockReq(name, optsOrCb, maybeCb);
    };
    const restoreQueued = localSend({
      type: "DUSK_UI_RESTORE_WALLET",
      mnemonic: mnemonicA,
      password: "NewPassword123!",
      expectedVaultRevision: rev2,
    });
    await clearVaultQueued;
    globalThis.navigator.locks.request = origLockReq;
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreignVault);
    releaseVaultLock();
    await holdVaultLock;
    const queuedRes = await restoreQueued;
    expect(queuedRes.error?.message).toMatch(/changed in another tab/i);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreignVault);
    expect(engine.unlocked).toBe(false);
  });

  it("fences DUSK_UI_REMOVE_WALLET (happy path + clear during openForChange), pending v1 migration mutations, and post-revocation rollback", async () => {
    const { localSend, teardownWebPageSync } = await import("../wallet/localBus.js");
    const { encryptMnemonic } = await import("../shared/fixtures/sealedPhrase.js");
    const { serializeEncryptInfo } = await import("../shared/crypto.js");
    const mnemonicA = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const mnemonicB = "legal winner thank year wave sausage worth useful legal winner thank yellow";

    // 1) DUSK_UI_REMOVE_WALLET happy path keeps ownership and updates vaultRevision; fenced clear blocks recreate.
    expect((await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" })).ok).toBe(true);
    const add1 = await localSend({ type: "DUSK_UI_ADD_WALLET", mnemonic: mnemonicB, password: "Password123!" });
    expect(add1.ok).toBe(true);
    const revBeforeRemove = currentWebVaultRevision();
    const removed = await localSend({ type: "DUSK_UI_REMOVE_WALLET", walletKey: add1.result.walletKey, password: "Password123!" });
    expect(removed.ok).toBe(true);
    expect(engine.unlocked).toBe(true);
    expect(currentWebVaultRevision()).not.toBe(revBeforeRemove);

    // Re-add second wallet, then wipe storage during resetUnlockFailures() (after openVault read `record`, right before writeV2).
    const add2 = await localSend({ type: "DUSK_UI_ADD_WALLET", mnemonic: mnemonicB, password: "Password123!" });
    expect(add2.ok).toBe(true);
    const origRemoveItem = env.localStorage.removeItem.bind(env.localStorage);
    let clearedRemove = false;
    env.localStorage.removeItem = (k) => {
      origRemoveItem(k);
      if (!clearedRemove && k === STORAGE_KEYS.UNLOCK_GUARD) {
        clearedRemove = true;
        env.localStorage.clear();
      }
    };
    try {
      const failRemove = await localSend({ type: "DUSK_UI_REMOVE_WALLET", walletKey: add2.result.walletKey, password: "Password123!" });
      expect(failRemove.error?.code).toBe(4100);
      expect(failRemove.error?.message).toMatch(/wallet locked/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
    } finally {
      env.localStorage.removeItem = origRemoveItem;
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.unlocked).toBe(false);

    // 2) Pending v1 vault (v1Left on unlock): Change password completes moveV1 -> v2, deletes v1, and stays owner.
    const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const seedPendingV1Unlock = async () => {
      env.localStorage.clear();
      const v1Record = serializeEncryptInfo(await encryptMnemonic(mnemonicA, "Password123!"));
      env.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify(v1Record));
      // Fail the first VAULT_V2 write during unlock so unlock succeeds with v1Left = true.
      const origSet = env.localStorage.setItem.bind(env.localStorage);
      let failOnce = true;
      env.localStorage.setItem = (k, v) => {
        if (failOnce && k === STORAGE_KEYS.VAULT_V2) {
          failOnce = false;
          throw new Error("transient write fail");
        }
        origSet(k, v);
      };
      try {
        const u = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
        expect(u.ok).toBe(true);
      } finally {
        env.localStorage.setItem = origSet;
      }
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBeTruthy();
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
      return v1Record;
    };

    await seedPendingV1Unlock();
    const movedChange = await localSend({ type: "DUSK_UI_CHANGE_PASSWORD", password: "Password123!", newPassword: "NewPassword123!" });
    expect(movedChange.ok).toBe(true);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeTruthy();
    expect(engine.unlocked).toBe(true);

    // 3) Pending v1 vault + pagehide mid-moveV1: vaultLocked propagates (does not fall back to v1Left) and does not write VAULT_V2.
    await seedPendingV1Unlock();
    let revokedMidMove = false;
    const decMove = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const out = await realDecrypt(...args);
      if (!revokedMidMove) {
        revokedMidMove = true;
        teardownWebPageSync();
      }
      return out;
    });
    try {
      const res = await localSend({ type: "DUSK_UI_CHANGE_PASSWORD", password: "Password123!", newPassword: "NewPassword123!" });
      expect(res.error?.code).toBe(4100);
      expect(res.error?.message).toMatch(/wallet locked/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBeTruthy();
    } finally {
      decMove.mockRestore();
    }

    // 4) writeV2 verification failure after pagehide revocation does NOT perform a stale rollback write.
    env.localStorage.clear();
    expect((await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" })).ok).toBe(true);
    const beforeRollbackRaw = env.localStorage.getItem(STORAGE_KEYS.VAULT_V2);
    let afterWriteRaw = null;
    let decryptCalls = 0;
    const decRollback = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      decryptCalls += 1;
      // 1st decrypt: openForChange(oldPassword); 2nd decrypt: writeV2 read-back verify of the new ciphertext.
      if (decryptCalls === 2) {
        afterWriteRaw = env.localStorage.getItem(STORAGE_KEYS.VAULT_V2);
        teardownWebPageSync();
        throw new Error("simulated read-back decrypt failure");
      }
      return realDecrypt(...args);
    });
    try {
      const res = await localSend({ type: "DUSK_UI_CHANGE_PASSWORD", password: "Password123!", newPassword: "NewPassword123!" });
      expect(res.error?.message).toMatch(/couldn't be saved/i);
      expect(afterWriteRaw).toBeTruthy();
      expect(afterWriteRaw).not.toBe(beforeRollbackRaw);
      // Rollback must NOT have reverted VAULT_V2 back to beforeRollbackRaw after pagehide revoked authority.
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(afterWriteRaw);
    } finally {
      decRollback.mockRestore();
    }
  });

  it("rejects v1+v2 unlock when a coexisting v2 wallet is replaced mid-decrypt retaining its ID, and fences Reset across checkResetPassword and clearVault()", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const { encryptMnemonic } = await import("../shared/fixtures/sealedPhrase.js");
    const { serializeEncryptInfo } = await import("../shared/crypto.js");
    const { withStorageLock } = await import("../shared/storageLock.js");
    const mnemonicA = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const mnemonicB = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    const mnemonicV1 = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

    // 1) v1 + v2 coexist: replace v2 wallet with DIFFERENT mnemonic retaining the SAME id during unlock decryption.
    const sealedA = serializeEncryptInfo(await encryptMnemonic(mnemonicA, "Password123!"));
    const sealedB = serializeEncryptInfo(await encryptMnemonic(mnemonicB, "Password123!"));
    const sealedV1 = serializeEncryptInfo(await encryptMnemonic(mnemonicV1, "Password123!"));
    const initialV2 = { version: 2, wallets: [{ id: "shared-id", n: 1, ...sealedA }] };
    const replacedV2 = JSON.stringify({ version: 2, wallets: [{ id: "shared-id", n: 1, ...sealedB }] });
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(initialV2));
    env.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify(sealedV1));

    const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let swapped = false;
    const decSpy = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const out = await realDecrypt(...args);
      if (!swapped) {
        swapped = true;
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, replacedV2);
      }
      return out;
    });
    try {
      const unlockRes = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
      expect(unlockRes.ok).toBeUndefined();
      expect(engine.unlocked).toBe(false);
      expect(readWebSessionRecord()).toBeNull();
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(replacedV2);
    } finally {
      decSpy.mockRestore();
    }

    // 2) Reset: replacing VAULT_V2 during checkResetPassword() aborts BEFORE beginDestructiveReset or clearVault().
    env.localStorage.clear();
    expect((await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" })).ok).toBe(true);
    const revBeforeReset = currentWebVaultRevision();
    const epochBeforeReset = readWebResetEpoch();
    const foreignVault = JSON.stringify({ version: 2, wallets: [{ id: "foreign-reset", n: 1, ...sealedB }] });
    let replacedDuringCheck = false;
    const decReset = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const out = await realDecrypt(...args);
      if (!replacedDuringCheck) {
        replacedDuringCheck = true;
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreignVault);
      }
      return out;
    });
    try {
      const res = await localSend({
        type: "DUSK_UI_RESET_WALLET",
        password: "Password123!",
        expectedVaultRevision: revBeforeReset,
      });
      expect(res.error?.message).toMatch(/changed in another tab/i);
      expect(readWebResetEpoch()).toBe(epochBeforeReset);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreignVault);
    } finally {
      decReset.mockRestore();
    }

    // 3) Reset: replacing VAULT_V2 while clearVault() is queued on vaultLock does NOT delete the replacement vault.
    env.localStorage.clear();
    expect((await localSend({ type: "DUSK_UI_CREATE_WALLET", mnemonic: mnemonicA, password: "Password123!" })).ok).toBe(true);
    const revQueued = currentWebVaultRevision();
    const origClearPermissions = env.localStorage.removeItem.bind(env.localStorage);
    let releaseResetVaultLock;
    let holdResetVaultLock = Promise.resolve();
    let queuedClearVault;
    const clearVaultWaiting = new Promise((r) => (queuedClearVault = r));
    const origReq = globalThis.navigator.locks.request.bind(globalThis.navigator.locks);
    let armedHold = false;
    env.localStorage.removeItem = (k) => {
      origClearPermissions(k);
      if (!armedHold && k === STORAGE_KEYS.PERMISSIONS_V2) {
        armedHold = true;
        holdResetVaultLock = withStorageLock(STORAGE_KEYS.VAULT_V2, async () => {
          await new Promise((r) => (releaseResetVaultLock = r));
        });
        globalThis.navigator.locks.request = (name, optsOrCb, maybeCb) => {
          if (name === `dusk-wallet:${STORAGE_KEYS.VAULT_V2}`) queuedClearVault();
          return origReq(name, optsOrCb, maybeCb);
        };
      }
    };
    try {
      const resetPromise = localSend({
        type: "DUSK_UI_RESET_WALLET",
        password: "Password123!",
        expectedVaultRevision: revQueued,
      });
      await clearVaultWaiting;
      globalThis.navigator.locks.request = origReq;
      env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreignVault);
      releaseResetVaultLock();
      await holdResetVaultLock;
      const queuedResetRes = await resetPromise;
      expect(queuedResetRes.error?.message).toMatch(/changed in another tab/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreignVault);
    } finally {
      env.localStorage.removeItem = origClearPermissions;
      globalThis.navigator.locks.request = origReq;
    }

    // 4) Reset on a legitimate v1-only vault (where checkResetPassword migrates v1 -> v2) still succeeds cleanly.
    env.localStorage.clear();
    env.localStorage.setItem(STORAGE_KEYS.VAULT, JSON.stringify(sealedV1));
    const revV1 = currentWebVaultRevision();
    const v1ResetRes = await localSend({
      type: "DUSK_UI_RESET_WALLET",
      password: "Password123!",
      expectedVaultRevision: revV1,
    });
    expect(v1ResetRes.ok).toBe(true);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBeNull();
  });

  it("refuses v1/v2 deterministic-ID phrase collision, pins post-unlock migration record checks, and rejects empty-Reset vault race", async () => {
    const { localSend } = await import("../wallet/localBus.js");
    const { encryptMnemonic } = await import("../shared/fixtures/sealedPhrase.js");
    const { serializeEncryptInfo, utf8ToBytes } = await import("../shared/crypto.js");
    const { sha256Hex } = await import("../shared/bytes.js");
    const mnemonicA = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const mnemonicB = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    const mnemonicV1 = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

    const sealedA = serializeEncryptInfo(await encryptMnemonic(mnemonicA, "Password123!"));
    const sealedB = serializeEncryptInfo(await encryptMnemonic(mnemonicB, "Password123!"));
    const sealedV1 = serializeEncryptInfo(await encryptMnemonic(mnemonicV1, "Password123!"));
    const v1DeterministicId = `v1-${(await sha256Hex(utf8ToBytes(String(sealedV1.salt)))).slice(0, 32)}`;

    // 1) Coexisting live decryptable v2 wallet colliding with v1's deterministic ID (different phrase):
    //    must reject without overwriting either key or claiming ownership.
    const collidingV2 = JSON.stringify({ version: 2, wallets: [{ id: v1DeterministicId, n: 1, ...sealedA }] });
    const rawV1 = JSON.stringify(sealedV1);
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, collidingV2);
    env.localStorage.setItem(STORAGE_KEYS.VAULT, rawV1);
    const collideRes = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    expect(collideRes.ok).toBeUndefined();
    expect(engine.unlocked).toBe(false);
    expect(readWebSessionRecord()).toBeNull();
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(collidingV2);
    expect(env.localStorage.getItem(STORAGE_KEYS.VAULT)).toBe(rawV1);

    // 2) After v1+v2 migration completes inside unlockVault(), replacing a v2 wallet under the SAME id
    //    must be rejected by localBus's resolveExpectedVaultState() exact-record check.
    env.localStorage.clear();
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify({ version: 2, wallets: [{ id: "keep-id", n: 1, ...sealedA }] }));
    env.localStorage.setItem(STORAGE_KEYS.VAULT, rawV1);
    vaultHooks.afterUnlockVault = () => {
      const current = JSON.parse(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2));
      const swapped = {
        ...current,
        wallets: current.wallets.map((w) => (w.id === "keep-id" ? { ...w, ...sealedB } : w)),
      };
      env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, JSON.stringify(swapped));
      vaultHooks.afterUnlockVault = null;
    };
    const postSwapRes = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    expect(postSwapRes.error?.message).toMatch(/changed in another tab/i);
    expect(engine.unlocked).toBe(false);
    expect(readWebSessionRecord()).toBeNull();

    // 3) After v1-only migration completes inside unlockVault(), injecting RESET_PENDING must also reject.
    env.localStorage.clear();
    env.localStorage.setItem(STORAGE_KEYS.VAULT, rawV1);
    vaultHooks.afterUnlockVault = () => {
      env.localStorage.setItem(STORAGE_KEYS.RESET_PENDING, JSON.stringify({ at: Date.now() }));
      vaultHooks.afterUnlockVault = null;
    };
    const postRpRes = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    expect(postRpRes.error?.message).toMatch(/changed in another tab/i);
    expect(engine.unlocked).toBe(false);
    expect(readWebSessionRecord()).toBeNull();

    // 3b) After v1+v2 migration completes inside unlockVault(), restoring BOTH original raw records (before.sig)
    //     must STILL reject because migratedV2 proves migration already ran.
    env.localStorage.clear();
    const origV2Raw = JSON.stringify({ version: 2, wallets: [{ id: "keep-id", n: 1, ...sealedA }] });
    env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, origV2Raw);
    env.localStorage.setItem(STORAGE_KEYS.VAULT, rawV1);
    vaultHooks.afterUnlockVault = () => {
      env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, origV2Raw);
      env.localStorage.setItem(STORAGE_KEYS.VAULT, rawV1);
      vaultHooks.afterUnlockVault = null;
    };
    const revertedMigRes = await localSend({ type: "DUSK_UI_UNLOCK", password: "Password123!" });
    expect(revertedMigRes.error?.message).toMatch(/changed in another tab/i);
    expect(engine.unlocked).toBe(false);
    expect(readWebSessionRecord()).toBeNull();

    // 4) Empty Reset (no vault at entry): rejects partially unreadable snapshot (RESET_PENDING read throws)
    //    without bumping resetEpoch, and a foreign vault appearing before clearVault() is NOT deleted.
    env.localStorage.clear();
    const epochBeforeUnreadable = readWebResetEpoch();
    const origGetItem = env.localStorage.getItem.bind(env.localStorage);
    env.localStorage.getItem = (k) => {
      if (k === STORAGE_KEYS.RESET_PENDING) throw new Error("storage blocked");
      return origGetItem(k);
    };
    try {
      const unreadableRes = await localSend({ type: "DUSK_UI_RESET_WALLET" });
      expect(unreadableRes.error?.message).toMatch(/changed in another tab/i);
      expect(readWebResetEpoch()).toBe(epochBeforeUnreadable);
    } finally {
      env.localStorage.getItem = origGetItem;
    }

    env.localStorage.clear();
    const foreign = JSON.stringify({ version: 2, wallets: [{ id: "empty-race", n: 1, ...sealedB }] });
    const origRemove = env.localStorage.removeItem.bind(env.localStorage);
    let plantedOnEmpty = false;
    env.localStorage.removeItem = (k) => {
      origRemove(k);
      if (!plantedOnEmpty && k === STORAGE_KEYS.PERMISSIONS_V2) {
        plantedOnEmpty = true;
        env.localStorage.setItem(STORAGE_KEYS.VAULT_V2, foreign);
      }
    };
    try {
      const emptyResetRes = await localSend({ type: "DUSK_UI_RESET_WALLET" });
      expect(emptyResetRes.error?.message).toMatch(/changed in another tab/i);
      expect(env.localStorage.getItem(STORAGE_KEYS.VAULT_V2)).toBe(foreign);
    } finally {
      env.localStorage.removeItem = origRemove;
    }
  });
  it("lists Connected sites in Overview and disconnects them, poking other tabs so an open connect window notices", async () => {
    const posted = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        postMessage(msg) {
          posted.push(msg);
        }
        addEventListener() {}
        removeEventListener() {}
        close() {}
      }
    );
    const { localSend } = await import("../wallet/localBus.js");
    const { approveOrigin, getPermissions } = await import("../shared/permissions.js");
    const created = await localSend({
      type: "DUSK_UI_CREATE_WALLET",
      mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      password: "Password123!",
    });
    expect(created.ok).toBe(true);
    const walletId = created.accounts[0];
    const account = created.accounts[0];
    for (const origin of ["https://a.example", "https://b.example"]) {
      await approveOrigin(origin, { profileId: `account:0:${account}`, accountIndex: 0, grants: { publicAccount: true } }, walletId);
    }

    const overview = await localSend({ type: "DUSK_UI_OVERVIEW" });
    expect(overview.permissions.map((p) => [p.origin, p.walletId])).toEqual([
      ["https://a.example", walletId],
      ["https://b.example", walletId],
    ]);
    expect(overview.siteRecords).toBeTypeOf("object");

    posted.length = 0;
    expect((await localSend({ type: "DUSK_UI_DISCONNECT_ORIGIN", origin: "https://a.example", walletId })).ok).toBe(true);
    expect(Object.keys(await getPermissions(walletId))).toEqual(["https://b.example"]);
    expect(posted).toContainEqual({ type: "sync" });

    // Another wallet's screen can't disconnect this one's sites.
    expect((await localSend({ type: "DUSK_UI_CLEAR_PERMISSIONS", walletId: "wrong-wallet" })).error).toBeTruthy();
    expect(Object.keys(await getPermissions(walletId))).toEqual(["https://b.example"]);

    posted.length = 0;
    expect((await localSend({ type: "DUSK_UI_CLEAR_PERMISSIONS", walletId, siteWallets: [walletId] })).ok).toBe(true);
    expect(await getPermissions(walletId)).toEqual({});
    expect(posted).toContainEqual({ type: "sync" });
  });
});
