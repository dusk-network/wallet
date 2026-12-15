import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runtimeSendMessage: vi.fn(),
  settings: null,
}));

vi.mock("../shared/settings.js", () => ({
  getSettings: vi.fn(async () => mocks.settings),
}));

vi.mock("../platform/extensionApi.js", () => ({
  runtimeSendMessage: mocks.runtimeSendMessage,
}));

import { createEngineBridge } from "./engineBridge.js";
import {
  IDEMPOTENT_ENGINE_METHODS,
  NON_RETRYABLE_ENGINE_METHODS,
  canAutoRetryEngineMethod,
} from "../shared/engineMethodPolicy.js";

describe("engine bridge", () => {
  beforeEach(() => {
    mocks.settings = {
      nodeUrl: "https://testnet.nodes.dusk.network",
      proverUrl: "https://testnet.provers.dusk.network",
      archiverUrl: "https://testnet.nodes.dusk.network",
      accountCount: 2,
      selectedAccountIndex: 0,
    };
    mocks.runtimeSendMessage.mockReset();
  });

  it("starts the host and caches engine configuration", async () => {
    const ensureHost = vi.fn(async () => 1);
    mocks.runtimeSendMessage.mockResolvedValue({ result: true });
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });

    await bridge.ensureEngineConfigured();
    await bridge.ensureEngineConfigured();

    expect(ensureHost).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeSendMessage).toHaveBeenCalledTimes(1);
    expect(mocks.runtimeSendMessage.mock.calls[0][0]).toMatchObject({
      type: "DUSK_ENGINE_CALL",
      method: "engine_config",
      params: mocks.settings,
    });
  });

  it("hands the engine the node's chain ID, and again once a status check reads one it couldn't before", async () => {
    mocks.runtimeSendMessage.mockResolvedValue({ result: true });
    const bridge = createEngineBridge({ ensureHost: async () => 1, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });
    mocks.settings = { ...mocks.settings, nodeUrl: "https://my-node.example", chainId: null };

    await bridge.ensureEngineConfigured();
    mocks.settings = { ...mocks.settings, chainId: 2 };
    await bridge.ensureEngineConfigured();
    await bridge.ensureEngineConfigured();

    expect(mocks.runtimeSendMessage.mock.calls.map(([message]) => message.params.chainId)).toEqual([null, 2]);
  });

  it("retries configuration after a failed delivery", async () => {
    const ensureHost = vi.fn(async () => 1);
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });
    mocks.runtimeSendMessage
      .mockRejectedValueOnce(new Error("configuration rejected"))
      .mockResolvedValueOnce({ result: true });

    await expect(bridge.ensureEngineConfigured()).rejects.toThrow("configuration rejected");
    await expect(bridge.ensureEngineConfigured()).resolves.toBeUndefined();

    expect(ensureHost).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeSendMessage).toHaveBeenCalledTimes(2);
  });

  it("resends unchanged configuration when the engine host changes", async () => {
    let hostGeneration = 1;
    const ensureHost = vi.fn(async () => hostGeneration);
    mocks.runtimeSendMessage.mockResolvedValue({ result: true });
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });

    await bridge.ensureEngineConfigured();
    hostGeneration += 1;
    await bridge.ensureEngineConfigured();

    expect(ensureHost).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeSendMessage).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeSendMessage.mock.calls[1][0]).toMatchObject({
      method: "engine_config",
      params: mocks.settings,
    });
  });

  it("reconfigures a replaced host before dispatching an engine operation", async () => {
    let hostGeneration = 1;
    const ensureHost = vi.fn(async () => hostGeneration);
    mocks.runtimeSendMessage.mockResolvedValue({ result: true });
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });

    await bridge.ensureEngineConfigured();
    hostGeneration += 1;
    await bridge.engineCall("engine_unlock", { mnemonic: "test mnemonic" });

    expect(mocks.runtimeSendMessage.mock.calls.map(([message]) => message.method)).toEqual([
      "engine_config",
      "engine_config",
      "engine_unlock",
    ]);
  });

  it("retries allowlisted idempotent calls and fails closed on non-retryable or unknown methods", async () => {
    const bridge = createEngineBridge({ ensureHost: async () => {}, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });
    for (const method of ["engine_status", "engine_lock", "dusk_getPublicBalance"]) {
      mocks.runtimeSendMessage.mockReset();
      mocks.runtimeSendMessage
        .mockRejectedValueOnce(new Error("Receiving end does not exist"))
        .mockResolvedValueOnce({ result: "ready" });
      await expect(bridge.engineCall(method)).resolves.toBe("ready");
      expect(mocks.runtimeSendMessage).toHaveBeenCalledTimes(2);
    }

    for (const method of [...NON_RETRYABLE_ENGINE_METHODS, "engine_futureMutation", "", null]) {
      mocks.runtimeSendMessage.mockReset();
      mocks.runtimeSendMessage.mockRejectedValue(new Error("Receiving end does not exist"));
      await expect(bridge.engineCall(method)).rejects.toThrow("Receiving end does not exist");
      expect(mocks.runtimeSendMessage).toHaveBeenCalledTimes(1);
    }
  });

  it("reconfigures a replacement engine and returns its updated hostGeneration across idempotent retries", async () => {
    let instance = "engine-old";
    let generation = 1;
    const ensureHost = vi.fn(async () => {
      if (!instance) {
        instance = "engine-new";
        generation = 2;
      }
      return generation;
    });
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => instance, noResponseMessage: "No engine" });
    mocks.runtimeSendMessage.mockResolvedValueOnce({ result: true });
    await bridge.ensureEngineConfigured();

    mocks.runtimeSendMessage.mockReset();
    mocks.runtimeSendMessage
      .mockImplementationOnce(async () => {
        instance = null;
        throw new Error("The message port closed");
      })
      .mockResolvedValueOnce({ result: true }) // engine_config on engine-new
      .mockResolvedValueOnce({ result: { average: 1n } }); // retried dusk_estimateGas

    await expect(bridge.engineCall("dusk_estimateGas")).resolves.toEqual({ average: 1n });
    expect(mocks.runtimeSendMessage.mock.calls.map(([m]) => [m.method, m.engineInstanceId])).toEqual([
      ["dusk_estimateGas", "engine-old"],
      ["engine_config", "engine-new"],
      ["dusk_estimateGas", "engine-new"],
    ]);

    mocks.runtimeSendMessage.mockReset();
    mocks.runtimeSendMessage
      .mockImplementationOnce(async () => {
        instance = null;
        generation = 3;
        throw new Error("The message port closed");
      })
      .mockResolvedValueOnce({ result: true }) // engine_config on generation 3
      .mockResolvedValueOnce({ result: { isUnlocked: false } }); // retried engine_status
    ensureHost.mockImplementation(async () => {
      if (!instance) instance = "engine-gen3";
      return generation;
    });

    await expect(bridge.getEngineStatusStrict()).resolves.toMatchObject({ isUnlocked: false, hostGeneration: 3 });
  });

  it("classifies every method in src/engine/methods.js without importing engine code into policy", async () => {
    const policySource = await readFile(path.resolve(process.cwd(), "src/shared/engineMethodPolicy.js"), "utf8");
    expect(policySource).not.toMatch(/^\s*import\s/m);

    const methodsSource = await readFile(path.resolve(process.cwd(), "src/engine/methods.js"), "utf8");
    const block = methodsSource.match(/const methods = \{([\s\S]*?)\n\};/)?.[1] ?? "";
    const declared = [...block.matchAll(/^\s{2}([a-zA-Z0-9_]+):/gm)].map((m) => m[1]).sort();

    const idempotent = new Set(IDEMPOTENT_ENGINE_METHODS);
    const nonRetryable = new Set(NON_RETRYABLE_ENGINE_METHODS);
    for (const m of idempotent) expect(nonRetryable.has(m)).toBe(false);
    expect([...idempotent, ...nonRetryable].sort()).toEqual(declared);
    expect(canAutoRetryEngineMethod("dusk_rebroadcastTx")).toBe(false);
    expect(canAutoRetryEngineMethod("dusk_cancelSend")).toBe(false);
    expect(canAutoRetryEngineMethod("engine_addWallet")).toBe(false);
    expect(canAutoRetryEngineMethod("engine_removeWallet")).toBe(false);
  });

  it("normalizes engine status, preserves unlock/host generations, and falls back to locked", async () => {
    const bridge = createEngineBridge({ ensureHost: async () => 3, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });
    mocks.runtimeSendMessage.mockResolvedValueOnce({
      result: {
        isUnlocked: 1,
        accounts: ["account"],
        addresses: ["address"],
        selectedAccountIndex: "1",
        walletKey: "w2",
        wallets: [{ key: "w1", n: 1 }, { key: "w2", n: 2 }],
        unlockGeneration: 7,
      },
    });

    await expect(bridge.getEngineStatus()).resolves.toEqual({
      isUnlocked: true,
      accounts: ["account"],
      addresses: ["address"],
      selectedAccountIndex: 1,
      walletKey: "w2",
      wallets: [{ key: "w1", n: 1 }, { key: "w2", n: 2 }],
      unlockGeneration: 7,
      hostGeneration: 3,
    });

    mocks.runtimeSendMessage.mockRejectedValueOnce(new Error("offline"));
    await expect(bridge.getEngineStatus()).resolves.toEqual({
      isUnlocked: false,
      accounts: [],
      addresses: [],
      selectedAccountIndex: 0,
      walletKey: "",
      wallets: [],
    });

    mocks.runtimeSendMessage.mockRejectedValueOnce(new Error("offline"));
    await expect(bridge.getEngineStatusStrict()).rejects.toThrow("offline");
  });

  // Another copy of the engine's page (a second engine tab on Firefox, offscreen.html opened in a tab) hears each call
  // go by: each is bound to the one engine the host bound, as it is when the call goes, and no other runs it.
  it("binds each call to the engine the host bound, as it is when the call goes", async () => {
    let bound = "engine-1";
    const ensureHost = vi.fn(async () => {
      bound = ensureHost.mock.calls.length > 2 ? "engine-2" : bound;
      return 1;
    });
    mocks.runtimeSendMessage.mockResolvedValue({ result: true });
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => bound, noResponseMessage: "No engine" });

    await bridge.engineCall("engine_status");
    await bridge.engineCall("dusk_sendTransaction", { kind: "transfer" });
    await bridge.engineCall("dusk_sendTransaction", { kind: "transfer" });

    expect(mocks.runtimeSendMessage.mock.calls.map(([message]) => [message.method, message.engineInstanceId])).toEqual([
      ["engine_status", "engine-1"],
      ["dusk_sendTransaction", "engine-1"],
      ["dusk_sendTransaction", "engine-2"],
    ]);
  });

  it("tells the host which method needs transport", async () => {
    const ensureHost = vi.fn(async () => 1);
    mocks.runtimeSendMessage.mockResolvedValue({ result: true });
    const bridge = createEngineBridge({ ensureHost, engineInstanceId: () => "engine-1", noResponseMessage: "No engine" });

    await bridge.engineCall("engine_lock");

    expect(ensureHost).toHaveBeenCalledWith("engine_lock");
  });
});
