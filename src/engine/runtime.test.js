import { describe, expect, it, vi } from "vitest";

import { callEngine } from "./methods.js";
import { toBytes } from "../shared/bytes.js";

const mocks = vi.hoisted(() => ({
  addListener: vi.fn(),
  runtimeSendMessage: vi.fn(async () => undefined),
  // Chrome's offscreen document has no tabs API, so no tab of its own.
  tabsGetCurrent: vi.fn(async () => undefined),
  sendTransaction: vi.fn(async () => ({ hash: "0xsent" })),
  waitTxExecuted: vi.fn(async () => ({ payload: {} })),
  lookupPrimaryName: vi.fn(async () => "alice.dusk"),
  lookupRecipientName: vi.fn(async () => "carol.dusk"),
  lock: vi.fn(),
  unlocked: true,
}));

vi.mock("../platform/extensionApi.js", () => ({
  getExtensionApi: () => ({ runtime: { onMessage: { addListener: mocks.addListener } } }),
  runtimeSendMessage: mocks.runtimeSendMessage,
  tabsGetCurrent: mocks.tabsGetCurrent,
}));

vi.mock("../shared/walletEngine.js", async (importOriginal) => ({
  ...(await importOriginal()),
  encodeDrc20Input: vi.fn(async () => new Uint8Array([0, 255])),
  encodeDrc721Input: vi.fn(async () => new Uint8Array([0, 255])),
  preloadProtocolDriver: vi.fn(async () => undefined),
  isUnlocked: vi.fn(() => mocks.unlocked),
  lock: mocks.lock,
  getAccounts: vi.fn(() => ["own0", "own1"]),
  sendTransaction: mocks.sendTransaction,
  waitTxExecuted: mocks.waitTxExecuted,
  waitTxRemoved: vi.fn(() => new Promise(() => {})),
  startShieldedSync: vi.fn(async () => undefined),
  walletIdOf: vi.fn(async (mnemonic) => {
    if (mnemonic !== "phrase") throw new Error("That isn't a valid recovery phrase.");
    return "acct0";
  }),
}));

vi.mock("../shared/duskNames.js", async (importOriginal) => ({
  ...(await importOriginal()),
  lookupPrimaryName: mocks.lookupPrimaryName,
  lookupRecipientName: mocks.lookupRecipientName,
}));

await import("./runtime.js");
const listener = mocks.addListener.mock.calls[0][0];
// Its word that it loaded, with the ID the background binds its calls to.
await vi.waitFor(() => expect(mocks.runtimeSendMessage.mock.calls.some(([message]) => message?.type === "DUSK_ENGINE_READY")).toBe(true));
const [ready] = mocks.runtimeSendMessage.mock.calls.find(([message]) => message?.type === "DUSK_ENGINE_READY");

// An engine page's answer to a ping, if it gives one: an engine that stays silent never does.
function ping(engine, message) {
  return new Promise((resolve) => {
    expect(engine(message, null, resolve)).toBe(true);
    setTimeout(() => resolve("silent"), 20);
  });
}

const { engineInstanceId } = await ping(listener, { type: "DUSK_ENGINE_PING", tabId: null });

function engineCall(method, params) {
  return new Promise((resolve) => {
    listener({ type: "DUSK_ENGINE_CALL", id: method, engineInstanceId, method, params }, null, resolve);
  });
}

describe("who the engine answers", () => {
  it.each(["local", "connect", "unknown"])("does not expose engine unlock to %s", async host => {
    await expect(callEngine(host, "engine_unlock", { wallets: [] })).rejects.toMatchObject({ code: -32601 });
  });

  it.each([undefined, []])("refuses an empty wallet set from the background (%j)", async wallets => {
    await expect(engineCall("engine_unlock", { wallets })).resolves.toMatchObject({ error: { code: -32602, message: "wallets are required" } });
  });

  it.each(["engine_unlock", "engine_contactsOpen", "dusk_resendSend", "dusk_getAddresses", "constructor"])(
    "keeps %s out of the popup engine surface", async method => {
      await expect(callEngine("connect", method)).rejects.toMatchObject({ code: -32601 });
    }
  );

  it("answers the background alone: never a call from a tab, as a page's content script's", async () => {
    mocks.sendTransaction.mockClear();
    const answered = vi.fn();
    const kept = listener({ type: "DUSK_ENGINE_CALL", id: "x", method: "dusk_sendTransaction", params: {} }, { tab: { id: 7 }, url: "https://dapp.example/" }, answered);
    expect(kept).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve));
    expect(answered).not.toHaveBeenCalled();
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
    await expect(engineCall("engine_status")).resolves.toMatchObject({ result: { isUnlocked: true } });
  });
});

describe("engine byte responses", () => {
  it.each(["dusk_encodeDrc20Input", "dusk_encodeDrc721Input"])(
    "serializes %s before extension messaging",
    async (method) => {
      const response = JSON.parse(JSON.stringify(await engineCall(method)));

      expect(response.result).toBe("0x00ff");
      expect(toBytes(response.result)).toEqual(new Uint8Array([0, 255]));
    }
  );
});

describe("engine name checks", () => {
  const nodeUrl = "https://testnet.nodes.dusk.network";

  it("checks the .dusk names of the wallet's own accounts only, through the wallet's node", async () => {
    mocks.lookupPrimaryName.mockClear();
    await expect(
      engineCall("engine_checkNames", { nodeUrl, accounts: ["own1", "someone-else", "own0"] })
    ).resolves.toEqual({ id: "engine_checkNames", result: true });
    expect(mocks.lookupPrimaryName.mock.calls).toEqual([
      ["own1", { nodeUrl }],
      ["own0", { nodeUrl }],
    ]);
  });

  it("checks nothing while locked", async () => {
    mocks.lookupPrimaryName.mockClear();
    mocks.unlocked = false;
    try {
      await expect(engineCall("engine_checkNames", { nodeUrl, accounts: ["own0"] })).resolves.toEqual({
        id: "engine_checkNames",
        result: true,
      });
      expect(mocks.lookupPrimaryName).not.toHaveBeenCalled();
    } finally {
      mocks.unlocked = true;
    }
  });

  it("looks up the name of a site request's recipient through the approval's node", async () => {
    await expect(engineCall("engine_recipientName", { nodeUrl, recipient: "someone" })).resolves.toEqual({
      id: "engine_recipientName",
      result: "carol.dusk",
    });
    expect(mocks.lookupRecipientName).toHaveBeenCalledWith("someone", { nodeUrl });
    expect(mocks.lookupPrimaryName).not.toHaveBeenCalledWith("someone", expect.anything());
  });
});

describe("a restore's wallet", () => {
  it("is named from its phrase, and a phrase that isn't one says so", async () => {
    await expect(engineCall("engine_walletId", { mnemonic: "phrase" })).resolves.toEqual({ id: "engine_walletId", result: "acct0" });
    await expect(engineCall("engine_walletId", { mnemonic: "words" })).resolves.toMatchObject({ error: { message: "That isn't a valid recovery phrase." } });
  });
});

describe("the contacts' key", () => {
  it("opens and seals contacts here, and nothing while the wallet is locked", async () => {
    for (const [method, params] of [
      ["engine_contactsOpen", { records: {} }],
      ["engine_contactsSeal", { text: "{}" }],
    ]) {
      await expect(engineCall(method, params)).resolves.toMatchObject({ id: method, error: { message: "Wallet locked" } });
    }
  });
});

describe("a send's watcher", () => {
  it("keeps the nonce and normalized pending nullifiers on the wire, but not a malformed epoch", async () => {
    const watch = vi.fn();
    mocks.sendTransaction.mockResolvedValueOnce({ hash: "shielded", nonce: 0n, nullifiers: ["AA", new Uint8Array([0, 255])] });
    await expect(callEngine("extension", "dusk_sendTransaction", { txEpoch: "4" }, watch)).resolves.toEqual({
      hash: "shielded", nonce: "0", nullifiers: ["aa", "00ff"],
    });
    expect(watch).toHaveBeenCalledWith("shielded", undefined);
    expect(mocks.sendTransaction).toHaveBeenLastCalledWith({});
  });

  it.each([
    ["passes on the block its transaction went through in, as the node's event says it", { block_height: 4_700_000, gas_spent: 2_000_000, err: null }, { blockHeight: "4700000" }],
    ["hands the send's store count back with its events, and not to the send", {}, {}],
  ])("%s", async (_scenario, payload, expected) => {
    mocks.runtimeSendMessage.mockClear();
    mocks.waitTxExecuted.mockResolvedValueOnce({ payload });
    const response = await engineCall("dusk_sendTransaction", { kind: "transfer", amount: "1", txEpoch: 4 });
    expect(response.result).toEqual({ hash: "0xsent" });
    expect(mocks.sendTransaction).toHaveBeenLastCalledWith({ kind: "transfer", amount: "1" });
    await vi.waitFor(() =>
      expect(mocks.runtimeSendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "DUSK_TX_EXECUTED", hash: "0xsent", epoch: 4, ...expected }))
    );
  });
});

// The background keeps a site's send before it's handed to the node (rpc.js): a function can't cross extension
// messaging, so its call carries a one-off ID, and the engine asks the background by it, waiting for its word.
describe("a site's send, kept by the background before it's handed over", () => {
  const SIGNED = { hash: "ab".repeat(32), hex: "c0ffee", nonce: "5", account: "own0", profileIndex: 0 };

  async function hookOf(params) {
    let given = null;
    mocks.sendTransaction.mockImplementationOnce(async (p) => {
      given = p;
      return { hash: SIGNED.hash };
    });
    await expect(engineCall("dusk_sendTransaction", params)).resolves.toMatchObject({ result: { hash: SIGNED.hash } });
    return given;
  }

  it("hands the engine a hook for the call's ID, the ID and the store count kept out of the send", async () => {
    const given = await hookOf({ kind: "transfer", amount: "1", txEpoch: 4, _prePropagateId: "call-1" });
    expect(Object.keys(given).sort()).toEqual(["_onBeforePropagate", "amount", "kind"]);
    expect(given._onBeforePropagate).toBeTypeOf("function");

    mocks.runtimeSendMessage.mockClear();
    mocks.runtimeSendMessage.mockResolvedValueOnce({ ok: true });
    await expect(given._onBeforePropagate(SIGNED)).resolves.toBeUndefined();
    // Asked as the engine the call was bound to: an ask from another is refused.
    expect(mocks.runtimeSendMessage).toHaveBeenCalledWith({ type: "DUSK_ENGINE_PRE_PROPAGATE", id: "call-1", engineInstanceId, ...SIGNED });
  });

  it.each([
    ["refuses it", { ok: false }],
    ["says nothing", undefined],
    ["answers with an error, as for a page that isn't the wallet's", { error: { message: "Only the wallet can do that" } }],
    ["answers truthy but not ok: true", { ok: "yes" }],
  ])("lets nothing be handed over where the background %s", async (_scenario, answer) => {
    const given = await hookOf({ kind: "transfer", _prePropagateId: "call-2" });
    mocks.runtimeSendMessage.mockResolvedValueOnce(answer);
    await expect(given._onBeforePropagate(SIGNED)).rejects.toThrow("Not kept");
  });

  it("lets nothing be handed over where the background can't be reached", async () => {
    const given = await hookOf({ kind: "transfer", _prePropagateId: "call-3" });
    mocks.runtimeSendMessage.mockRejectedValueOnce(new Error("Could not establish connection. Receiving end does not exist."));
    await expect(given._onBeforePropagate(SIGNED)).rejects.toThrow("Receiving end does not exist");
  });

  it("hands no hook to a call that carries no ID, as the wallet's own Send's", async () => {
    const given = await hookOf({ kind: "transfer", sendId: "send-1", txEpoch: 4 });
    expect(given).toEqual({ kind: "transfer", sendId: "send-1" });
  });
});

// The background binds each call to one engine (engineBridge.js): another copy of its page (a second engine tab on
// Firefox, offscreen.html opened in a tab) hears every call go by, but runs none, nor answers for the engine that does,
// so a site's send is never run twice nor its outcome said by the engine that didn't run it.
describe("an engine page and a copy of it", () => {
  it("says its ID as it loads and to a ping asked of its own tab, and the copy says its own, to its own tab's alone", async () => {
    expect(engineInstanceId).toEqual(expect.any(String));
    expect(ready).toEqual({ type: "DUSK_ENGINE_READY", ok: true, error: "", engineInstanceId });
    await expect(ping(listener, { type: "DUSK_ENGINE_PING", tabId: null })).resolves.toEqual({ ok: true, ready: true, error: "", engineInstanceId, tabId: null });

    const { copy } = await copyInTab(9);
    await expect(ping(copy, { type: "DUSK_ENGINE_PING", tabId: null })).resolves.toBe("silent");
    await expect(ping(listener, { type: "DUSK_ENGINE_PING", tabId: 9 })).resolves.toBe("silent");
    const theCopys = await ping(copy, { type: "DUSK_ENGINE_PING", tabId: 9 });
    expect(theCopys).toMatchObject({ ok: true, tabId: 9, engineInstanceId: expect.any(String) });
    expect(theCopys.engineInstanceId).not.toBe(engineInstanceId);
  });

  it("runs a call bound to it alone, the copy silent; one bound to no engine, or another, runs nowhere", async () => {
    const { copy } = await copyInTab(9);
    mocks.sendTransaction.mockClear();
    const call = (id) => ({ type: "DUSK_ENGINE_CALL", id: "send", engineInstanceId: id, method: "dusk_sendTransaction", params: { kind: "transfer" } });
    const heard = (engine, message) => new Promise((resolve) => {
      const kept = engine(message, null, resolve);
      if (kept !== true) resolve({ silent: kept });
    });

    // As the bus has it: both hear the call, the bound one answers.
    const [bound, copysAnswer] = await Promise.all([heard(listener, call(engineInstanceId)), heard(copy, call(engineInstanceId))]);
    expect(bound).toMatchObject({ id: "send", result: { hash: "0xsent" } });
    expect(copysAnswer).toEqual({ silent: undefined });
    expect(mocks.sendTransaction).toHaveBeenCalledTimes(1);

    for (const id of [undefined, "", "made-up"]) {
      await expect(heard(listener, call(id))).resolves.toEqual({ silent: undefined });
      await expect(heard(copy, call(id))).resolves.toEqual({ silent: undefined });
    }
    expect(mocks.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("locks every surviving engine copy silently when engine_lock targets another instance", async () => {
    const { copy } = await copyInTab(9);
    mocks.lock.mockClear();
    const lockMsg = { type: "DUSK_ENGINE_CALL", id: "lock-1", engineInstanceId, method: "engine_lock", params: {} };
    const heard = (engine, message) => new Promise((resolve) => {
      const kept = engine(message, null, resolve);
      if (kept !== true) resolve({ silent: kept });
    });

    const [bound, copysAnswer] = await Promise.all([heard(listener, lockMsg), heard(copy, lockMsg)]);
    expect(bound).toEqual({ id: "lock-1", result: true });
    expect(copysAnswer).toEqual({ silent: undefined });
    await vi.waitFor(() => expect(mocks.lock).toHaveBeenCalledTimes(2));
  });
});

// The same page loaded again, in tab `tabId`, as a second engine.
async function copyInTab(tabId) {
  const before = mocks.addListener.mock.calls.length;
  mocks.tabsGetCurrent.mockResolvedValueOnce({ id: tabId });
  vi.resetModules();
  await import("./runtime.js");
  return { copy: mocks.addListener.mock.calls[before][0] };
}
