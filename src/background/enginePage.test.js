import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runtimeSendMessage: vi.fn(),
  tabsCreate: vi.fn(async () => ({ id: 7 })),
  tabsGet: vi.fn(async () => ({ id: 7 })),
  tabsQuery: vi.fn(async () => []),
  onRemoved: vi.fn(),
  pingError: "",
  session: new Map(),
  // The engine pages open, by tab: each answers a ping asked of its own tab alone, and runs only the calls bound
  // to it (engine/runtime.js).
  engines: new Map(),
  ran: [],
}));

vi.mock("../shared/settings.js", () => ({
  getSettings: vi.fn(async () => ({ nodeUrl: "https://testnet.nodes.dusk.network" })),
}));

vi.mock("../platform/extensionApi.js", () => ({
  getExtensionApi: () => ({
    tabs: {
      hide: vi.fn(),
      onRemoved: { addListener: mocks.onRemoved },
    },
    storage: {
      session: {
        get: vi.fn(async (key) => ({ [key]: mocks.session.get(key) })),
        set: vi.fn(async (obj) => {
          for (const [k, v] of Object.entries(obj)) mocks.session.set(k, v);
        }),
        remove: vi.fn(async (key) => {
          mocks.session.delete(key);
        }),
      },
    },
  }),
  runtimeGetURL: (path) => `moz-extension://wallet/${path}`,
  runtimeSendMessage: mocks.runtimeSendMessage,
  tabsCreate: mocks.tabsCreate,
  tabsGet: mocks.tabsGet,
  tabsHide: vi.fn(async () => {}),
  tabsQuery: mocks.tabsQuery,
}));

describe("Firefox engine page", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.pingError = "";
    mocks.session.clear();
    mocks.engines = new Map([[7, "engine-7"]]);
    mocks.ran = [];
    mocks.tabsQuery.mockResolvedValue([]);
    mocks.tabsGet.mockResolvedValue({ id: 7 });
    mocks.runtimeSendMessage.mockImplementation(async (message) => {
      if (message.type === "DUSK_ENGINE_PING") {
        const engineInstanceId = mocks.engines.get(message.tabId);
        return engineInstanceId ? { ok: true, ready: false, error: mocks.pingError, engineInstanceId, tabId: message.tabId } : undefined;
      }
      if (message.type !== "DUSK_ENGINE_CALL") return undefined;
      // Every engine page hears the call go by; the one it's bound to runs it.
      const [tabId] = [...mocks.engines].find(([, id]) => id === message.engineInstanceId) ?? [];
      if (tabId === undefined) return undefined;
      mocks.ran.push([tabId, message.method]);
      if (message.method === "engine_status") {
        return { result: { isUnlocked: true, accounts: ["acct0"] } };
      }
      if (message.method === "engine_lock") return { result: true };
      return { result: true };
    });
  });

  it("keeps status and lock available when protocol preload hangs or fails", async () => {
    const page = await import("./enginePage.js");

    await expect(page.getEngineStatusStrict()).resolves.toMatchObject({
      isUnlocked: true,
      accounts: ["acct0"],
    });

    page.handleEngineReady({
      type: "DUSK_ENGINE_READY",
      ok: false,
      error: "protocol preload failed",
      engineInstanceId: "engine-7",
    }, { tab: { id: 7 } });

    await expect(page.engineCall("engine_lock")).resolves.toBe(true);
    await expect(page.engineCall("engine_config", {})).rejects.toThrow("protocol preload failed");
  });

  it("recovers an existing engine tab's preload error from ping", async () => {
    mocks.tabsQuery.mockResolvedValue([{ id: 7 }]);
    mocks.pingError = "protocol preload failed";
    const page = await import("./enginePage.js");

    await expect(page.engineCall("engine_config", {})).rejects.toThrow("protocol preload failed");
    await expect(page.getEngineStatusStrict()).resolves.toMatchObject({
      isUnlocked: true,
      accounts: ["acct0"],
    });
    await expect(page.engineCall("engine_lock")).resolves.toBe(true);
  });

  // A second engine.html tab (restored with the session, or opened by hand) hears every call go by: only the engine in
  // the tab the wallet runs in runs one, so a site's send is never run, nor answered for, by two engines.
  it("binds the calls to the engine in its own tab, never another engine.html tab's, whatever that one says", async () => {
    mocks.engines.set(8, "engine-8");
    mocks.tabsQuery.mockResolvedValue([{ id: 7 }, { id: 8 }]);
    const page = await import("./enginePage.js");

    await expect(page.engineCall("engine_lock")).resolves.toBe(true);
    expect(page.currentEngineInstanceId()).toBe("engine-7");
    expect(mocks.runtimeSendMessage).toHaveBeenCalledWith({ type: "DUSK_ENGINE_PING", tabId: 7 });
    expect(mocks.runtimeSendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "DUSK_ENGINE_PING", tabId: 8 }));

    // The other tab's word that it loaded is a copy's.
    page.handleEngineReady({ type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "engine-8" }, { tab: { id: 8 } });
    page.handleEngineReady({ type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "engine-8" });
    expect(page.currentEngineInstanceId()).toBe("engine-7");
    page.handleEngineReady({ type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "engine-7" }, { tab: { id: 7 } });

    await expect(page.engineCall("dusk_sendTransaction", { kind: "transfer" })).resolves.toBe(true);
    expect(mocks.ran).toEqual([[7, "engine_lock"], [7, "dusk_sendTransaction"]]);
    expect(mocks.runtimeSendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "DUSK_ENGINE_CALL", method: "dusk_sendTransaction", engineInstanceId: "engine-7" })
    );
  });

  it("learns its engine again as the engine's page loads anew in its tab, or the tab closes", async () => {
    mocks.tabsQuery.mockResolvedValue([{ id: 7 }]);
    const page = await import("./enginePage.js");
    await expect(page.engineCall("engine_lock")).resolves.toBe(true);
    expect(page.currentEngineInstanceId()).toBe("engine-7");

    // Reloaded in its tab: a new engine there.
    mocks.engines.set(7, "engine-7b");
    page.handleEngineReady({ type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "engine-7b" }, { tab: { id: 7 } });
    expect(page.currentEngineInstanceId()).toBe("engine-7b");
    await expect(page.engineCall("engine_lock")).resolves.toBe(true);

    // Its tab closed, another engine.html tab is the one found next.
    const [[closed]] = mocks.onRemoved.mock.calls;
    mocks.engines.delete(7);
    mocks.engines.set(8, "engine-8");
    mocks.tabsQuery.mockResolvedValue([{ id: 8 }]);
    mocks.tabsGet.mockRejectedValue(new Error("No tab with id: 7"));
    closed(7);
    expect(page.currentEngineInstanceId()).toBeNull();
    await expect(page.engineCall("engine_lock")).resolves.toBe(true);
    expect(page.currentEngineInstanceId()).toBe("engine-8");
    expect(mocks.ran).toEqual([[7, "engine_lock"], [7, "engine_lock"], [8, "engine_lock"]]);
  });

  it("rebinds to the session-remembered engine tab after a background restart even when tab order flips", async () => {
    mocks.engines = new Map([[7, "engine-7"], [8, "engine-8"]]);
    mocks.tabsQuery.mockResolvedValue([{ id: 7 }, { id: 8 }]);
    const first = await import("./enginePage.js");
    await expect(first.engineCall("engine_status")).resolves.toMatchObject({ isUnlocked: true });
    expect(first.currentEngineInstanceId()).toBe("engine-7");

    // Simulate background suspension/restart where tabs.query returns tab 8 first.
    vi.resetModules();
    mocks.tabsQuery.mockResolvedValue([{ id: 8 }, { id: 7 }]);
    const restarted = await import("./enginePage.js");
    await expect(restarted.engineCall("engine_status")).resolves.toMatchObject({ isUnlocked: true });
    expect(restarted.currentEngineInstanceId()).toBe("engine-7");
  });
});
