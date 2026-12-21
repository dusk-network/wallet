import { backgroundSender } from "../shared/fixtures/host.js";
import { memoryStorage } from "../shared/fixtures/memoryStorage.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ERROR_CODES } from "../shared/errors.js";

const SHIELDED_ADDRESS =
  "62b5giMnKSpczFSdeLAouS76DZRB6Ny755WTUbJ7sp9dXMJptfe3gknP3XRubWkT1apSZ4YPanSVFjBJBP2SV6wU";

const mocks = vi.hoisted(() => ({
  listener: null,
  sentMessages: [],
  classifyTxPresence: vi.fn(),
  // Where a payment handed over without a clear answer stands, as the node says it.
  handedOverState: vi.fn(async () => ({ state: "unknown" })),
  // The account's nonce as the node has it now, its mempool's included.
  accountNonceNow: vi.fn(async () => 41n),
  accountNonce: vi.fn(async () => 41n),
  notifyTxExecuted: vi.fn(async () => true),
  requestUserApproval: vi.fn(async () => null),
  bindPendingWallet: vi.fn(() => true),
  alarmListeners: [],
  alarmsCreate: vi.fn(),
  // Whether the node answers when it's asked whether it does.
  nodeAnswers: true,
}));

vi.mock("../shared/txLifecycle.js", async (importOriginal) => ({
  ...(await importOriginal()),
  classifyTxPresence: mocks.classifyTxPresence,
  handedOverState: mocks.handedOverState,
  accountNonceNow: mocks.accountNonceNow,
  accountNonce: mocks.accountNonce,
}));

vi.mock("../background/engineHost.js", () => ({
  engineCall: vi.fn(async () => true),
  ensureEngineConfigured: vi.fn(async () => true),
  getEngineStatus: vi.fn(async () => ({
    isUnlocked: true,
    accounts: ["acct0"],
    addresses: ["addr0"],
    selectedAccountIndex: 0,
  })),
  getEngineStatusStrict: vi.fn(async () => ({
    isUnlocked: true,
    accounts: ["acct0"],
    addresses: ["addr0"],
    selectedAccountIndex: 0,
  })),
  invalidateEngineConfig: vi.fn(() => {}),
  // The engine page the calls are bound to.
  engineInstanceId: vi.fn(() => "engine-1"),
  handleEngineReady: vi.fn(() => {}),
  // Firefox's engine tab closing: the background's listener, for a test to close it.
  onEngineClosed: vi.fn((listener) => {
    mocks.engineClosed = listener;
  }),
}));

// The waiting requests themselves, and how they end, as pending.js keeps them.
vi.mock("../background/pending.js", async (importOriginal) => ({
  ...(await importOriginal()),
  bindPendingWallet: mocks.bindPendingWallet,
  getPending: vi.fn(() => null),
  requestUserApproval: mocks.requestUserApproval,
  resolvePendingDecision: vi.fn(() => ({ ok: true })),
}));

vi.mock("../background/dappEvents.js", () => ({
  broadcastChainChangedAll: vi.fn(async () => {}),
  broadcastProfilesChangedAll: vi.fn(async () => {}),
  bindPortsForSenderOrigin: vi.fn(() => {}),
  providerStateFor: vi.fn(async () => ({})),
  registerDappPort: vi.fn(() => {}),
  registerStorageChangeForwarder: vi.fn(() => {}),
}));

vi.mock("../background/txNotify.js", () => ({
  askPhoneNotices: vi.fn(async () => "asked"),
  notifyTxSubmitted: vi.fn(async () => true),
  notifyTxExecuted: mocks.notifyTxExecuted,
  registerTxNotificationHandlers: vi.fn(() => {}),
}));

vi.mock("../shared/vault.js", () => ({
  clearVault: vi.fn(),
  // The vault's check of a password, for the wallet open.
  checkVaultPassword: vi.fn(async (password, id) => {
    if (password !== "the password" || id !== "wallet-key") throw new Error("Incorrect password");
  }),
  // The open wallet's phrase, for the password that opens it: a public BIP39 test phrase.
  vaultPhrase: vi.fn(async (password, id) => {
    if (password !== "the password" || id !== "wallet-key") throw new Error("Incorrect password");
    return "legal winner thank year wave sausage worth useful legal winner thank yellow";
  }),
  // Three wallets in the vault: the two the password opened, and one another opens.
  countVaultWallets: vi.fn(async () => 3),
  createVault: vi.fn(async () => ({ ok: true })),
  loadVault: vi.fn(async () => ({ v: 1 })),
  unlockVault: vi.fn(async () => "mnemonic"),
}));

vi.mock("../shared/accountNames.js", () => ({
  getAccountNames: vi.fn(async () => ({})),
}));

vi.mock("../shared/assetsStore.js", () => ({
  getWatchedAssets: vi.fn(async () => ({ tokens: [], nfts: [] })),
  watchToken: vi.fn(async () => true),
  unwatchToken: vi.fn(async () => true),
  watchNft: vi.fn(async () => true),
  unwatchNft: vi.fn(async () => true),
}));

vi.mock("../shared/networkStatus.js", async (importOriginal) => ({
  // How often it checks, and what a check said, as the wallet has them.
  checkEveryMs: (await importOriginal()).checkEveryMs,
  statusWords: (await importOriginal()).statusWords,
  getNetworkStatus: vi.fn(async () => ({ checkedAt: 0 })),
  checkAllEndpoints: vi.fn(async () => ({ ok: true })),
  resetNetworkStatus: vi.fn(async () => {}),
  isStatusStale: vi.fn(() => false),
  chainIdForChoice: vi.fn(async () => null),
  statusChainRefusal: vi.fn(() => ""),
  checkNode: vi.fn(async (nodeUrl) => ({ nodeStatus: mocks.nodeAnswers ? "online" : "offline", nodeUrl })),
}));

vi.mock("../platform/extensionApi.js", () => ({
  getExtensionApi: () => ({
    runtime: {
      id: "test-runtime",
      getManifest: () => ({ version: "0.0.0-test" }),
      onMessage: {
        addListener: (fn) => {
          mocks.listener = fn;
        },
      },
      onInstalled: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
    },
    alarms: {
      clear: vi.fn(),
      create: mocks.alarmsCreate,
      onAlarm: {
        addListener: (fn) => {
          mocks.alarmListeners.push(fn);
        },
      },
    },
  }),
  alarmsClear: vi.fn(async () => true),
  runtimeGetURL: (p) => `chrome-extension://wallet/${p ?? ""}`,
  runtimeSendMessage: vi.fn(async (message) => {
    mocks.sentMessages.push(message);
    return { ok: true };
  }),
  storageSessionGet: vi.fn(async () => ({})),
  storageSessionSet: vi.fn(async () => {}),
  storageSessionRemove: vi.fn(async () => {}),
  tabsCreate: vi.fn(async () => ({ id: 1 })),
}));

async function importBackground() {
  await import("./index.js");
  expect(mocks.listener).toBeTypeOf("function");
}

const fromWallet = { id: "test-runtime", url: "chrome-extension://wallet/popup.html" };
const fromEngine = { id: "test-runtime", url: "chrome-extension://wallet/offscreen.html" };
const sendBackgroundMessage = backgroundSender(mocks, fromWallet);
const sendEngineEvent = backgroundSender(mocks, fromEngine);

async function seedTxMeta(hash, patch = {}) {
  const { putTxMeta } = await import("../shared/txStore.js");
  await putTxMeta(hash, {
    origin: "Wallet",
    nodeUrl: "https://testnet.nodes.dusk.network",
    kind: "transfer",
    privacy: "shielded",
    pendingNullifiers: ["aa"],
    reservationStatus: "pending",
    reservationUpdatedAt: 1,
    submittedAt: 1,
    status: "submitted",
    ...patch,
  });
}

describe("background Phoenix tx lifecycle flow", () => {
  let engineCall, getEngineStatus, getTxMeta;
  let prevLocalStorage;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.listener = null;
    mocks.sentMessages = [];

    prevLocalStorage = globalThis.localStorage;
    globalThis.localStorage = memoryStorage();
    globalThis.localStorage.setItem(
      "dusk_settings_v1",
      JSON.stringify({ nodeUrl: "https://testnet.nodes.dusk.network" })
    );

    await importBackground();
    ({ engineCall, getEngineStatus } = await import("./engineHost.js"));
    ({ getTxMeta } = await import("../shared/txStore.js"));
  });

  afterEach(() => {
    if (prevLocalStorage) globalThis.localStorage = prevLocalStorage;
    else delete globalThis.localStorage;
  });

  function waitForStatus(hash, status, extra = {}) {
    return vi.waitFor(() => expect(mocks.sentMessages).toContainEqual(
      expect.objectContaining({ type: "DUSK_UI_TX_STATUS", hash, status, ...extra })
    ));
  }

  it.each([
    ["reconciles DUSK_TX_UNKNOWN to mempool without releasing Phoenix reservation", "0xmem", "mempool", "mempool"],
    ["keeps DUSK_TX_UNKNOWN unknown when tx is neither chain nor mempool", "0xunknown", "not_found", "unknown"],
  ])("%s", async (_scenario, hash, state, status) => {
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValueOnce(state === "mempool" ? { state, tx: { id: hash } } : { state });
    await expect(sendEngineEvent({ type: "DUSK_TX_UNKNOWN", hash, reason: "watcher_timeout" })).resolves.toEqual({ ok: true });
    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status, reservationStatus: "pending", pendingNullifiers: ["aa"],
      ...(state === "not_found" && { recoveryReason: "not_found" }),
    });
    expect(mocks.sentMessages).toContainEqual(expect.objectContaining({ type: "DUSK_UI_TX_STATUS", hash, status }));
    expect(mocks.sentMessages).not.toContainEqual(expect.objectContaining({ type: "DUSK_UI_TX_STATUS", hash, status: "failed" }));
    expect(mocks.notifyTxExecuted).not.toHaveBeenCalled();
  });

  // Chen's, R01: handed over as the Wi-Fi came back flaky, the node never got it, its nonce stayed free, and it said
  // "Not confirmed yet" for good, with nothing to tap.
  it("says a public send kept as it was signed Not sent yet once the node never had it, and Not sent once another took its nonce", async () => {
    const hash = "c".repeat(64);
    const kept = { privacy: "public", pendingNullifiers: [], reservationStatus: undefined, kind: "contract_call", status: "unknown", recoveryReason: "handover_unclear", walletId: "acct0", account: "acct0", nonce: "42", signedTx: "ab12" };
    await seedTxMeta(hash, kept);
    mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });

    // Nowhere, and its nonce unused: Not sent yet, still kept to go as it is.
    mocks.handedOverState.mockResolvedValueOnce({ state: "absent" });
    await sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash });
    await expect(getTxMeta(hash)).resolves.toMatchObject({ status: "unsent", recoveryReason: "not_reached", signedTx: "ab12" });
    expect(mocks.handedOverState).toHaveBeenLastCalledWith("https://testnet.nodes.dusk.network", { hash, account: "acct0", nonce: "42", at: 1 });

    // Its nonce taken by another of its account's transactions: Not sent, never to go.
    mocks.handedOverState.mockResolvedValueOnce({ state: "replaced", by: "d".repeat(64) });
    await sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash });
    const after = await getTxMeta(hash);
    expect(after).toMatchObject({ status: "not_sent", recoveryReason: "replaced" });
    expect(after.signedTx).toBeUndefined();
    // Astra's: looked up again, it went back to Not confirmed yet, for good. Proven replaced, it stays Not sent.
    mocks.handedOverState.mockClear();
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash })).resolves.toMatchObject({ result: { status: "not_sent" } });
    await expect(getTxMeta(hash)).resolves.toMatchObject({ status: "not_sent", recoveryReason: "replaced" });
    mocks.classifyTxPresence.mockReset();
  });

  it("keeps a stake handed over without a clear answer with its account, its nonce and the transaction as signed", async () => {
    const hash = "9".repeat(64);
    engineCall.mockImplementation(async (method, params) => {
      if (method === "dusk_sendTransaction") {
        const error = new Error("Failed to fetch");
        error.data = { sent: "unknown", hash, nonce: "42", account: "acct0" };
        throw error;
      }
      if (method === "dusk_handedOverTx") return params.hash === hash ? { hex: "ab12", nonce: "42", account: "acct0", profileIndex: 0 } : null;
      return true;
    });
    const params = { kind: "stake", amount: "1000000000000", ownerProfileIndex: 0, gas: { limit: "80000000", price: "1" } };
    const answer = await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params }, { url: "chrome-extension://wallet/popup.html" });
    expect(answer).toMatchObject({ error: { data: { sent: "unknown", hash } } });
    await expect(getTxMeta(hash)).resolves.toMatchObject({ status: "unknown", recoveryReason: "handover_unclear", kind: "stake", account: "acct0", nonce: "42", signedTx: "ab12" });
    engineCall.mockReset();
  });

  it("sends a send the node never had again as it was signed with Send it now, and drops it with Don't send", async () => {
    const wallet = { sender: { url: "chrome-extension://wallet/popup.html" } };
    const unsent = { privacy: "public", pendingNullifiers: [], reservationStatus: undefined, kind: "stake", status: "unsent", walletId: "acct0", account: "acct0", nonce: "42", signedTx: "ab12", profileIndex: 0 };
    const first = "e".repeat(64);
    await seedTxMeta(first, unsent);
    engineCall.mockImplementation(async (method, params) => (method === "dusk_rebroadcastTx" ? { hash: params.hash, nonce: params.nonce } : true));
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash: first }, wallet.sender)).resolves.toEqual({ ok: true, result: { hash: first } });
    expect(engineCall).toHaveBeenCalledWith("dusk_rebroadcastTx", expect.objectContaining({ hex: "ab12", hash: first, nonce: "42", account: "acct0", profileIndex: 0, nodeUrl: "https://testnet.nodes.dusk.network" }));
    const went = await getTxMeta(first);
    expect(went).toMatchObject({ status: "submitted" });
    expect(went.signedTx).toBeUndefined();
    // Once it went, it isn't sent again, nor dropped.
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash: first }, wallet.sender)).resolves.toMatchObject({ error: { code: ERROR_CODES.INVALID_PARAMS } });
    await expect(sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash: first }, wallet.sender)).resolves.toEqual({ ok: true, result: { dropped: false } });

    // Another took its nonce meanwhile: Send it now says so, and it's Not sent.
    const second = "f".repeat(64);
    await seedTxMeta(second, unsent);
    engineCall.mockImplementation(async (method) => {
      if (method !== "dusk_rebroadcastTx") return true;
      const error = new Error("Another transaction from this account took its place, so nothing was sent.");
      error.data = { sent: false, replaced: true };
      throw error;
    });
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash: second }, wallet.sender)).resolves.toMatchObject({ error: { message: "Another transaction from this account took its place, so nothing was sent." } });
    await expect(getTxMeta(second)).resolves.toMatchObject({ status: "not_sent", recoveryReason: "replaced" });

    // Don't send: its record goes.
    await expect(sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash: second }, wallet.sender)).resolves.toEqual({ ok: true, result: { dropped: true } });
    await expect(getTxMeta(second)).resolves.toBeNull();
    // Only the wallet's own pages ask either.
    await expect(sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash: first }, { url: "https://evil.example/" })).resolves.toMatchObject({ error: { code: ERROR_CODES.UNAUTHORIZED } });
    engineCall.mockReset();
  });

  // Astra's: Send it now handed it over and its answer was lost; it stayed Not sent yet, and Don't send then forgot it,
  // saying nothing left the wallet, though it may still go through.
  it("looks up a Send it now whose answer was lost, offering no Don't send meanwhile, and follows one not sent till its nonce is used", async () => {
    const wallet = { sender: { url: "chrome-extension://wallet/popup.html" } };
    const unsent = { privacy: "public", pendingNullifiers: [], reservationStatus: undefined, kind: "stake", status: "unsent", walletId: "acct0", account: "acct0", nonce: "42", signedTx: "ab12", profileIndex: 0 };
    const lost = "a1".repeat(32);
    await seedTxMeta(lost, unsent);
    engineCall.mockImplementation(async (method, params) => {
      if (method !== "dusk_rebroadcastTx") return true;
      throw Object.assign(new Error("Failed to fetch"), { data: { sent: "unknown", hash: params.hash } });
    });
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash: lost }, wallet.sender)).resolves.toMatchObject({ error: { data: { sent: "unknown" } } });
    // Maybe gone: looked up as it was signed, and nothing to drop till the node says it never had it.
    await expect(getTxMeta(lost)).resolves.toMatchObject({ status: "unknown", signedTx: "ab12" });
    await expect(sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash: lost }, wallet.sender)).resolves.toEqual({ ok: true, result: { dropped: false } });
    await expect(getTxMeta(lost)).resolves.toMatchObject({ status: "unknown", signedTx: "ab12" });
    mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });
    mocks.handedOverState.mockResolvedValueOnce({ state: "absent" });
    await sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: lost });
    await expect(getTxMeta(lost)).resolves.toMatchObject({ status: "unsent" });

    // Don't send: kept, never sent again from here, and followed by its ID and nonce.
    await expect(sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash: lost }, wallet.sender)).resolves.toEqual({ ok: true, result: { dropped: true, followed: true } });
    const chosen = await getTxMeta(lost);
    expect(chosen).toMatchObject({ status: "unsent", dontSendAt: expect.any(Number) });
    expect(chosen.signedTx).toBeUndefined();
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash: lost }, wallet.sender)).resolves.toMatchObject({ error: { code: ERROR_CODES.INVALID_PARAMS } });
    // Its nonce still free: followed still.
    mocks.handedOverState.mockResolvedValueOnce({ state: "absent" });
    await sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: lost });
    await expect(getTxMeta(lost)).resolves.toMatchObject({ status: "unsent", dontSendAt: expect.any(Number) });
    // It arrived after all: Sent, and said so.
    mocks.classifyTxPresence.mockResolvedValue({ state: "executed_success", tx: { id: lost } });
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: lost })).resolves.toMatchObject({ result: { status: "executed", wentAfterAll: true } });
    const arrived = await getTxMeta(lost);
    expect(arrived).toMatchObject({ status: "executed", wentAfterAll: expect.any(Number) });
    expect(arrived.dontSendAt).toBeUndefined();

    // Another one not sent, whose nonce another of its account's transactions took: done, its record goes.
    const other = "a2".repeat(32);
    await seedTxMeta(other, unsent);
    await sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash: other }, wallet.sender);
    mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });
    mocks.handedOverState.mockResolvedValueOnce({ state: "replaced", by: "d".repeat(64) });
    await sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: other });
    await expect(getTxMeta(other)).resolves.toBeNull();
    mocks.classifyTxPresence.mockReset();
    engineCall.mockReset();
  });

  // Astra's, the second time: Don't send answered as the node was asked of it; the answer, in its block, was written
  // as the wallet had it before, so it stayed out of every list as one not sent, and nothing said it went after all.
  it("says one chosen not to be sent as it was looked up went after all, as its block's answer comes", async () => {
    const wallet = { sender: { url: "chrome-extension://wallet/popup.html" } };
    const hash = "a4".repeat(32);
    await seedTxMeta(hash, { privacy: "public", pendingNullifiers: [], reservationStatus: undefined, kind: "stake", status: "unsent", walletId: "acct0", account: "acct0", nonce: "42", signedTx: "ab12", profileIndex: 0 });
    const asked = Promise.withResolvers();
    const answer = Promise.withResolvers();
    mocks.classifyTxPresence.mockImplementation(() => {
      asked.resolve();
      return answer.promise;
    });
    try {
      const looked = sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash });
      await asked.promise;
      await expect(sendBackgroundMessage({ type: "DUSK_UI_DROP_TX", hash }, wallet.sender)).resolves.toEqual({ ok: true, result: { dropped: true, followed: true } });
      answer.resolve({ state: "executed_success", tx: { id: hash } });
      await expect(looked).resolves.toMatchObject({ result: { status: "executed", wentAfterAll: true } });
      const went = await getTxMeta(hash);
      expect(went).toMatchObject({ status: "executed", wentAfterAll: expect.any(Number) });
      expect(went.dontSendAt).toBeUndefined();
    } finally {
      mocks.classifyTxPresence.mockReset();
    }
  });

  // Astra's: Send it now asked whether the wallet was open once, before anything waited; a lock or a reset meanwhile
  // still let the transaction go out after it.
  it("sends a send again with Send it now only once a lock or a reset under way is over, and not once it locked", async () => {
    const { getEngineStatusStrict } = await import("./engineHost.js");
    const { WALLET_LIFECYCLE_LOCK, withStorageLock } = await import("../shared/storageLock.js");
    const wallet = { sender: { url: "chrome-extension://wallet/popup.html" } };
    const hash = "a3".repeat(32);
    await seedTxMeta(hash, { privacy: "public", pendingNullifiers: [], reservationStatus: undefined, kind: "stake", status: "unsent", walletId: "acct0", account: "acct0", nonce: "42", signedTx: "ab12", profileIndex: 0 });
    engineCall.mockImplementation(async (method, params) => (method === "dusk_rebroadcastTx" ? { hash: params.hash, nonce: params.nonce } : true));
    const locked = Promise.withResolvers();
    const locking = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
      await locked.promise;
      getEngineStatusStrict.mockResolvedValue({ isUnlocked: false, accounts: [], addresses: [], selectedAccountIndex: 0 });
    });
    try {
      const answer = sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash }, wallet.sender);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(engineCall.mock.calls.filter(([method]) => method === "dusk_rebroadcastTx")).toEqual([]);
      locked.resolve();
      await locking;
      await expect(answer).resolves.toMatchObject({ error: { code: ERROR_CODES.UNAUTHORIZED } });
      expect(engineCall.mock.calls.filter(([method]) => method === "dusk_rebroadcastTx")).toEqual([]);
    } finally {
      locked.resolve();
      getEngineStatusStrict.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
      engineCall.mockReset();
    }
  });

  it("refuses Send it now and Send if the wallet locked and reopened (new unlockGeneration or hostGeneration) while queued", async () => {
    const { getEngineStatus, getEngineStatusStrict } = await import("./engineHost.js");
    const { WALLET_LIFECYCLE_LOCK, withStorageLock } = await import("../shared/storageLock.js");
    const wallet = { sender: { url: "chrome-extension://wallet/popup.html" } };
    const hash = "a4".repeat(32);
    await seedTxMeta(hash, { privacy: "public", pendingNullifiers: [], reservationStatus: undefined, kind: "stake", status: "unsent", walletId: "acct0", account: "acct0", nonce: "43", signedTx: "ab12", profileIndex: 0 });
    engineCall.mockImplementation(async (method, params) => {
      if (method === "dusk_rebroadcastTx") return { hash: params.hash, nonce: params.nonce };
      if (method === "dusk_sendTransaction") return { hash: "bb".repeat(32), nonce: "44" };
      return true;
    });
    const sendMsg = { type: "DUSK_UI_SEND_TX", walletId: "acct0", params: { kind: "stake", amount: "1000000000000", gas: { limit: "50000000", price: "1" } } };
    for (const [entryState, afterState] of [
      [{ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 1, hostGeneration: 1 },
       { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 3, hostGeneration: 1 }],
      [{ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 1, hostGeneration: 1 },
       { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 1, hostGeneration: 2 }],
    ]) {
      for (const msg of [{ type: "DUSK_UI_RESEND_TX", hash }, sendMsg]) {
        getEngineStatus.mockResolvedValue(entryState);
        getEngineStatusStrict.mockResolvedValue(entryState);
        const gate = Promise.withResolvers();
        const holding = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
          await gate.promise;
          getEngineStatus.mockResolvedValue(afterState);
          getEngineStatusStrict.mockResolvedValue(afterState);
        });
        try {
          const answer = sendBackgroundMessage(msg, wallet.sender);
          await new Promise((resolve) => setTimeout(resolve, 20));
          gate.resolve();
          await holding;
          await expect(answer).resolves.toMatchObject({ error: { code: ERROR_CODES.UNAUTHORIZED } });
          expect(engineCall.mock.calls.filter(([method]) => method === "dusk_rebroadcastTx" || method === "dusk_sendTransaction")).toEqual([]);
        } finally {
          gate.resolve();
        }
      }
    }
    // Commands that enter while locked cannot ride a concurrent unlock behind WALLET_LIFECYCLE_LOCK.
    for (const msg of [{ type: "DUSK_UI_RESEND_TX", hash }, sendMsg]) {
      const lockedState = { isUnlocked: false, accounts: [], addresses: [], selectedAccountIndex: 0 };
      const unlockedState = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 4, hostGeneration: 1 };
      getEngineStatus.mockResolvedValue(lockedState);
      getEngineStatusStrict.mockResolvedValue(lockedState);
      const gate = Promise.withResolvers();
      const holding = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
        await gate.promise;
        getEngineStatus.mockResolvedValue(unlockedState);
        getEngineStatusStrict.mockResolvedValue(unlockedState);
      });
      try {
        const answer = sendBackgroundMessage(msg, wallet.sender);
        await new Promise((resolve) => setTimeout(resolve, 20));
        gate.resolve();
        await holding;
        await expect(answer).resolves.toMatchObject({ error: { code: ERROR_CODES.UNAUTHORIZED, data: { sent: false } } });
        expect(engineCall.mock.calls.filter(([method]) => method === "dusk_rebroadcastTx" || method === "dusk_sendTransaction")).toEqual([]);
      } finally {
        gate.resolve();
      }
    }

    // Happy path forwards unlockGeneration to dusk_rebroadcastTx.
    const live = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 9, hostGeneration: 1 };
    getEngineStatus.mockResolvedValue(live);
    getEngineStatusStrict.mockResolvedValue(live);
    await expect(sendBackgroundMessage({ type: "DUSK_UI_RESEND_TX", hash }, wallet.sender)).resolves.toEqual({ ok: true, result: { hash } });
    expect(engineCall).toHaveBeenCalledWith("dusk_rebroadcastTx", expect.objectContaining({ hash, unlockGeneration: 9 }));

    // Transport failures on strict status reads (entry AND inside lifecycle) propagate untouched AND mark sent: false.
    const { sentOf } = await import("../shared/sendOutcome.js");
    for (const msg of [{ type: "DUSK_UI_RESEND_TX", hash }, sendMsg]) {
      getEngineStatusStrict.mockRejectedValueOnce(new Error("Engine page did not start in time"));
      const entryFail = await sendBackgroundMessage(msg, wallet.sender);
      expect(entryFail).toMatchObject({
        error: { code: ERROR_CODES.INTERNAL, message: "Engine page did not start in time", data: { sent: false } },
      });
      expect(sentOf(entryFail.error)).toBe(false);

      getEngineStatusStrict
        .mockResolvedValueOnce(live)
        .mockRejectedValueOnce(new Error("No response from offscreen engine"));
      const innerFail = await sendBackgroundMessage(msg, wallet.sender);
      expect(innerFail).toMatchObject({
        error: { code: ERROR_CODES.INTERNAL, message: "No response from offscreen engine", data: { sent: false } },
      });
      expect(sentOf(innerFail.error)).toBe(false);
    }

    getEngineStatus.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
    getEngineStatusStrict.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
    engineCall.mockReset();
  });

  it("marks executed shielded tx reservations spent", async () => {
    const hash = "0xexecuted";
    await seedTxMeta(hash);

    await sendEngineEvent({ type: "DUSK_TX_EXECUTED", hash, ok: true, blockHeight: "4700000" });
    await waitForStatus(hash, "executed", { blockHeight: "4700000" });

    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "executed",
      reservationStatus: "spent",
      pendingNullifiers: ["aa"],
      // Its block, for Completed to read a stake's stDUSK there as it goes through.
      blockHeight: "4700000",
    });

  });

  it("tells the UI the block the node has it in now, where it went in again in another", async () => {
    const hash = "0xreincluded";
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValueOnce({ state: "executed_success", tx: { id: hash, blockHeight: 4_700_005, gasSpent: "1", tx: { gasPrice: "1" } } });

    await sendEngineEvent({ type: "DUSK_TX_EXECUTED", hash, ok: true, blockHeight: "4700000" });

    await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual(expect.objectContaining({ type: "DUSK_UI_TX_STATUS", hash, status: "executed" })));
    const told = mocks.sentMessages.find((m) => m.type === "DUSK_UI_TX_STATUS" && m.hash === hash);
    await expect(getTxMeta(hash)).resolves.toMatchObject({ blockHeight: "4700005" });
    expect(told.blockHeight).toBe("4700005");
  });

  it("marks failed finalized shielded tx reservations spent", async () => {
    const hash = "0xfailed";
    await seedTxMeta(hash);

    await sendEngineEvent({
      type: "DUSK_TX_EXECUTED",
      hash,
      ok: false,
      error: "OutOfGas",
    });
    await waitForStatus(hash, "failed");

    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "failed",
      error: "OutOfGas",
      reservationStatus: "spent",
      pendingNullifiers: ["aa"],
    });
    await vi.waitFor(() => expect(mocks.notifyTxExecuted).toHaveBeenCalledWith(expect.objectContaining({
      hash,
      ok: false,
      error: "OutOfGas",
    })));
  });

  it("still notifies when transaction storage is unavailable", async () => {
    const getItem = globalThis.localStorage.getItem;
    globalThis.localStorage.getItem = () => { throw new Error("storage unavailable"); };

    await sendEngineEvent({ type: "DUSK_TX_EXECUTED", hash: "0xstorage", ok: true });
    await vi.waitFor(() => expect(mocks.notifyTxExecuted).toHaveBeenCalledWith({
      hash: "0xstorage",
      origin: "Wallet",
      ok: true,
      error: "",
      nodeUrl: "",
    }));
    globalThis.localStorage.getItem = getItem;
  });

  it("enriches execution from the transaction's original network", async () => {
    const hash = "0xenriched";
    await seedTxMeta(hash, { gasPrice: "1" });
    globalThis.localStorage.setItem(
      "dusk_settings_v1",
      JSON.stringify({ nodeUrl: "https://nodes.dusk.network" })
    );
    mocks.classifyTxPresence.mockResolvedValueOnce({
      state: "executed_failed",
      error: "OutOfGas",
      tx: {
        gasSpent: "9007199254740993",
        blockHash: "block-1",
        blockHeight: "18446744073709551615",
        blockTimestamp: "1753000000",
        tx: { gasPrice: "2" },
      },
    });

    await sendEngineEvent({ type: "DUSK_TX_EXECUTED", hash, ok: true });

    await vi.waitFor(async () => await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "failed",
      error: "OutOfGas",
      gasSpent: "9007199254740993",
      feePaid: "18014398509481986",
      blockHeight: "18446744073709551615",
      finalizedAt: 1_753_000_000_000,
    }));
    expect(mocks.classifyTxPresence).toHaveBeenCalledWith(
      "https://testnet.nodes.dusk.network",
      hash
    );
  });

  it("does not replace an observed failure with successful enrichment", async () => {
    const hash = "0xobserved-failure";
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValueOnce({
      state: "executed_success",
      tx: { gasSpent: "1", tx: { gasPrice: "2" } },
    });

    await sendEngineEvent({ type: "DUSK_TX_EXECUTED", hash, ok: false, error: "OutOfGas" });

    await vi.waitFor(async () => await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "failed",
      error: "OutOfGas",
      feePaid: "2",
    }));
  });

  it("keeps a first removed/not-found observation provisional", async () => {
    const hash = "0xremoved";
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValueOnce({ state: "not_found" });

    await sendEngineEvent({ type: "DUSK_TX_REMOVED", hash, reason: "removed" });

    const meta = await getTxMeta(hash);
    expect(meta).toMatchObject({
      status: "unknown",
      reservationStatus: "pending",
      pendingNullifiers: ["aa"],
      recoveryReason: "removed_unconfirmed",
    });
    expect(meta.removedAt).toBeUndefined();
    expect(mocks.notifyTxExecuted).not.toHaveBeenCalled();
  });

  it("lets a later executed event supersede provisional removal", async () => {
    const hash = "0xremoved-then-executed";
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValueOnce({ state: "not_found" });

    await sendEngineEvent({ type: "DUSK_TX_REMOVED", hash, reason: "removed" });
    await sendEngineEvent({ type: "DUSK_TX_EXECUTED", hash, ok: true });
    await waitForStatus(hash, "executed");

    const meta = await getTxMeta(hash);
    expect(meta).toMatchObject({
      status: "executed",
      reservationStatus: "spent",
      pendingNullifiers: ["aa"],
    });
    expect(meta.recoveryReason).toBeUndefined();
    expect(meta.removedAt).toBeUndefined();
  });

  it("timestamps removal only after a second not-found observation", async () => {
    const hash = "0xconfirmed-removed";
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });

    await sendEngineEvent({ type: "DUSK_TX_REMOVED", hash, reason: "removed" });
    await sendEngineEvent({ type: "DUSK_TX_UNKNOWN", hash, reason: "watcher_timeout" });
    await sendEngineEvent({ type: "DUSK_TX_UNKNOWN", hash, reason: "watcher_timeout" });
    await sendBackgroundMessage({ type: "DUSK_TX_RECHECK", hash });

    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "removed",
      reservationStatus: "recoverable",
      recoveryReason: "removed",
      removedAt: expect.any(Number),
      reservationUpdatedAt: expect.any(Number),
    });
  });

  it("does not let not-found removal evidence erase execution evidence", async () => {
    const hash = "0xremoved-after-failed";
    await seedTxMeta(hash, {
      status: "failed",
      error: "OutOfGas",
      reservationStatus: "spent",
    });
    mocks.classifyTxPresence.mockResolvedValueOnce({ state: "not_found" });

    await sendEngineEvent({ type: "DUSK_TX_REMOVED", hash, reason: "removed" });

    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "failed",
      error: "OutOfGas",
      reservationStatus: "spent",
    });
  });

  it("records a provisional removal when reconciliation is unavailable", async () => {
    const hash = "0xremoved-unavailable";
    await seedTxMeta(hash);
    mocks.classifyTxPresence.mockResolvedValueOnce({
      state: "unavailable",
      error: "node offline",
    });

    await sendEngineEvent({ type: "DUSK_TX_REMOVED", hash, reason: "removed" });

    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "unknown",
      recoveryReason: "removed_unconfirmed",
      reservationStatus: "pending",
    });
  });

  it("does not let an unverified removed event erase execution evidence", async () => {
    const hash = "0xremoved-unavailable-terminal";
    await seedTxMeta(hash, {
      status: "failed",
      error: "OutOfGas",
      reservationStatus: "spent",
    });
    mocks.classifyTxPresence.mockResolvedValueOnce({
      state: "unavailable",
      error: "node offline",
    });

    await sendEngineEvent({ type: "DUSK_TX_REMOVED", hash, reason: "removed" });

    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "failed",
      error: "OutOfGas",
      reservationStatus: "spent",
    });
  });

  it.each([
    {
      name: "rechecks old shielded reservations without clearing pending nullifiers",
      presence: { state: "mempool" },
      result: { status: "mempool" },
      stored: { status: "mempool", reservationStatus: "pending" },
    },
    {
      name: "rechecks old shielded reservations to finalized success and marks reservation spent",
      presence: { state: "executed_success" },
      result: { status: "executed", ok: true },
      stored: { status: "executed", reservationStatus: "spent" },
    },
    {
      name: "rechecks old shielded reservations to finalized failure and marks reservations spent",
      presence: { state: "executed_failed", error: "OutOfGas" },
      result: { status: "failed", ok: false, error: "OutOfGas" },
      stored: { status: "failed", error: "OutOfGas", reservationStatus: "spent" },
    },
  ])("$name", async ({ presence, result, stored }) => {
    const hash = `0xrecheck-${presence.state}`;
    await seedTxMeta(hash, { status: "unknown", recoveryReason: "watcher_timeout" });
    mocks.classifyTxPresence.mockResolvedValueOnce({ ...presence, tx: { id: hash } });

    await expect(sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash })).resolves.toMatchObject({ ok: true, result });

    // The reserved notes stay with it, whatever the recheck found.
    await expect(getTxMeta(hash)).resolves.toMatchObject({ ...stored, pendingNullifiers: ["aa"] });

    // One status, the one found; a recheck notifies nothing.
    const statuses = mocks.sentMessages.filter((m) => m.type === "DUSK_UI_TX_STATUS" && m.hash === hash);
    expect(statuses).toEqual([expect.objectContaining(result)]);
    expect(mocks.notifyTxExecuted).not.toHaveBeenCalled();
  });

  it("serializes under-floor Phoenix gas from dApp RPC as INVALID_PARAMS", async () => {
    globalThis.localStorage.setItem(
      "dusk_permissions_v1",
      JSON.stringify({
        "https://dapp.example": {
          profileId: "account:0:acct0",
          accountIndex: 0,
          grants: { publicAccount: true, shieldedReceiveAddress: false },
          connectedAt: 1,
          updatedAt: 1,
        },
      })
    );

    const response = await sendBackgroundMessage({
      type: "DUSK_RPC_REQUEST",
      id: "req-1",
      origin: "https://dapp.example",
      request: {
        method: "dusk_sendTransaction",
        params: {
          kind: "transfer",
          privacy: "shielded",
          to: SHIELDED_ADDRESS,
          amount: "1",
          gas: { limit: "10000000", price: "1" },
        },
      },
    });

    expect(response).toMatchObject({
      error: {
        code: ERROR_CODES.INVALID_PARAMS,
        message: expect.stringContaining("at least 35000000"),
      },
    });
    expect(mocks.requestUserApproval).not.toHaveBeenCalled();
  });

  it("changes a site's connection only for the wallet its page showed", async () => {
    const { getEngineStatusStrict } = await import("../background/engineHost.js");
    const { approveOrigin, getPermissions } = await import("../shared/permissions.js");
    const { setSettings } = await import("../shared/settings.js");
    const origin = "https://dapp.example";
    await approveOrigin(origin, { profileId: "account:0:acct0", accountIndex: 0, grants: { publicAccount: true } }, "acct0");
    const before = await getPermissions("acct0");
    for (const message of [
      { type: "DUSK_UI_DISCONNECT_ORIGIN", origin },
      { type: "DUSK_UI_CLEAR_PERMISSIONS" },
      { type: "DUSK_UI_CONNECT_ORIGIN", origin },
      { type: "DUSK_UI_SET_ORIGIN_ACCOUNT", origin, accountIndex: 0 },
    ]) {
      await expect(sendBackgroundMessage({ ...message, walletId: "acct9" })).resolves.toMatchObject({
        error: { message: "The wallet changed meanwhile." },
      });
    }
    await expect(getPermissions("acct0")).resolves.toEqual(before);

    await setSettings({ accountCount: 2 });
    getEngineStatusStrict.mockResolvedValue({
      isUnlocked: true,
      accounts: ["acct0", "acct1"],
      addresses: ["addr0", "addr1"],
      selectedAccountIndex: 0,
    });
    try {
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SET_ORIGIN_ACCOUNT", origin, accountIndex: 1, walletId: "acct0" })).resolves.toMatchObject({ ok: true });
      await expect(getPermissions("acct0")).resolves.toMatchObject({
        [origin]: { accountIndex: 1, profileId: "account:1:acct1" },
      });
    } finally {
      await setSettings({ accountCount: 1 });
      getEngineStatusStrict.mockReset();
      getEngineStatusStrict.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
    }

    await expect(sendBackgroundMessage({ type: "DUSK_UI_DISCONNECT_ORIGIN", origin, walletId: "acct0" })).resolves.toMatchObject({ ok: true });
    await expect(getPermissions("acct0")).resolves.toEqual({});
  });

  it("lists every wallet's connected sites by wallet, and disconnects a site from its own", async () => {
    const { approveOrigin, getPermissions } = await import("../shared/permissions.js");
    const { noteActiveWallet } = await import("../shared/wallets.js");
    const two = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, walletKey: "k1", wallets: [{ key: "k1", n: 1 }, { key: "k2", n: 2 }] };
    getEngineStatus.mockResolvedValue(two);
    await noteActiveWallet("k2", { walletId: "acct9", accounts: ["acct9"] });
    await noteActiveWallet("k1", { walletId: "acct0", accounts: ["acct0"] });
    const grant = (profileId) => ({ profileId, accountIndex: 0, grants: { publicAccount: true } });
    await approveOrigin("https://shop.example", grant("account:0:acct0"), "acct0");
    await approveOrigin("https://app.example", grant("account:0:acct9"), "acct9");
    try {
      const overview = await sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" });
      // Settings' Lock text counts the vault's wallets.
      expect([overview.wallets.length, overview.walletsHere]).toEqual([2, 3]);
      expect(overview.permissions.map(({ origin, walletId }) => [origin, walletId])).toEqual([
        ["https://shop.example", "acct0"],
        ["https://app.example", "acct9"],
      ]);

      await expect(sendBackgroundMessage({ type: "DUSK_UI_DISCONNECT_ORIGIN", origin: "https://app.example", siteWallet: "acct9", walletId: "acct0" })).resolves.toMatchObject({ ok: true });
      await expect(getPermissions("acct9")).resolves.toEqual({});
      expect(Object.keys(await getPermissions("acct0"))).toEqual(["https://shop.example"]);

      await approveOrigin("https://app.example", grant("account:0:acct9"), "acct9");
      await expect(sendBackgroundMessage({ type: "DUSK_UI_CLEAR_PERMISSIONS", siteWallets: ["acct0", "acct9"], walletId: "acct0" })).resolves.toMatchObject({ ok: true });
      expect([await getPermissions("acct0"), await getPermissions("acct9")]).toEqual([{}, {}]);
    } finally {
      getEngineStatus.mockReset();
      getEngineStatus.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
    }
  });

  it("names the wallet a site's request is bound to beside its profiles, with more than one wallet", async () => {
    const { getPending } = await import("../background/pending.js");
    const { setWalletName } = await import("../shared/wallets.js");
    const two = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, walletKey: "k2", wallets: [{ key: "k1", n: 1 }, { key: "k2", n: 2 }] };
    getEngineStatus.mockResolvedValue(two);
    getPending.mockReturnValue({ kind: "connect", origin: "https://dapp.example", params: {}, shown: { walletId: "acct0" } });
    const asked = async () => (await sendBackgroundMessage({ type: "DUSK_GET_PENDING", rid: "rid-1" }))?.walletName;
    try {
      await expect(asked()).resolves.toBe("Wallet 2");
      await setWalletName("k2", "Savings");
      await expect(asked()).resolves.toBe("Savings");
      // One wallet: no name, as before.
      getEngineStatus.mockResolvedValue({ ...two, wallets: [{ key: "k2", n: 2 }] });
      await expect(asked()).resolves.toBe("");
    } finally {
      getPending.mockReset();
      getPending.mockReturnValue(null);
      getEngineStatus.mockReset();
      getEngineStatus.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
    }
  });

  describe("a site connected to two wallets, with a request waiting on the open one", () => {
    const origin = "https://shop.example";
    // Waiting on wallet A (acct0, open); wallet B is acct9.
    async function waiting() {
      const { pendingApprovals } = await import("../background/pending.js");
      const onA = { kind: "send_tx", origin, params: {}, shown: { walletId: "acct0" }, createdAt: Date.now(), resolve: vi.fn(), reject: vi.fn() };
      // Asked while locked: its window will show the wallet open.
      const unshown = { kind: "connect", origin: "https://other.example", params: {}, shown: { walletId: "" }, createdAt: Date.now(), resolve: vi.fn(), reject: vi.fn() };
      pendingApprovals.set("rid-a", onA);
      pendingApprovals.set("rid-unshown", unshown);
      return { pendingApprovals, onA, unshown };
    }

    it("keeps it when the site's row for the other wallet is disconnected, and ends it with its own", async () => {
      const { pendingApprovals, onA } = await waiting();
      try {
        await expect(sendBackgroundMessage({ type: "DUSK_UI_DISCONNECT_ORIGIN", origin, siteWallet: "acct9", walletId: "acct0" })).resolves.toMatchObject({ ok: true });
        expect(onA.reject).not.toHaveBeenCalled();
        expect(pendingApprovals.has("rid-a")).toBe(true);

        await expect(sendBackgroundMessage({ type: "DUSK_UI_DISCONNECT_ORIGIN", origin, walletId: "acct0" })).resolves.toMatchObject({ ok: true });
        expect(onA.reject).toHaveBeenCalledWith(expect.objectContaining({ message: "Site disconnected" }));
        expect(pendingApprovals.has("rid-a")).toBe(false);
      } finally {
        pendingApprovals.clear();
      }
    });

    it("keeps the open wallet's requests when only the other wallet's sites are disconnected, and ends them with its own", async () => {
      const { pendingApprovals, onA, unshown } = await waiting();
      try {
        await expect(sendBackgroundMessage({ type: "DUSK_UI_CLEAR_PERMISSIONS", siteWallets: ["acct9"], walletId: "acct0" })).resolves.toMatchObject({ ok: true });
        expect([onA.reject, unshown.reject].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
        expect(pendingApprovals.size).toBe(2);

        await expect(sendBackgroundMessage({ type: "DUSK_UI_CLEAR_PERMISSIONS", siteWallets: ["acct0", "acct9"], walletId: "acct0" })).resolves.toMatchObject({ ok: true });
        for (const fn of [onA.reject, unshown.reject]) expect(fn).toHaveBeenCalledWith(expect.objectContaining({ message: "Sites disconnected" }));
        expect(pendingApprovals.size).toBe(0);
      } finally {
        pendingApprovals.clear();
      }
    });
  });

  describe("a site's request on a node that contradicts the chain it's fixed to", () => {
    const ask = async (kind, says) => {
      const { getPending } = await import("../background/pending.js");
      getPending.mockReturnValueOnce({ kind, origin: "https://dapp.example", params: {}, shown: { walletId: "acct0" } });
      vi.stubGlobal("fetch", vi.fn(async () => (says === null ? new Response("", { status: 503 }) : new Response(JSON.stringify({ chain_id: says })))));
      try {
        return await sendBackgroundMessage({ type: "DUSK_GET_PENDING", rid: "rid-1" });
      } finally {
        vi.unstubAllGlobals();
      }
    };

    beforeEach(() => {
      globalThis.localStorage.setItem("dusk_settings_v1", JSON.stringify({ nodeUrl: "https://hostile-node.example", chainId: 2 }));
    });

    it("says why it can't be signed as the window opens, of everything that's signed", async () => {
      for (const kind of ["send_tx", "sign_message", "sign_auth", "sign_typed_data"]) {
        const { chainRefusal, networkName, chainId } = await ask(kind, 1);
        expect(chainRefusal, kind).toBe(
          "hostile-node.example now says it's on Mainnet (chain 1), not Testnet (chain 2). The wallet won't sign on it, because a signature here could count on the other network."
        );
        expect([networkName, chainId]).toEqual(["Custom", 2]);
      }
    });

    it("says nothing while it agrees or doesn't answer, or for what isn't signed", async () => {
      expect((await ask("send_tx", 2)).chainRefusal).toBe("");
      expect((await ask("send_tx", null)).chainRefusal).toBe("");
      expect((await ask("connect", 1)).chainRefusal).toBe("");
    });
  });

  describe("what pays for a site's request to send", () => {
    const ask = async (params, { accountIndex = 0, reply } = {}) => {
      const { getPending } = await import("../background/pending.js");
      const { approveOrigin } = await import("../shared/permissions.js");
      await approveOrigin("https://dapp.example", { profileId: `account:${accountIndex}:acct${accountIndex}`, accountIndex, grants: {} }, "acct0");
      getPending.mockReturnValueOnce({ kind: "send_tx", origin: "https://dapp.example", params, shown: { walletId: "acct0" } });
      getEngineStatus.mockResolvedValueOnce({ isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 });
      engineCall.mockImplementation(reply);
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
      try {
        return await sendBackgroundMessage({ type: "DUSK_GET_PENDING", rid: "rid-1" });
      } finally {
        vi.unstubAllGlobals();
        engineCall.mockImplementation(async () => true);
      }
    };

    it("is the connected profile's public balance, or for a shielded payment what can be spent", async () => {
      const reply = vi.fn(async (method) => (method === "dusk_getPublicBalance" ? { nonce: "1", value: "777" } : { value: "9", spendable: "8" }));
      expect((await ask({ kind: "transfer", privacy: "public" }, { accountIndex: 1, reply })).payBalance).toBe("777");
      expect(reply).toHaveBeenCalledWith("dusk_getPublicBalance", { profileIndex: 1 });
      expect((await ask({ kind: "transfer", privacy: "shielded" }, { reply })).payBalance).toBe("8");
    });

    it("is unknown when it can't be read, or for another profile's shielded balance, and the window checks nothing", async () => {
      const failing = vi.fn(async () => {
        throw new Error("node down");
      });
      expect((await ask({ kind: "transfer", privacy: "public" }, { reply: failing })).payBalance).toBeNull();
      const reply = vi.fn(async () => ({ value: "9", spendable: "8" }));
      expect((await ask({ kind: "transfer", privacy: "shielded" }, { accountIndex: 1, reply })).payBalance).toBeNull();
      expect(reply).not.toHaveBeenCalledWith("dusk_getShieldedBalance", undefined);
    });
  });

  describe("the contacts a site's request to send names its recipient by", () => {
    const BOOK = { c1: { id: "c1", name: "Bob", address: "bob-account", updatedAt: 1 } };
    const contactsFor = async ({ kind = "send_tx", unlocked = true, opens = true } = {}) => {
      const { getPending } = await import("../background/pending.js");
      getPending.mockReturnValueOnce({ kind, origin: "https://dapp.example", params: { kind: "transfer", privacy: "public" }, shown: { walletId: unlocked ? "acct0" : "" } });
      getEngineStatus.mockResolvedValueOnce(unlocked ? { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 } : { isUnlocked: false, accounts: [] });
      engineCall.mockImplementation(async (method) => {
        if (method !== "engine_contactsOpen") return true;
        if (!opens) throw new Error("Wallet locked");
        return { namespace: "acct0", text: JSON.stringify(BOOK) };
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
      try {
        return (await sendBackgroundMessage({ type: "DUSK_GET_PENDING", rid: "rid-1" }))?.contacts;
      } finally {
        vi.unstubAllGlobals();
        engineCall.mockImplementation(async () => true);
      }
    };

    // Its window says of a recipient that isn't among them that it's no contact: only of contacts it read.
    it("are the saved ones while the wallet is unlocked, and none at all where they weren't read", async () => {
      expect(await contactsFor()).toEqual([{ name: "Bob", address: "bob-account" }]);
      expect(await contactsFor({ opens: false })).toBeNull();
      expect(await contactsFor({ unlocked: false })).toBeNull();
      expect(await contactsFor({ kind: "connect" })).toBeNull();
    });
  });

  describe("a send still marked on its way that no watcher follows", () => {
    const HASH = "ab".repeat(32);
    // It's looked up after the overview answers: wait for the outcome, however busy the machine.
    const soon = (check) => vi.waitFor(check, { timeout: 4_000 });
    const sozuStake = (over = {}) =>
      seedTxMeta(HASH, { walletId: "acct0", kind: "contract_call", privacy: "public", pendingNullifiers: [], reservationStatus: undefined, asset: { kind: "sozu", action: "sozu_stake" }, submittedAt: Date.now() - 17 * 60_000, ...over });
    const overview = () => sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" });
    const told = () => mocks.sentMessages.filter((m) => m.type === "DUSK_UI_TX_STATUS");
    const kept = async () => (await (await import("../shared/txStore.js")).getTxMeta(HASH))?.status;

    it("comes to its outcome as the wallet draws, and the pages are told, so its note goes", async () => {
      await sozuStake();
      mocks.classifyTxPresence.mockResolvedValue({ state: "executed_success", tx: {} });
      expect((await overview()).txs.map((t) => t.status)).toEqual(["submitted"]);
      await soon(async () => expect(await kept()).toBe("executed"));
      await soon(() => expect(told()).toEqual([expect.objectContaining({ hash: HASH, status: "executed", ok: true })]));
      expect((await overview()).txs.map((t) => t.status)).toEqual(["executed"]);
    });

    it("says it failed, or that it isn't known any more, when that's what the node says", async () => {
      await sozuStake();
      mocks.classifyTxPresence.mockResolvedValue({ state: "executed_failed", tx: {}, error: "Out of gas" });
      await overview();
      await soon(async () => expect(await kept()).toBe("failed"));
    });

    it("stays on its way while the node still has it, asked at most once a minute", async () => {
      await sozuStake();
      mocks.classifyTxPresence.mockResolvedValue({ state: "mempool", tx: {} });
      await overview();
      await soon(() => expect(mocks.classifyTxPresence).toHaveBeenCalledTimes(1));
      await soon(async () => expect(await kept()).toBe("mempool"));
      await overview();
      await overview();
      expect(mocks.classifyTxPresence).toHaveBeenCalledTimes(1);
    });

    it("is left to its watcher in its first minute", async () => {
      await sozuStake({ submittedAt: Date.now() - 30_000 });
      mocks.classifyTxPresence.mockResolvedValue({ state: "executed_success", tx: {} });
      await overview();
      await overview();
      expect(mocks.classifyTxPresence).not.toHaveBeenCalled();
      expect(await kept()).toBe("submitted");
    });

    it("takes only an outcome while a watcher may still follow it: done goes, not yet listed stays", async () => {
      await sozuStake({ submittedAt: Date.now() - 70_000 });
      mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });
      await overview();
      await soon(() => expect(mocks.classifyTxPresence).toHaveBeenCalledTimes(1));
      await overview();
      expect(await kept()).toBe("submitted");
      expect(told()).toEqual([]);
    });

    it("comes to its outcome about a minute on, when the watcher went with a browser restart", async () => {
      await sozuStake({ submittedAt: Date.now() - 70_000 });
      mocks.classifyTxPresence.mockResolvedValue({ state: "executed_success", tx: {} });
      await overview();
      await soon(async () => expect(await kept()).toBe("executed"));
      expect(mocks.classifyTxPresence).toHaveBeenCalledTimes(1);
    });

    it("asks nothing of a send that's done", async () => {
      await sozuStake({ status: "executed" });
      await overview();
      expect(mocks.classifyTxPresence).not.toHaveBeenCalled();
    });
  });

  it("shows a site's request only on its own wallet: on another, there's nothing to show", async () => {
    const { getPending } = await import("../background/pending.js");
    getPending.mockReturnValueOnce({ kind: "connect", origin: "https://dapp.example", params: {}, shown: { walletId: "acct9" } });
    mocks.bindPendingWallet.mockReturnValueOnce(false);
    await expect(sendBackgroundMessage({ type: "DUSK_GET_PENDING", rid: "rid-1" })).resolves.toBeNull();
    expect(mocks.bindPendingWallet).toHaveBeenCalledWith("rid-1", "acct0");
  });

  describe("a site's record", () => {
    const SITE = "https://dapp.example";
    const fromPage = { url: "chrome-extension://wallet/popup.html" };
    const fromSite = { url: `${SITE}/`, tab: { id: 7 } };
    const grant = { accountIndex: 0, profileId: "account:0:acct0" };
    const rpc = (method) => sendBackgroundMessage({ type: "DUSK_RPC_REQUEST", id: 1, request: { method } }, fromSite);
    const stored = async () => {
      const { STORAGE_KEYS, storage } = await import("../shared/storage.js");
      return (await storage.get(STORAGE_KEYS.SITE_RECORDS))[STORAGE_KEYS.SITE_RECORDS];
    };

    it("notes when a connected site used its connection, not what any page can ask", async () => {
      const { approveOrigin } = await import("../shared/permissions.js");
      await rpc("dusk_profiles");
      await rpc("dusk_chainId");
      expect((await stored())?.acct0?.[SITE]).toBeUndefined();

      await approveOrigin(SITE, grant, "acct0");
      await rpc("dusk_chainId");
      expect((await stored())?.acct0?.[SITE]).toBeUndefined();
      const before = Date.now();
      await rpc("dusk_profiles");
      await vi.waitFor(async () => expect((await stored())?.acct0?.[SITE]?.lastUsedAt).toBeGreaterThanOrEqual(before));
    });

    it("gives Settings the records, and what new sites are set to", async () => {
      const { noteSiteRequest } = await import("../shared/siteRecords.js");
      await noteSiteRequest("acct0", SITE, { kind: "connect", answer: "approved", at: 5 });
      await sendBackgroundMessage({ type: "DUSK_UI_SET_NEW_SITE_LASTS", lastsMs: 86_400_000 }, fromPage);
      const overview = await sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" }, fromPage);
      expect(overview.siteRecords.acct0[SITE].asked).toEqual([{ at: 5, what: "connect", answer: "approved" }]);
      expect(overview.newSiteLastsMs).toBe(86_400_000);
      // Only what's offered.
      await sendBackgroundMessage({ type: "DUSK_UI_SET_NEW_SITE_LASTS", lastsMs: 5 }, fromPage);
      await expect(sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" }, fromPage)).resolves.toMatchObject({ newSiteLastsMs: 0 });
    });

    it("lets only the wallet's own pages set how long a site stays connected, or forget it", async () => {
      const { approveOrigin, getPermissionForOrigin } = await import("../shared/permissions.js");
      const { noteSiteRequest } = await import("../shared/siteRecords.js");
      await approveOrigin(SITE, grant, "acct0");
      await noteSiteRequest("acct0", SITE, { kind: "connect", answer: "approved", at: 5 });
      const set = { type: "DUSK_UI_SET_SITE_LASTS", origin: SITE, lastsMs: 86_400_000 };
      const forget = { type: "DUSK_UI_FORGET_SITE_RECORD", origin: SITE, siteWallet: "acct0" };
      for (const message of [set, forget, { type: "DUSK_UI_SET_NEW_SITE_LASTS", lastsMs: 86_400_000 }]) {
        await expect(sendBackgroundMessage(message, fromSite)).resolves.toMatchObject({ error: { message: "Only the wallet can do that" } });
      }
      expect((await getPermissionForOrigin(SITE, "acct0")).expiresAt).toBeUndefined();
      expect((await stored()).acct0[SITE]).toBeTruthy();

      const before = Date.now();
      await expect(sendBackgroundMessage(set, fromPage)).resolves.toEqual({ ok: true });
      expect((await getPermissionForOrigin(SITE, "acct0")).expiresAt).toBeGreaterThanOrEqual(before + 86_400_000);
      expect((await stored()).acct0[SITE].lastsMs).toBe(86_400_000);
      await expect(sendBackgroundMessage(forget, fromPage)).resolves.toEqual({ ok: true });
      expect((await stored())?.acct0?.[SITE]).toBeUndefined();
      // One not connected says so.
      await expect(sendBackgroundMessage({ ...set, origin: "https://gone.example" }, fromPage)).resolves.toMatchObject({ error: { message: "That site isn't connected any more." } });
    });

    it("connects from the popup's Connect only through the site's approval, as Marek asked, and not once it's rejected", async () => {
      const { getPermissionForOrigin, revokeOrigin } = await import("../shared/permissions.js");
      await revokeOrigin(SITE, "acct0");
      mocks.requestUserApproval.mockClear();
      mocks.requestUserApproval.mockRejectedValueOnce(Object.assign(new Error("User rejected the request"), { code: ERROR_CODES.USER_REJECTED }));
      await expect(sendBackgroundMessage({ type: "DUSK_UI_CONNECT_ORIGIN", origin: SITE }, fromPage)).resolves.toMatchObject({
        error: { code: ERROR_CODES.USER_REJECTED },
      });
      expect(mocks.requestUserApproval).toHaveBeenCalledWith("connect", SITE, expect.objectContaining({ requestedProfiles: true }), expect.anything());
      await expect(getPermissionForOrigin(SITE, "acct0")).resolves.toBeNull();

      // Approved for the profile the approval picked.
      mocks.requestUserApproval.mockResolvedValueOnce({ accountIndex: 0 });
      await expect(sendBackgroundMessage({ type: "DUSK_UI_CONNECT_ORIGIN", origin: SITE }, fromPage)).resolves.toEqual({ ok: true });
      await expect(getPermissionForOrigin(SITE, "acct0")).resolves.toMatchObject({ accountIndex: 0 });
      await revokeOrigin(SITE, "acct0");
    });

    it("lasts as new sites do when it's connected from the popup too", async () => {
      const { getPermissionForOrigin, revokeOrigin } = await import("../shared/permissions.js");
      await revokeOrigin(SITE, "acct0");
      await sendBackgroundMessage({ type: "DUSK_UI_SET_NEW_SITE_LASTS", lastsMs: 86_400_000 }, fromPage);
      await expect(sendBackgroundMessage({ type: "DUSK_UI_CONNECT_ORIGIN", origin: SITE }, fromPage)).resolves.toEqual({ ok: true });
      await expect(getPermissionForOrigin(SITE, "acct0")).resolves.toMatchObject({ lastsMs: 86_400_000 });
      await revokeOrigin(SITE, "acct0");
      await sendBackgroundMessage({ type: "DUSK_UI_SET_NEW_SITE_LASTS", lastsMs: 0 }, fromPage);
    });

    it("takes out a connection when its time is up, and sets the alarm for the next", async () => {
      const { approveOrigin, getPermissions } = await import("../shared/permissions.js");
      const { storage, STORAGE_KEYS } = await import("../shared/storage.js");
      const now = Date.now();
      await approveOrigin(SITE, { ...grant, lastsMs: 1_000 }, "acct0");
      await approveOrigin("https://later.example", { ...grant, lastsMs: 86_400_000 }, "acct0");
      await approveOrigin("https://stays.example", grant, "acct0");
      const raw = async () => (await storage.get(STORAGE_KEYS.PERMISSIONS_V2))[STORAGE_KEYS.PERMISSIONS_V2].acct0;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5_000);
      expect(Object.keys(await getPermissions("acct0"))).not.toContain(SITE);
      expect(Object.keys(await raw())).toContain(SITE);
      mocks.alarmsCreate.mockClear();
      expect(mocks.alarmListeners.length).toBeGreaterThan(0);
      for (const listener of mocks.alarmListeners) listener({ name: "dusk_connection_end" });
      await vi.waitFor(() => expect(mocks.alarmsCreate).toHaveBeenCalled());
      clock.mockRestore();
      expect(Object.keys(await raw()).sort()).toEqual(["https://later.example", "https://stays.example"]);
      expect(mocks.alarmsCreate).toHaveBeenCalledWith("dusk_connection_end", { when: expect.any(Number) });
      expect(mocks.alarmsCreate.mock.lastCall[1].when).toBeGreaterThan(now + 86_000_000);
    });
  });

  // Nandini's and Amélie's: a check of the recovery words that didn't match put the whole phrase on screen.
  describe("the recovery words, from Settings", () => {
    const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    const fromPage = { url: "chrome-extension://wallet/popup.html" };
    const fromSite = { url: "https://dapp.example/", tab: { id: 7 } };

    beforeEach(async () => {
      getEngineStatus.mockImplementation(async () => ({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, walletKey: "wallet-key" }));
    });

    afterEach(async () => {
      getEngineStatus.mockImplementation(async () => ({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 }));
    });

    it("says whether the words typed match, and never gives the phrase for a wrong answer", async () => {
      const check = (words) => sendBackgroundMessage({ type: "DUSK_UI_CHECK_RECOVERY_WORDS", password: "the password", words }, fromPage);
      await expect(check(undefined)).resolves.toEqual({ ok: true, count: 12 });
      await expect(check([[1, "Legal"], [6, " sausage "], [12, "YELLOW"]])).resolves.toEqual({ ok: true, match: true });
      // As the web wallet compares them (app-core): one place asked twice is no check of three.
      await expect(check([[1, "legal"], [1, "legal"], [12, "yellow"]])).resolves.toEqual({ ok: true, match: false });
      for (const wrong of [[[1, "legal"], [6, "sausage"], [12, "yelow"]], [[1, "maison"], [2, "velo"], [3, "gateau"]]]) {
        const answer = await check(wrong);
        expect(answer).toEqual({ ok: true, match: false });
        expect(JSON.stringify(answer)).not.toContain("winner");
      }
    });

    it("shows the phrase again only for the password, asked for it on its own, and only to the wallet's pages", async () => {
      await expect(sendBackgroundMessage({ type: "DUSK_UI_RECOVERY_PHRASE", password: "not it" }, fromPage)).resolves.toMatchObject({ error: { message: "Incorrect password" } });
      await expect(sendBackgroundMessage({ type: "DUSK_UI_RECOVERY_PHRASE", password: "the password" }, fromPage)).resolves.toEqual({ ok: true, result: PHRASE });
      for (const type of ["DUSK_UI_RECOVERY_PHRASE", "DUSK_UI_CHECK_RECOVERY_WORDS"]) {
        const answer = await sendBackgroundMessage({ type, password: "the password", words: [[1, "zoo"]] }, fromSite);
        expect(answer).toMatchObject({ error: { message: "Only the wallet can do that" } });
        expect(JSON.stringify(answer)).not.toContain("winner");
      }
    });
  });

  const sends = () => engineCall.mock.calls.filter(([method]) => method === "dusk_sendTransaction");

  function firstSendOffline(hash) {
    engineCall.mockImplementation(async (method) => {
      if (method !== "dusk_sendTransaction") return true;
      if (sends().length === 1) throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
      return { hash };
    });
  }

  describe("the password on big sends, from the popup", () => {
    const params = { kind: "transfer", privacy: "public", to: "acct1", amount: "6000000000" };
    // A wallet page's messages, and a page's own content script's.
    const fromPage = { url: "chrome-extension://wallet/popup.html" };
    const fromSite = { url: "https://dapp.example/", tab: { id: 7 } };
    const status = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, walletKey: "wallet-key" };

    beforeEach(async () => {
      getEngineStatus.mockImplementation(async () => status);
      engineCall.mockImplementation(async (method) => (method === "dusk_sendTransaction" ? { hash: "0xmine" } : method === "dusk_getCachedGasPrice" ? { median: "1" } : true));
      const { setSendPasswordLimit } = await import("../shared/sendPassword.js");
      await setSendPasswordLimit(5_000_000_000n);
    });

    afterEach(async () => {
      getEngineStatus.mockImplementation(async () => ({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 }));
      engineCall.mockImplementation(async () => true);
    });

    it("refuses a send above the amount with no password, before anything of it is made", async () => {
      const response = await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params });
      expect(response).toMatchObject({ error: { message: "It waits for your password, so nothing was sent." } });
      expect(sends()).toEqual([]);
    });

    it("sends once the vault took the password, for that send, with what's given not going on", async () => {
      const asks = await sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_ASKS", params }, fromPage);
      expect(asks).toEqual({ ok: true, result: { limit: "5000000000", moves: "6000000000", always: false } });

      const wrong = await sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_PROVE", params, password: "not it" }, fromPage);
      expect(wrong).toMatchObject({ error: { message: "Incorrect password" } });

      const proved = await sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_PROVE", params, password: "the password" }, fromPage);
      expect(proved).toEqual({ ok: true, result: expect.any(String) });
      const sent = await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params, sendTicket: proved.result });
      expect(sent).toMatchObject({ ok: true });
      expect(sends()).toHaveLength(1);
      expect(JSON.stringify(sends()[0][1])).not.toContain("the password");

      // Once.
      const again = await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params, sendTicket: proved.result });
      expect(again).toMatchObject({ error: { message: "It waits for your password, so nothing was sent." } });
      expect(sends()).toHaveLength(1);
    });

    // Astra's: a payment above the amount that waited for the network failed "It waits for your password" as it
    // went, its ticket spent on the try the network didn't answer.
    it("goes out once the network answers on the password given for it once, however many tries it takes", async () => {
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_getCachedGasPrice") return { median: "1" };
        if (method !== "dusk_sendTransaction") return true;
        if (sends().length === 1) throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
        return { hash: "0xwaited" };
      });
      const proved = await sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_PROVE", params, password: "the password" }, fromPage);
      mocks.nodeAnswers = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) =>
          mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-pass-1", params, sendTicket: proved.result }, fromWallet, resolve)
        );
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-pass-1", waits: true }));
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xwaited" } });
        expect(sends()).toHaveLength(2);
      } finally {
        mocks.nodeAnswers = true;
        vi.useRealTimers();
      }
    });

    // Astra's: two payments above the amount, each given the password, three minutes offline: the second, which
    // waited behind the first, failed "It waits for your password", its ticket gone stale unchecked.
    it("checks each payment's password as it's taken, so one waiting behind another goes out on it, however long", async () => {
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_getCachedGasPrice") return { median: "1" };
        if (method !== "dusk_sendTransaction") return true;
        if (sends().length === 1) throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
        return { hash: `0xqueued${sends().length}` };
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const first = await sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_PROVE", params, password: "the password" }, fromPage);
        const second = await sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_PROVE", params, password: "the password" }, fromPage);
        mocks.nodeAnswers = false;
        const one = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-pass-a", params, sendTicket: first.result }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-pass-a", waits: true }));
        const two = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-pass-b", params, sendTicket: second.result }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-pass-b", waits: true }));
        // Three minutes with no network: past either ticket's two.
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(one).resolves.toMatchObject({ ok: true });
        await expect(two).resolves.toMatchObject({ ok: true });
        expect(sends().map(([, sent]) => sent.sendId)).toEqual(["send-pass-a", "send-pass-a", "send-pass-b"]);
      } finally {
        mocks.nodeAnswers = true;
        vi.useRealTimers();
      }
    });

    it("says nothing's asked up to the amount, and sends with no password", async () => {
      const small = { ...params, amount: "1" };
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SEND_PASSWORD_ASKS", params: small }, fromPage)).resolves.toEqual({ ok: true, result: null });
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params: small })).resolves.toMatchObject({ ok: true });
    });

    it("changes the amount only with the password, and turns it off the same way", async () => {
      const { sendPasswordLimit } = await import("../shared/sendPassword.js");
      const wrong = await sendBackgroundMessage({ type: "DUSK_UI_SET_SEND_PASSWORD", password: "not it", limitLux: null }, fromPage);
      expect(wrong).toMatchObject({ error: { message: "Incorrect password" } });
      await expect(sendPasswordLimit()).resolves.toBe(5_000_000_000n);

      await expect(sendBackgroundMessage({ type: "DUSK_UI_SET_SEND_PASSWORD", password: "the password", limitLux: "7" }, fromPage)).resolves.toEqual({ ok: true });
      await expect(sendPasswordLimit()).resolves.toBe(7n);
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SET_SEND_PASSWORD", password: "the password", limitLux: "lots" }, fromPage)).resolves.toMatchObject({ error: {} });
      await expect(sendPasswordLimit()).resolves.toBe(7n);
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SET_SEND_PASSWORD", password: "the password", limitLux: null }, fromPage)).resolves.toEqual({ ok: true });
      await expect(sendPasswordLimit()).resolves.toBeNull();
    });

    it("answers none of it to a page's content script, the right password or not", async () => {
      const { sendPasswordLimit } = await import("../shared/sendPassword.js");
      for (const message of [
        { type: "DUSK_UI_SET_SEND_PASSWORD", password: "the password", limitLux: null },
        { type: "DUSK_UI_SEND_PASSWORD_ASKS", params },
        { type: "DUSK_UI_SEND_PASSWORD_PROVE", params, password: "the password" },
      ]) {
        await expect(sendBackgroundMessage(message, fromSite)).resolves.toMatchObject({ error: { message: "Only the wallet can do that" } });
      }
      await expect(sendPasswordLimit()).resolves.toBe(5_000_000_000n);
    });

    it("gives the amount to the wallet's own pages with what they draw, and to a site's window with its request", async () => {
      const overview = await sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" });
      expect(overview.sendPasswordLimit).toBe("5000000000");
    });
  });

  describe("a send from the popup", () => {
    const params = { kind: "transfer", privacy: "public", to: "acct1", amount: "1" };

    it("isn't sent from another wallet than the one it was reviewed on", async () => {
      const response = await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct9", params });
      expect(response).toMatchObject({ error: { message: "The wallet changed while you reviewed it." } });
      expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
    });

    // Amélie's: the Wi-Fi off at Confirm, the popup said "Not sent" a second later and never waited.
    // Lena's and Chen's: a payment that waited went from Home's list and was in Activity only about 10 s later.
    it("keeps a payment that waited as sent before it leaves the waiting list, so the wallet's lists always have it", async () => {
      firstSendOffline("0xwent");
      // Each time its record leaves the waiting list: whether Activity's records have it by then.
      const left = [];
      const setItem = localStorage.setItem.bind(localStorage);
      localStorage.setItem = (key, value) => {
        if (key === "dusk_waiting_sends_v1" && String(localStorage.getItem(key) ?? "").includes("send-0009") && !String(value).includes("send-0009")) {
          left.push(String(localStorage.getItem("dusk_txs_v1") ?? "").includes("0xwent") ? "in Activity" : "in neither");
        }
        setItem(key, value);
      };
      mocks.nodeAnswers = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-0009", params: { ...params, memo: "Hors ligne" } }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-0009", waits: true }));
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xwent" } });
        expect(left).toEqual(["in Activity"]);
      } finally {
        localStorage.setItem = setItem;
        mocks.nodeAnswers = true;
        vi.useRealTimers();
      }
    });

    it("waits for the network where a payment from Send couldn't reach it before it went out, and goes out once it answers", async () => {
      firstSendOffline("0xwaited");
      mocks.nodeAnswers = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) =>
          mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-0001", feeCapLux: "2500000", params: { ...params, memo: "Hors ligne un" } }, fromWallet, resolve)
        );
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-0001", waits: true }));
        const overview = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_OVERVIEW" }, fromWallet, resolve));
        await vi.advanceTimersByTimeAsync(0);
        expect((await overview).waitingSends).toEqual([expect.objectContaining({ sendId: "send-0001", memo: "Hors ligne un", waiting: true, waits: true })]);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(sends()).toHaveLength(1);
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xwaited" } });
        expect(sends()).toHaveLength(2);
        expect(sends()[1][1]).toMatchObject({ sendId: "send-0001", memo: "Hors ligne un" });
      } finally {
        mocks.nodeAnswers = true;
        vi.useRealTimers();
      }
    });

    // Chen's: the Wi-Fi dropped as she paid on her first phone, she paid the same from her second, and the first sent
    // its copy too once it had the network back, without asking.
    it("holds a payment that waited where its account sent something else meanwhile, and sends it on Send it too", async () => {
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_lastOwnNonce") return { nonce: null };
        if (method !== "dusk_sendTransaction") return true;
        if (sends().length === 1) throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
        return { hash: "0xtoo" };
      });
      const reviewed = { ...params, memo: "night shift 6", _approvalContext: { walletId: "acct0", profileIndex: 0, account: "acct0", nodeUrl: "https://testnet.nodes.dusk.network" } };
      mocks.nodeAnswers = false;
      // Paid from her other phone meanwhile: the account's nonce went on from the one Review read.
      mocks.accountNonceNow.mockResolvedValue(42n);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-held-1", seenNonce: "41", params: reviewed }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-held-1", waits: true }));
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-held-1", waits: false, held: true }));
        expect(mocks.accountNonceNow).toHaveBeenCalledWith("https://testnet.nodes.dusk.network", "acct0");
        expect(engineCall).toHaveBeenCalledWith("dusk_lastOwnNonce", { profileIndex: 0 });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sends()).toHaveLength(1);
        const overview = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_OVERVIEW" }, fromWallet, resolve));
        await vi.advanceTimersByTimeAsync(0);
        expect((await overview).waitingSends).toEqual([expect.objectContaining({ sendId: "send-held-1", memo: "night shift 6", waiting: true, held: true })]);

        // Send it too: out it goes once the chain has her other payment, never at its nonce (Astra's).
        await expect(sendBackgroundMessage({ type: "DUSK_UI_SEND_HELD", sendId: "send-held-1" })).resolves.toEqual({ ok: true, result: { sending: true } });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sends()).toHaveLength(1);
        expect(mocks.accountNonce).toHaveBeenCalledWith("https://testnet.nodes.dusk.network", "acct0");
        mocks.accountNonce.mockResolvedValue(42n);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xtoo" } });
        expect(sends()).toHaveLength(2);
      } finally {
        mocks.nodeAnswers = true;
        mocks.accountNonceNow.mockResolvedValue(41n);
        mocks.accountNonce.mockResolvedValue(41n);
        vi.useRealTimers();
      }
    });

    // Astra's: Firefox's engine tab closed with a payment waiting, the wallet unlocked again before the network came
    // back, and the payment went out by itself.
    it("ends a payment waiting for the network as the engine's tab closes, said not sent, never going out by itself", async () => {
      engineCall.mockImplementation(async (method) => {
        if (method !== "dusk_sendTransaction") return true;
        throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
      });
      mocks.nodeAnswers = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-gone-1", params: { ...params, memo: "Onglet fermé" } }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-gone-1", waits: true }));
        expect(mocks.engineClosed).toBeTypeOf("function");
        mocks.engineClosed();
        const { NOT_SENT_TEXT } = await import("../shared/waitingSends.js");
        await expect(response).resolves.toMatchObject({ error: { message: NOT_SENT_TEXT.closed, data: { sent: false } } });

        // Unlocked again, the network back: it never goes out by itself, and Home says it wasn't sent.
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sends()).toHaveLength(1);
        const overview = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_OVERVIEW" }, fromWallet, resolve));
        await vi.advanceTimersByTimeAsync(0);
        expect((await overview).waitingSends).toEqual([expect.objectContaining({ sendId: "send-gone-1", memo: "Onglet fermé", waiting: false, ended: "closed" })]);
      } finally {
        mocks.nodeAnswers = true;
        vi.useRealTimers();
      }
    });

    // Astra's: a payment waiting on one profile, another picked meanwhile, failed "Wallet changed while awaiting
    // approval" as it went.
    it("goes out from the profile its Review was for, whichever is picked as it waits", async () => {
      firstSendOffline("0xprofile");
      const reviewed = { ...params, _approvalContext: { walletId: "acct0", profileIndex: 1, account: "acct1", nodeUrl: "https://testnet.nodes.dusk.network" } };
      mocks.nodeAnswers = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-prof-1", params: reviewed }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-prof-1", waits: true }));
        const overview = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_OVERVIEW" }, fromWallet, resolve));
        await vi.advanceTimersByTimeAsync(0);
        expect((await overview).waitingSends).toEqual([expect.objectContaining({ sendId: "send-prof-1", profileIndex: 1 })]);
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xprofile" } });
        expect(sends().map(([, sent]) => sent.profileIndex)).toEqual([1, 1]);
        // Both tries the payment's own, each told of before it's handed over.
        expect(sends().map(([, sent]) => sent.sendId)).toEqual(["send-prof-1", "send-prof-1"]);
      } finally {
        mocks.nodeAnswers = true;
        vi.useRealTimers();
      }
    });

    it("keeps a waiting payment with its transaction's ID as the engine hands it over, for the engine's page alone", async () => {
      engineCall.mockImplementation(async method => method === "dusk_sendUnderWay" ? { underWay: false } : true);
      // Kept by a background that stopped during its try: the engine still hands it over.
      localStorage.setItem(
        "dusk_waiting_sends_v1",
        JSON.stringify({ "send-kept-1": { sendId: "send-kept-1", walletId: "acct0", nodeUrl: "https://testnet.nodes.dusk.network", profileIndex: 0, privacy: "public", to: "acct1", lux: "1", feeLux: "0", memo: "Gardé", at: 1 } })
      );
      const handing = { type: "DUSK_ENGINE_HANDING_OVER", sendId: "send-kept-1", hash: "0xkept" };
      await expect(sendBackgroundMessage(handing, { url: "https://site.example/" })).resolves.toMatchObject({ error: { message: "Only the wallet can do that" } });
      await expect(sendBackgroundMessage(handing, fromWallet)).resolves.toEqual({ ok: false });
      await expect(sendBackgroundMessage(handing, { url: "chrome-extension://wallet/offscreen.html" })).resolves.toEqual({ ok: true });
      // Nothing here waits on it: followed by its ID, never said not sent.
      const overview = await sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" });
      expect(overview.waitingSends).toEqual([]);
      await expect(getTxMeta("0xkept")).resolves.toMatchObject({ status: "unknown", recoveryReason: "handover_unclear", to: "acct1", amount: "1", walletId: "acct0" });
    });

    // Astra's: the background started again while the engine was handing a public payment over; the node didn't
    // have it yet, so it was said not sent, with Send it now, and the engine handed it over all the same.
    it("never says a payment the engine is still handing over wasn't sent, after the background started again", async () => {
      let underWay = true;
      engineCall.mockImplementation(async (method) => (method === "dusk_sendUnderWay" ? { underWay } : true));
      mocks.handedOverState.mockResolvedValue({ state: "absent" });
      try {
        localStorage.setItem(
          "dusk_waiting_sends_v1",
          JSON.stringify({ "send-kept-2": { sendId: "send-kept-2", walletId: "acct0", nodeUrl: "https://testnet.nodes.dusk.network", profileIndex: 0, account: "acct0", privacy: "public", to: "acct1", lux: "1", feeLux: "0", memo: "En route", at: 1 } })
        );
        await expect(sendBackgroundMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId: "send-kept-2", hash: "0xunder", nonce: "40" }, { url: "chrome-extension://wallet/offscreen.html" })).resolves.toEqual({ ok: true });
        const waiting = async () => (await sendBackgroundMessage({ type: "DUSK_UI_OVERVIEW" })).waitingSends;
        expect(await waiting()).toEqual([expect.objectContaining({ sendId: "send-kept-2", hash: "0xunder", waiting: true })]);
        expect(engineCall).toHaveBeenCalledWith("dusk_sendUnderWay", { sendId: "send-kept-2" });
        expect(engineCall).not.toHaveBeenCalledWith("dusk_forgetHandedOver", expect.anything());
      } finally {
        mocks.handedOverState.mockResolvedValue({ state: "unknown" });
      }
    });

    // Chen's, as the extension has it: a public payment handed over as the connection went, which the node never had,
    // was said to "may still have reached the network", and Activity listed it as sent.
    it("handed over without a clear answer, isn't in Activity as sent, and goes out once more as it was made where the node never had it", async () => {
      engineCall.mockImplementation(async (method, sent) => {
        if (method === "dusk_sendTransaction") {
          // The engine tells of it with its ID and nonce before it's handed over, and loses the answer.
          const kept = await sendBackgroundMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId: sent.sendId, hash: "0xlost", nonce: "131" }, { url: "chrome-extension://wallet/offscreen.html" });
          if (kept?.ok !== true) throw Object.assign(new Error("Not kept"), { data: { sent: false } });
          throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: "unknown", hash: "0xlost" } });
        }
        if (method === "dusk_resendSend") return { hash: "0xlost", nonce: "131" };
        return true;
      });
      const reviewed = { ...params, privacy: "public", _approvalContext: { walletId: "acct0", profileIndex: 0, account: "acct0", nodeUrl: "https://testnet.nodes.dusk.network" } };
      mocks.nodeAnswers = false;
      mocks.handedOverState.mockResolvedValue({ state: "absent" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-lost-1", params: reviewed }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-lost-1", waits: true, handedOver: true }));
        const overview = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_OVERVIEW" }, fromWallet, resolve));
        await vi.advanceTimersByTimeAsync(0);
        expect((await overview).waitingSends).toEqual([expect.objectContaining({ sendId: "send-lost-1", waiting: true, unclear: true })]);
        await expect(getTxMeta("0xlost")).resolves.toBeNull();

        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xlost" } });
        expect(mocks.handedOverState).toHaveBeenCalledWith("https://testnet.nodes.dusk.network", expect.objectContaining({ hash: "0xlost", nonce: "131", account: "acct0" }));
        expect(engineCall.mock.calls.filter(([method]) => method === "dusk_sendTransaction")).toHaveLength(1);
        expect(engineCall).toHaveBeenCalledWith("dusk_resendSend", expect.objectContaining({ sendId: "send-lost-1" }));
        await expect(getTxMeta("0xlost")).resolves.toMatchObject({ status: "submitted", walletId: "acct0" });
      } finally {
        mocks.nodeAnswers = true;
        mocks.handedOverState.mockResolvedValue({ state: "unknown" });
        vi.useRealTimers();
      }
    });

    // Astra's, as the extension has it: a Testnet payment lost its answer, Mainnet was chosen meanwhile, and the
    // payment the node had all the same was kept as Mainnet's.
    it("keeps a payment the node had after all under the network it was sent on, whatever was chosen since", async () => {
      const { setSettings } = await import("../shared/settings.js");
      const TESTNET = "https://testnet.nodes.dusk.network";
      engineCall.mockImplementation(async (method, sent) => {
        if (method === "dusk_sendTransaction") {
          await sendBackgroundMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId: sent.sendId, hash: "0xfound", nonce: "132" }, { url: "chrome-extension://wallet/offscreen.html" });
          throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: "unknown", hash: "0xfound" } });
        }
        return true;
      });
      await setSettings({ nodeUrl: TESTNET });
      const reviewed = { ...params, privacy: "public", _approvalContext: { walletId: "acct0", profileIndex: 0, account: "acct0", nodeUrl: TESTNET } };
      mocks.nodeAnswers = false;
      mocks.handedOverState.mockResolvedValue({ state: "absent" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-found-1", params: reviewed }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-found-1", waits: true, handedOver: true }));
        // Mainnet chosen; Testnet's node has it after all.
        await setSettings({ nodeUrl: "https://nodes.dusk.network" });
        mocks.handedOverState.mockResolvedValue({ state: "in" });
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(response).resolves.toMatchObject({ ok: true, result: { hash: "0xfound" } });
        expect(mocks.handedOverState).toHaveBeenCalledWith(TESTNET, expect.objectContaining({ hash: "0xfound" }));
        await expect(getTxMeta("0xfound")).resolves.toMatchObject({ nodeUrl: TESTNET, walletId: "acct0" });
      } finally {
        mocks.nodeAnswers = true;
        mocks.handedOverState.mockResolvedValue({ state: "unknown" });
        await setSettings({ nodeUrl: TESTNET });
        vi.useRealTimers();
      }
    });

    it("settles ambiguous handover recovery after an engine reload (in and absent) without stalling subsequent queued sends", async () => {
      const { getEngineStatus, getEngineStatusStrict } = await import("./engineHost.js");
      const TESTNET = "https://testnet.nodes.dusk.network";
      const reviewed = { ...params, privacy: "public", _approvalContext: { walletId: "acct0", profileIndex: 0, account: "acct0", nodeUrl: TESTNET } };

      for (const [nodeState, sendId1, sendId2, hash1, hash2] of [
        ["in", "send-reload-in-1", "send-reload-in-2", "0xreloadin1", "0xreloadin2"],
        ["absent", "send-reload-abs-1", "send-reload-abs-2", "0xreloadabs1", "0xreloadabs2"],
      ]) {
        const gen1 = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 1, hostGeneration: 1 };
        const gen2 = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 1, hostGeneration: 2 };
        getEngineStatus.mockResolvedValue(gen1);
        getEngineStatusStrict.mockResolvedValue(gen1);
        engineCall.mockImplementation(async (method, sent) => {
          if (method === "dusk_sendTransaction" && sent.sendId === sendId1) {
            await sendBackgroundMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId: sendId1, hash: hash1, nonce: "140" }, { url: "chrome-extension://wallet/offscreen.html" });
            throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: "unknown", hash: hash1 } });
          }
          if (method === "dusk_sendTransaction" && sent.sendId === sendId2) {
            return { hash: hash2, nonce: "141" };
          }
          if (method === "dusk_resendSend") return { hash: hash1, nonce: "140" };
          return true;
        });

        mocks.nodeAnswers = false;
        mocks.handedOverState.mockResolvedValue({ state: nodeState });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const first = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: sendId1, params: reviewed }, fromWallet, resolve));
          await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: sendId1, waits: true, handedOver: true }));

          // Engine tab reloads and same wallet unlocks under a new hostGeneration; a 2nd transfer queues behind the first.
          getEngineStatus.mockResolvedValue(gen2);
          getEngineStatusStrict.mockResolvedValue(gen2);
          const second = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: sendId2, params: reviewed }, fromWallet, resolve));

          mocks.nodeAnswers = true;
          await vi.advanceTimersByTimeAsync(10_000);
          if (nodeState === "in") {
            await expect(first).resolves.toMatchObject({ ok: true, result: { hash: hash1 } });
            await expect(getTxMeta(hash1)).resolves.toMatchObject({ nodeUrl: TESTNET, walletId: "acct0" });
          } else {
            await expect(first).resolves.toMatchObject({ error: { data: { sent: false } } });
            expect(engineCall).not.toHaveBeenCalledWith("dusk_resendSend", expect.anything());
            const stored = JSON.parse(localStorage.getItem("dusk_waiting_sends_v1") || "{}");
            expect(stored[sendId1]?.ended).toBe("closed");
          }
          await expect(second).resolves.toMatchObject({ ok: true, result: { hash: hash2 } });
        } finally {
          mocks.nodeAnswers = true;
          mocks.handedOverState.mockResolvedValue({ state: "unknown" });
          getEngineStatus.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
          getEngineStatusStrict.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
          vi.useRealTimers();
        }
      }

      // A transport error on a resend recovery status read must stay unmarked so two failures never settle an ambiguous handover as failed.
      const sendId = "send-reload-err-1";
      const hashErr = "0xreloaderr1";
      const live = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0, unlockGeneration: 1, hostGeneration: 1 };
      getEngineStatus.mockResolvedValue(live);
      getEngineStatusStrict.mockResolvedValue(live);
      engineCall.mockImplementation(async (method, sent) => {
        if (method === "dusk_sendTransaction" && sent.sendId === sendId) {
          await sendBackgroundMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId, hash: hashErr, nonce: "145" }, { url: "chrome-extension://wallet/offscreen.html" });
          throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: "unknown", hash: hashErr } });
        }
        if (method === "dusk_resendSend") return { hash: hashErr, nonce: "145" };
        return true;
      });
      mocks.nodeAnswers = false;
      mocks.handedOverState.mockResolvedValue({ state: "absent" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let settled = false;
        const first = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId, params: reviewed }, fromWallet, (r) => { settled = true; resolve(r); }));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId, waits: true, handedOver: true }));

        getEngineStatusStrict.mockRejectedValue(new Error("Engine page did not start in time"));
        mocks.nodeAnswers = true;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(settled).toBe(false);

        // Once the engine recovers, resend succeeds instead of having been falsely settled as failed.
        getEngineStatusStrict.mockResolvedValue(live);
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(first).resolves.toMatchObject({ ok: true, result: { hash: hashErr } });
      } finally {
        mocks.nodeAnswers = true;
        mocks.handedOverState.mockResolvedValue({ state: "unknown" });
        getEngineStatus.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
        getEngineStatusStrict.mockResolvedValue({ isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 });
        vi.useRealTimers();
      }
    });

    it("refuses the engine's hand-over of a payment nothing here keeps", async () => {
      await expect(sendBackgroundMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId: "send-none", hash: "0xnone" }, { url: "chrome-extension://wallet/offscreen.html" })).resolves.toEqual({ ok: false });
    });

    it("calls off a payment from Send waiting for the network, from a wallet page only, and sends nothing", async () => {
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_cancelSend") return { cancelled: true };
        if (method !== "dusk_sendTransaction") return true;
        throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
      });
      mocks.nodeAnswers = false;
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-0002", params }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-0002", waits: true }));
        // Not from a site's page.
        await expect(sendBackgroundMessage({ type: "DUSK_UI_CANCEL_SEND", sendId: "send-0002" }, { url: "https://site.example/" })).resolves.toMatchObject({
          error: { message: "Only the wallet can do that" },
        });
        await expect(sendBackgroundMessage({ type: "DUSK_UI_CANCEL_SEND", sendId: "send-0002" }, { url: "chrome-extension://wallet/popup.html" })).resolves.toEqual({
          ok: true,
          result: { cancelled: true },
        });
        await expect(response).resolves.toMatchObject({ error: { message: "You cancelled it, so nothing was sent.", data: { sent: false, cancelled: true } } });
        expect(sends()).toHaveLength(1);
      } finally {
        mocks.nodeAnswers = true;
      }
    });

    // Chen's on Firefox for Android: the tab the wallet runs in, the one left once the wallet's was closed, said
    // nothing of the payment just made.
    it("tells the tab the wallet runs in where its last payment within the hour stands, sent or waiting", async () => {
      const { putTxMeta } = await import("../shared/txStore.js");
      const page = { url: "chrome-extension://wallet/engine.html" };
      await expect(sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, page)).resolves.toEqual({ ok: true, result: null });

      const at = Date.now() - 60_000;
      await putTxMeta("0xlast", { walletId: "acct0", origin: "Wallet", nodeUrl: "https://testnet.nodes.dusk.network", kind: "transfer", status: "submitted", submittedAt: at });
      await putTxMeta("0xold", { walletId: "acct0", origin: "Wallet", nodeUrl: "https://testnet.nodes.dusk.network", kind: "transfer", status: "executed", submittedAt: at - 2 * 60 * 60_000 });
      await expect(sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, page)).resolves.toEqual({ ok: true, result: { at, state: "submitted" } });

      // A later one, waiting for the network.
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_cancelSend") return { cancelled: true };
        if (method !== "dusk_sendTransaction") return true;
        throw Object.assign(new TypeError("Failed to fetch"), { data: { sent: false } });
      });
      mocks.nodeAnswers = false;
      try {
        const response = new Promise((resolve) => mocks.listener({ type: "DUSK_UI_SEND_TX", walletId: "acct0", sendId: "send-0003", params }, fromWallet, resolve));
        await vi.waitFor(() => expect(mocks.sentMessages).toContainEqual({ type: "DUSK_UI_SEND_WAITING", sendId: "send-0003", waits: true }));
        await expect(sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, page)).resolves.toMatchObject({ ok: true, result: { state: "waiting" } });
        // Only for the wallet's own pages.
        await expect(sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, { url: "https://site.example/" })).resolves.toMatchObject({ error: { message: "Only the wallet can do that" } });
        await sendBackgroundMessage({ type: "DUSK_UI_CANCEL_SEND", sendId: "send-0003" }, page);
        await response;
      } finally {
        mocks.nodeAnswers = true;
      }
    });

    // Astra's: once history had a payment, Activity forgot its record, and the tab said nothing of it, or an older one,
    // well within its hour.
    it("says where the wallet's last payment stands though Activity forgot its record once history had it", async () => {
      const { forgetTxs } = await import("../shared/txStore.js");
      engineCall.mockImplementation(async (method) => (method === "dusk_sendTransaction" ? { hash: "0xsettled" } : true));
      const page = { url: "chrome-extension://wallet/engine.html" };
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params })).resolves.toMatchObject({ ok: true, result: { hash: "0xsettled" } });
      await expect(sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, page)).resolves.toMatchObject({ ok: true, result: { state: "submitted" } });
      // In its block, then history has it: Activity forgets its record (settleSends).
      await sendBackgroundMessage({ type: "DUSK_TX_EXECUTED", hash: "0xsettled", ok: true }, { url: "chrome-extension://wallet/offscreen.html" });
      await vi.waitFor(async () => expect((await sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, page)).result).toMatchObject({ state: "executed" }));
      await forgetTxs(["0xsettled"]);
      await expect(sendBackgroundMessage({ type: "DUSK_UI_LAST_SEND" }, page)).resolves.toMatchObject({ ok: true, result: { state: "executed" } });
    });

    // Marek's and Lena's: the default price followed the median with no ceiling, and each wallet read its own median.
    it("goes at the network's median up to the ceiling, by both wallets' one rule, where Review left the price to the network", async () => {
      let median = "900";
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_getCachedGasPrice") return { average: "300", max: "1000", median, min: "1" };
        if (method === "dusk_sendTransaction") return { hash: "0xpriced" };
        return true;
      });
      const sent = () => engineCall.mock.calls.filter(([method]) => method === "dusk_sendTransaction").at(-1)[1];
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params })).resolves.toMatchObject({ ok: true });
      expect(sent().gas).toEqual({ limit: "8000000", price: "5" });
      median = "2";
      await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params });
      expect(sent().gas).toEqual({ limit: "8000000", price: "2" });
      // A price of your own is yours, over the ceiling too.
      await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params: { ...params, gas: { limit: "8000000", price: "40" } } });
      expect(sent().gas).toEqual({ limit: "8000000", price: "40" });
    });

    // Lena's, three rounds: the median of a mempool holding only Sozu's activation, at 2, was everyone's price.
    it("goes at the minimum while what waits fits in a block, and the capped median once it doesn't, where Review left the price to the network", async () => {
      let stats = { mempool: [{ gasPrice: "2", gasLimit: "6000000" }] };
      engineCall.mockImplementation(async (method) => {
        if (method === "dusk_getCachedGasPrice") return stats;
        if (method === "dusk_sendTransaction") return { hash: "0xpriced" };
        return true;
      });
      const sent = () => engineCall.mock.calls.filter(([method]) => method === "dusk_sendTransaction").at(-1)[1];
      await expect(sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params })).resolves.toMatchObject({ ok: true });
      expect(sent().gas).toEqual({ limit: "8000000", price: "1" });
      stats = { mempool: Array.from({ length: 1000 }, () => ({ gasPrice: "900", gasLimit: "2500000" })) };
      await sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params });
      expect(sent().gas).toEqual({ limit: "8000000", price: "5" });
    });

    it("goes from the wallet it was reviewed on, and a switch waits for it", async () => {
      const { WALLET_LIFECYCLE_LOCK, withStorageLock } = await import("../shared/storageLock.js");
      const { listTxs } = await import("../shared/txStore.js");
      const sent = Promise.withResolvers();
      const started = Promise.withResolvers();
      engineCall.mockImplementation(async (method) => {
        if (method !== "dusk_sendTransaction") return true;
        started.resolve();
        return sent.promise;
      });

      const response = sendBackgroundMessage({ type: "DUSK_UI_SEND_TX", walletId: "acct0", params });
      await started.promise;
      let switched = false;
      const switching = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
        switched = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(switched).toBe(false);
      sent.resolve({ hash: "0xmine" });
      await expect(response).resolves.toMatchObject({ ok: true });
      await switching;
      expect(switched).toBe(true);
      await expect(listTxs({ walletId: "acct0" })).resolves.toEqual([expect.objectContaining({ hash: "0xmine" })]);
    });
  });

  describe("after a wallet reset", () => {
    // The reset's clear: every record goes, and the store counts it.
    async function reset() {
      const { clearTxs } = await import("../shared/txStore.js");
      await clearTxs();
    }

    it.each([
      ["DUSK_TX_EXECUTED", { ok: true }],
      ["DUSK_TX_UNKNOWN", { reason: "watcher_timeout" }],
      ["DUSK_TX_REMOVED", { reason: "removed" }],
    ])("keeps nothing of an old send's %s", async (type, extra) => {
      const { getTxEpoch, listTxs } = await import("../shared/txStore.js");
      const epoch = await getTxEpoch();
      await seedTxMeta("0xold");
      await reset();
      mocks.classifyTxPresence.mockResolvedValue({ state: "executed_success", tx: { id: "0xold" } });

      await sendEngineEvent({ type, hash: "0xold", epoch, ...extra });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await expect(listTxs()).resolves.toEqual([]);
    });

    it("keeps nothing of a send that finished after it", async () => {
      const { getTxEpoch, listTxs } = await import("../shared/txStore.js");
      const epoch = await getTxEpoch();
      const sent = Promise.withResolvers();
      const started = Promise.withResolvers();
      engineCall.mockImplementation(async (method) => {
        if (method !== "dusk_sendTransaction") return true;
        started.resolve();
        return sent.promise;
      });

      const response = sendBackgroundMessage({
        type: "DUSK_UI_SEND_TX",
        params: { kind: "transfer", privacy: "public", to: "acct1", amount: "1" },
      });
      await started.promise;
      // The engine is asked to send with the store's count, for its watcher's events.
      expect(engineCall).toHaveBeenCalledWith("dusk_sendTransaction", expect.objectContaining({ txEpoch: epoch }));
      await reset();
      sent.resolve({ hash: "0xlate" });
      await expect(response).resolves.toMatchObject({ ok: true });
      await expect(listTxs()).resolves.toEqual([]);
    });

    // Lena's, the third time: Home opened in a second popup while the node was silent settled the send against the
    // chain's history, its record forgotten; the Sent screen's rechecks said "unknown" and Completed kept "Up to" its
    // fee. Where nothing's kept, the node is still asked where it stands, and nothing is written.
    it("says the block and fee of a send whose record history settled, keeping nothing of it", async () => {
      const { listTxs } = await import("../shared/txStore.js");
      mocks.classifyTxPresence.mockResolvedValueOnce({ state: "executed_success", tx: { id: "0xsettled", err: null, gasSpent: "1856759", blockHeight: 4872903, tx: { gasPrice: "1" } } });
      await expect(sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: "0xsettled" })).resolves.toMatchObject({
        ok: true,
        result: { status: "executed", feePaid: "1856759", blockHeight: "4872903" },
      });
      expect(mocks.classifyTxPresence).toHaveBeenCalledWith("https://testnet.nodes.dusk.network", "0xsettled");
      expect(mocks.sentMessages).toContainEqual(expect.objectContaining({ type: "DUSK_UI_TX_STATUS", hash: "0xsettled", status: "executed", feePaid: "1856759" }));
      await expect(listTxs()).resolves.toEqual([]);
    });

    it("rechecks nothing it no longer keeps", async () => {
      const { listTxs } = await import("../shared/txStore.js");
      await seedTxMeta("0xold");
      await reset();
      mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });

      await sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: "0xold" });
      await expect(listTxs()).resolves.toEqual([]);
    });
  });

  describe("fail-closed extension-page sender gate", () => {
    it("rejects privileged UI, approval, and engine messages from untrusted or foreign senders", async () => {
      const untrusted = [
        { id: "test-runtime", url: "https://site.example/" },
        {},
        { id: "other-extension", url: "chrome-extension://wallet/popup.html" },
      ];
      const privileged = [
        { type: "DUSK_UI_SEND_TX", walletId: "acct0", params: { kind: "transfer", privacy: "public", to: "acct1", amount: "1" } },
        { type: "DUSK_PENDING_DECISION", rid: "r1", decision: "approve" },
        { type: "DUSK_GET_PENDING", rid: "r1" },
        { type: "DUSK_UI_UNLOCK", password: "pw" },
        { type: "DUSK_UI_RESET_WALLET" },
        { type: "DUSK_UI_OVERVIEW" },
        { type: "DUSK_UI_CONNECT_ORIGIN", origin: "https://site.example" },
        { type: "DUSK_UI_SET_AUTO_LOCK", autoLockTimeoutMinutes: 0 },
        { type: "DUSK_UI_WORKER_VERSION" },
        { type: "DUSK_TX_EXECUTED", hash: "0xforged", ok: true },
      ];
      for (const sender of untrusted) {
        for (const message of privileged) {
          await expect(sendBackgroundMessage(message, sender)).resolves.toMatchObject({
            error: { message: "Only the wallet can do that" },
          });
        }
        const reply = vi.fn();
        expect(mocks.listener({ type: "DUSK_ENGINE_READY" }, sender, reply)).toBe(false);
        expect(reply).not.toHaveBeenCalled();
      }
      // Engine lifecycle events cannot be forged even from a non-engine wallet page.
      await expect(sendBackgroundMessage({ type: "DUSK_TX_EXECUTED", hash: "0xforged", ok: true }, fromWallet)).resolves.toMatchObject({
        error: { message: "Only the wallet can do that" },
      });
      const replyFromPopup = vi.fn();
      expect(mocks.listener({ type: "DUSK_ENGINE_READY" }, fromWallet, replyFromPopup)).toBe(false);
      expect(replyFromPopup).not.toHaveBeenCalled();
      // Content-script RPC and request-link messages remain allowed from web pages.
      await expect(
        sendBackgroundMessage({ type: "DUSK_REQUEST_LINK_OFFER", link: "https://wallet.dusk.network/send" }, { id: "test-runtime", url: "https://wallet.dusk.network/" })
      ).resolves.toEqual({ offer: expect.any(Boolean) });
    });
  });

  // A site's send from the extension: the engine runs in another page (offscreen.html, or engine.html on Firefox),
  // and the send is kept in Activity as it was signed before the engine hands it to the node, as on the web, at the
  // background's word across extension messaging (rpc.js, runtime.js). Its page closing after the hand-over, or the
  // node's answer lost, leaves it kept, to be asked of the node.
  describe("a site's send, kept before the engine hands it to the node", () => {
    const origin = "https://dapp.example";
    const fromSite = { id: "test-runtime", url: "https://dapp.example/page", tab: { id: 3, url: "https://dapp.example/page" } };
    const PUBLIC_ACCOUNT =
      "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";
    const HASH = "5e".repeat(32);
    const SIGNED = { hash: HASH, hex: "c0ffee", nonce: "42", account: "acct0", profileIndex: 0 };
    const askToSend = (id = "send-1") => sendBackgroundMessage(
      { type: "DUSK_RPC_REQUEST", id, request: { method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1" } } },
      fromSite
    );
    const keepAsk = (params) => ({ type: "DUSK_ENGINE_PRE_PROPAGATE", id: params._prePropagateId, engineInstanceId: "engine-1", ...SIGNED });
    const refused = () => Object.assign(new Error("Insufficient balance"), { data: { sent: false } });
    // The engine's side of the send, as runtime.js and walletEngine.js's submit run it.
    const engineSends = (handOver) => engineCall.mockImplementation(async (method, params) => (method === "dusk_sendTransaction" ? handOver(params) : true));
    const keptAsSigned = {
      status: "unknown", recoveryReason: "handover_unclear", walletId: "acct0", origin, kind: "transfer", to: PUBLIC_ACCOUNT, amount: "1",
      nodeUrl: "https://testnet.nodes.dusk.network", account: "acct0", nonce: "42", signedTx: "c0ffee",
    };

    beforeEach(async () => {
      const { approveOrigin } = await import("../shared/permissions.js");
      await approveOrigin(origin, { profileId: "account:0:acct0", accountIndex: 0, grants: { publicAccount: true } }, "acct0");
    });

    afterEach(() => {
      engineCall.mockReset();
      mocks.classifyTxPresence.mockReset();
      mocks.handedOverState.mockReset();
      mocks.handedOverState.mockImplementation(async () => ({ state: "unknown" }));
    });

    it.each([
      ["Chrome's offscreen document", fromEngine],
      ["Firefox's engine page, in a tab of its own", { id: "test-runtime", url: "chrome-extension://wallet/engine.html", tab: { id: 9, url: "chrome-extension://wallet/engine.html" } }],
    ])("keeps it as signed before %s hands it over, then as sent, at the engine page's word alone", async (_engine, engine) => {
      engineSends(async (params) => {
        const ask = keepAsk(params);
        // Never at a site's content script's word, another extension's, or another of the wallet's own pages'.
        for (const sender of [fromSite, { id: "other-extension", url: "chrome-extension://wallet/offscreen.html" }]) {
          await expect(sendBackgroundMessage(ask, sender)).resolves.toMatchObject({ error: { message: "Only the wallet can do that" } });
        }
        for (const sender of [fromWallet, { id: "test-runtime", url: "chrome-extension://wallet/offscreen.html.evil" }]) {
          await expect(sendBackgroundMessage(ask, sender)).resolves.toEqual({ ok: false });
        }
        await expect(getTxMeta(HASH)).resolves.toBeNull();
        await expect(sendBackgroundMessage(ask, engine)).resolves.toEqual({ ok: true });
        // Kept, as signed, before anything's handed over.
        await expect(getTxMeta(HASH)).resolves.toMatchObject(keptAsSigned);
        // Its ID keeps once.
        await expect(sendBackgroundMessage(ask, engine)).resolves.toEqual({ ok: false });
        return { hash: HASH, nonce: "42" };
      });

      await expect(askToSend()).resolves.toMatchObject({ id: "send-1", result: { hash: HASH, nonce: "42" } });
      const sent = await getTxMeta(HASH);
      expect(sent).toMatchObject({ status: "submitted", walletId: "acct0", origin, kind: "transfer", account: "acct0", nonce: "42" });
      expect(sent.signedTx).toBeUndefined();
      expect(sent.recoveryReason).toBeUndefined();
    });

    it("lets nothing go where it can't be kept, as after a reset since the send began", async () => {
      const { clearTxs } = await import("../shared/txStore.js");
      engineSends(async (params) => {
        await clearTxs();
        await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: false });
        // walletEngine.js's submit: not kept, so not handed over.
        throw Object.assign(new Error("The payment couldn't be kept on this device before it went out, so nothing was sent."), { data: { sent: false } });
      });

      await expect(askToSend()).resolves.toMatchObject({ error: { data: { sent: false } } });
      await expect(getTxMeta(HASH)).resolves.toBeNull();
    });

    it("drops what it kept where the engine then says nothing went out", async () => {
      engineSends(async (params) => {
        await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
        await expect(getTxMeta(HASH)).resolves.toMatchObject(keptAsSigned);
        throw Object.assign(new Error("Insufficient balance"), { data: { sent: false } });
      });

      await expect(askToSend()).resolves.toMatchObject({ error: { data: { sent: false } } });
      await expect(getTxMeta(HASH)).resolves.toBeNull();
    });

    it.each([
      ["the engine's page closes after the hand-over, its answer never coming", () => new Error("The message port closed before a response was received.")],
      ["the node's answer to the hand-over is lost", () => Object.assign(new Error("Failed to fetch"), { data: { sent: "unknown", hash: HASH } })],
    ])("keeps it as signed, to be asked of the node, where %s", async (_scenario, failure) => {
      engineSends(async (params) => {
        await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
        throw failure();
      });

      await expect(askToSend()).resolves.toMatchObject({ error: expect.any(Object) });
      await expect(getTxMeta(HASH)).resolves.toMatchObject(keptAsSigned);
    });

    // Locked and opened again, a site asks for the same send again: its nonce read anew, the engine signs the very same
    // bytes, under the same hash, as an attempt whose answer was lost. That one may have gone: a refusal of the retry
    // drops the retry's alone, never the record the first attempt kept.
    it("keeps an earlier attempt's record, its answer lost, where a retry with the very same signed bytes is refused", async () => {
      engineSends(async (params) => {
        await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
        throw Object.assign(new Error("Failed to fetch"), { data: { sent: "unknown", hash: HASH } });
      });
      await expect(askToSend()).resolves.toMatchObject({ error: { data: { sent: "unknown" } } });
      const first = await getTxMeta(HASH);
      expect(first).toMatchObject(keptAsSigned);

      engineSends(async (params) => {
        await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
        throw refused();
      });
      await expect(askToSend("send-2")).resolves.toMatchObject({ error: { data: { sent: false } } });
      await expect(getTxMeta(HASH)).resolves.toEqual(first);
    });

    // Another window's look-up (the web wallet's tab, as its Connect window sends) found it absent meanwhile: still the
    // attempt's own, dropped at the engine's refusal.
    it("drops what it kept at the engine's refusal though another window's look-up found it absent meanwhile", async () => {
      const { patchTxMeta } = await import("../shared/txStore.js");
      engineSends(async (params) => {
        await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
        await patchTxMeta(HASH, { status: "unsent", recoveryReason: "not_reached", lastCheckedAt: 2 });
        throw refused();
      });

      await expect(askToSend()).resolves.toMatchObject({ error: { data: { sent: false } } });
      await expect(getTxMeta(HASH)).resolves.toBeNull();
    });

    // The popup looks each send on its way up as it opens, and every 10 s (app.js lookUpSends): one being handed over
    // is among them, and the node doesn't have it yet.
    describe("looked up by the popup as it's handed over", () => {
      const recheck = () => sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash: HASH }, fromWallet);
      const lookedUp = () => vi.waitFor(() => expect(mocks.handedOverState).toHaveBeenCalled());

      beforeEach(() => {
        mocks.classifyTxPresence.mockResolvedValue({ state: "not_found" });
      });

      it("is said Not sent yet by no look-up meanwhile, so the engine's refusal still drops it", async () => {
        mocks.handedOverState.mockResolvedValue({ state: "absent" });
        engineSends(async (params) => {
          await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
          await expect(recheck()).resolves.toMatchObject({ result: { status: "unknown" } });
          expect(mocks.handedOverState).toHaveBeenCalled();
          await expect(getTxMeta(HASH)).resolves.toMatchObject(keptAsSigned);
          throw refused();
        });

        await expect(askToSend()).resolves.toMatchObject({ error: { data: { sent: false } } });
        await expect(getTxMeta(HASH)).resolves.toBeNull();
      });

      it("is never said Not sent yet, once it went, by a look-up begun before it did", async () => {
        const lookup = Promise.withResolvers();
        mocks.handedOverState.mockImplementationOnce(() => lookup.promise);
        let lookingUp = null;
        engineSends(async (params) => {
          await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
          lookingUp = recheck();
          await lookedUp();
          return { hash: HASH, nonce: "42" };
        });

        await expect(askToSend()).resolves.toMatchObject({ result: { hash: HASH, nonce: "42" } });
        await expect(getTxMeta(HASH)).resolves.toMatchObject({ status: "submitted" });
        // What the node said before it went: nowhere, its nonce unused.
        lookup.resolve({ state: "absent" });
        await expect(lookingUp).resolves.toMatchObject({ result: { status: "submitted" } });
        const sent = await getTxMeta(HASH);
        expect(sent).toMatchObject({ status: "submitted", walletId: "acct0", origin, account: "acct0", nonce: "42" });
        expect(sent.recoveryReason).toBeUndefined();
      });

      it("is brought back by no look-up begun before the engine's refusal dropped it", async () => {
        const lookup = Promise.withResolvers();
        mocks.handedOverState.mockImplementationOnce(() => lookup.promise);
        let lookingUp = null;
        engineSends(async (params) => {
          await expect(sendBackgroundMessage(keepAsk(params), fromEngine)).resolves.toEqual({ ok: true });
          lookingUp = recheck();
          await lookedUp();
          throw refused();
        });

        await expect(askToSend()).resolves.toMatchObject({ error: { data: { sent: false } } });
        await expect(getTxMeta(HASH)).resolves.toBeNull();
        lookup.resolve({ state: "absent" });
        await expect(lookingUp).resolves.toMatchObject({ result: { status: "unknown" } });
        await expect(getTxMeta(HASH)).resolves.toBeNull();
      });
    });
  });

  // A look-up's outcome comes for a record gone meanwhile (its wallet removed): nothing is brought back, which would
  // list without its wallet, network or kind.
  it("brings back no record whose look-up's outcome comes after it went", async () => {
    const hash = "7".repeat(64);
    await seedTxMeta(hash, { walletId: "acct0" });
    const lookup = Promise.withResolvers();
    mocks.classifyTxPresence.mockImplementationOnce(() => lookup.promise);
    const lookingUp = sendBackgroundMessage({ type: "DUSK_UI_RECHECK_TX", hash });
    await vi.waitFor(() => expect(mocks.classifyTxPresence).toHaveBeenCalled());
    const { forgetWalletTxs } = await import("../shared/txStore.js");
    await forgetWalletTxs("acct0");

    lookup.resolve({ state: "executed_success", tx: { id: hash } });
    await expect(lookingUp).resolves.toMatchObject({ result: { status: "executed" } });
    await expect(getTxMeta(hash)).resolves.toBeNull();
  });

  it("brings back no record a watcher's late DUSK_TX_UNKNOWN comes for", async () => {
    const hash = "6".repeat(64);
    mocks.classifyTxPresence.mockResolvedValueOnce({ state: "not_found" });
    await expect(sendEngineEvent({ type: "DUSK_TX_UNKNOWN", hash, ok: true, reason: "watcher_timeout" })).resolves.toEqual({ ok: true });
    await waitForStatus(hash, "unknown");
    await expect(getTxMeta(hash)).resolves.toBeNull();
  });

  // Personal Send starts the watcher in engine/methods.js before sendCommands.js
  // calls putTxMeta; an early authoritative DUSK_TX_EXECUTED failure must preserve
  // its error, block height, and shielded reservationStatus: "spent" even when
  // putTxMeta lands mid-way through the watcher's node reconciliation lookup.
  it("preserves early DUSK_TX_EXECUTED failure evidence and shielded spent reservation when putTxMeta lands mid-reconcile", async () => {
    const hash = "5".repeat(64);
    let releaseLookup;
    mocks.classifyTxPresence.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseLookup = () => resolve({
          state: "executed_failed",
          error: "OutOfGas",
          tx: { id: hash, blockHeight: "42" },
        });
      })
    );
    const pendingEvent = sendEngineEvent({
      type: "DUSK_TX_EXECUTED",
      hash,
      ok: false,
      error: "OutOfGas",
      blockHeight: "42",
    });
    await vi.waitFor(() => expect(releaseLookup).toBeTypeOf("function"));

    const { putTxMeta } = await import("../shared/txStore.js");
    await putTxMeta(hash, {
      walletId: "acct0",
      origin: "Wallet",
      nodeUrl: "https://testnet.nodes.dusk.network",
      status: "submitted",
      privacy: "shielded",
      pendingNullifiers: ["n1"],
      reservationStatus: "pending",
      submittedAt: Date.now(),
    });
    releaseLookup();
    await expect(pendingEvent).resolves.toEqual({ ok: true });
    await waitForStatus(hash, "failed");
    await expect(getTxMeta(hash)).resolves.toMatchObject({
      status: "failed",
      error: "OutOfGas",
      blockHeight: "42",
      reservationStatus: "spent",
      reservationUpdatedAt: expect.any(Number),
    });
  });

  it("does not let DUSK_TX_UNKNOWN overwrite recoveryReason while a pre-propagate send is in flight", async () => {
    const hash = "4".repeat(64);
    const { markPrePropagateInFlight, putTxMeta } = await import("../shared/txStore.js");
    await putTxMeta(hash, {
      walletId: "acct0",
      origin: "https://dapp.example",
      nodeUrl: "https://testnet.nodes.dusk.network",
      status: "unknown",
      recoveryReason: "handover_unclear",
      submittedAt: Date.now(),
    }, { attemptId: "att-1" });
    mocks.classifyTxPresence.mockResolvedValueOnce({ state: "not_found" });
    const end = markPrePropagateInFlight(hash);
    try {
      await expect(
        sendEngineEvent({ type: "DUSK_TX_UNKNOWN", hash, reason: "watcher_unavailable" })
      ).resolves.toEqual({ ok: true });
      await expect(getTxMeta(hash)).resolves.toMatchObject({
        status: "unknown",
        recoveryReason: "handover_unclear",
        prePropagateAttemptId: "att-1",
      });
    } finally {
      end();
    }
  });
});
