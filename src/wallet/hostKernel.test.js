import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryStorage } from "../shared/fixtures/memoryStorage.js";
import { getTxMeta } from "../shared/txStore.js";
import { handleHostCommand, isHostCommand } from "./hostKernel.js";
import { waitingEngine } from "./sendCommands.js";
import { WALLET_COMMANDS } from "./walletCommands.js";

describe("hostKernel and recovery invariants", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ...WALLET_COMMANDS.map(type => [type, "directory", undefined]),
    ["DUSK_UI_UNLOCK", "lifecycle", undefined],
    ["DUSK_UI_LOCK", "lifecycle", false],
    ["DUSK_UI_RESET_WALLET", "lifecycle", undefined],
    ["DUSK_UI_CREATE_WALLET", "lifecycle", undefined],
    ["DUSK_UI_RESTORE_WALLET", "lifecycle", undefined],
  ])("runs %s in scope %s under port.lifecycle with timeout=%s", async (type, scope, expectedTimeout) => {
    expect(isHostCommand(type)).toBe(true);
    const sentinel = Symbol(type);
    const lifecycle = vi.fn((_fn, opts) => {
      expect(opts?.timeout).toBe(expectedTimeout);
      return sentinel;
    });
    const host = {
      [scope]: {
        lifecycle,
        getEngineStatus: () => { throw new Error("ran outside lifecycle lock"); },
        lockWallet: () => { throw new Error("ran outside lifecycle lock"); },
        install: () => { throw new Error("ran outside lifecycle lock"); },
      },
    };
    expect(handleHostCommand({ type }, host)).toBe(sentinel);
    expect(lifecycle).toHaveBeenCalledOnce();
  });

  it("snapshots ownership before probing the node in DUSK_UI_SET_NODE_URL", async () => {
    const order = [];
    const probe = Promise.withResolvers();
    vi.stubGlobal("fetch", vi.fn(() => {
      order.push("probe");
      return probe.promise;
    }));
    const changed = vi.fn();
    const ownerWrite = vi.fn(() => {
      order.push("snapshot");
      return async () => {
        order.push("commit");
        throw new Error("lost ownership");
      };
    });
    const run = handleHostCommand(
      { type: "DUSK_UI_SET_NODE_URL", nodeUrl: "https://custom-node.example" },
      { network: { ownerWrite, changed } }
    );
    await vi.waitFor(() => expect(order).toContain("probe"));
    expect(order).toEqual(["snapshot", "probe"]);
    probe.resolve(new Response('{"chain_id":2}'));
    await expect(run).rejects.toThrow("lost ownership");
    expect(changed).not.toHaveBeenCalled();
  });

  it("does not publish DUSK_UI_RECHECK_TX events when the owner fence drops", async () => {
    const publish = vi.fn();
    const res = await handleHostCommand(
      { type: "DUSK_UI_RECHECK_TX", hash: "aa".repeat(32) },
      { read: { fence: () => () => false, publish } }
    );
    expect(res).toMatchObject({ ok: true });
    expect(publish).not.toHaveBeenCalled();
  });

  it("enforces recovery ownership and owner fence in waitingEngine.follow", async () => {
    const hash = "bb".repeat(32);
    const record = {
      walletId: "acct0", nodeUrl: "https://testnet.nodes.dusk.network",
      privacy: "public", to: "acct1", lux: "10", memo: "", profileIndex: 0, at: 1,
    };
    const found = vi.fn();
    // No owner session -> refuses write and skips follow notification.
    const noOwner = waitingEngine(vi.fn(), { recovery: () => null, found });
    await expect(noOwner.follow({ record, hash, session: "s1" })).resolves.toBe(false);
    expect(await getTxMeta(hash)).toBeNull();
    expect(found).not.toHaveBeenCalled();

    // Dropped owner fence -> putTxMeta aborts write and skips follow notification.
    const dropped = waitingEngine(vi.fn(), { recovery: () => ({ fence: () => false }), found });
    await expect(dropped.follow({ record, hash, session: "s1" })).resolves.toBe(false);
    expect(await getTxMeta(hash)).toBeNull();
    expect(found).not.toHaveBeenCalled();

    // Live owner fence -> writes tx meta and notifies found with fence.
    const liveFence = () => true;
    const live = waitingEngine(vi.fn(), { recovery: () => ({ fence: liveFence }), found });
    await expect(live.follow({ record, hash, session: "s1" })).resolves.toBe(true);
    expect(await getTxMeta(hash)).toMatchObject({ walletId: "acct0" });
    expect(found).toHaveBeenCalledWith(hash, liveFence);
  });
});
