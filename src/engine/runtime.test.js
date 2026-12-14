import { describe, expect, it, vi } from "vitest";

import { callEngine } from "./methods.js";
import { toBytes } from "../shared/bytes.js";

const mocks = vi.hoisted(() => ({
  addListener: vi.fn(),
  runtimeSendMessage: vi.fn(async () => undefined),
  sendTransaction: vi.fn(async () => ({ hash: "0xsent" })),
  waitTxExecuted: vi.fn(async () => ({ payload: {} })),
  lookupPrimaryName: vi.fn(async () => "alice.dusk"),
  lookupRecipientName: vi.fn(async () => "carol.dusk"),
  unlocked: true,
}));

vi.mock("../platform/extensionApi.js", () => ({
  getExtensionApi: () => ({ runtime: { onMessage: { addListener: mocks.addListener } } }),
  runtimeSendMessage: mocks.runtimeSendMessage,
}));

vi.mock("../shared/walletEngine.js", async (importOriginal) => ({
  ...(await importOriginal()),
  encodeDrc20Input: vi.fn(async () => new Uint8Array([0, 255])),
  encodeDrc721Input: vi.fn(async () => new Uint8Array([0, 255])),
  preloadProtocolDriver: vi.fn(async () => undefined),
  isUnlocked: vi.fn(() => mocks.unlocked),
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

function engineCall(method, params) {
  return new Promise((resolve) => {
    listener({ type: "DUSK_ENGINE_CALL", id: method, method, params }, null, resolve);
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
