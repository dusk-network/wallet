import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runtimeSendMessage: vi.fn(),
  offscreenCreateDocument: vi.fn(async () => {}),
  runtimeGetContexts: vi.fn(async () => []),
  tabsQuery: vi.fn(async () => []),
  // The engine pages open, by tab (null: the offscreen document): each answers a ping asked of its own tab alone, and
  // runs only the calls bound to it (engine/runtime.js).
  engines: new Map(),
  ran: [],
}));

vi.mock("../shared/settings.js", () => ({
  getSettings: vi.fn(async () => ({ nodeUrl: "https://testnet.nodes.dusk.network" })),
}));

vi.mock("../platform/extensionApi.js", () => ({
  getExtensionApi: () => ({ offscreen: { createDocument: mocks.offscreenCreateDocument } }),
  offscreenCreateDocument: mocks.offscreenCreateDocument,
  runtimeGetContexts: mocks.runtimeGetContexts,
  runtimeGetURL: (path) => `chrome-extension://wallet/${path}`,
  runtimeSendMessage: mocks.runtimeSendMessage,
  tabsQuery: mocks.tabsQuery,
}));

// Chrome's offscreen document: one at most, but offscreen.html can also be opened in a tab, where it loads an engine of
// its own that hears every call go by.
describe("Chrome offscreen engine", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.engines = new Map([[null, "offscreen-1"], [5, "copy-in-tab"]]);
    mocks.ran = [];
    mocks.runtimeGetContexts.mockResolvedValue([]);
    mocks.tabsQuery.mockResolvedValue([]);
    mocks.offscreenCreateDocument.mockImplementation(async () => {
      mocks.runtimeGetContexts.mockResolvedValue([{ contextType: "OFFSCREEN_DOCUMENT" }]);
    });
    mocks.runtimeSendMessage.mockImplementation(async (message) => {
      if (message.type === "DUSK_ENGINE_PING") {
        const tabId = message.tabId ?? null;
        const engineInstanceId = mocks.engines.get(tabId);
        return engineInstanceId ? { ok: true, ready: true, error: "", engineInstanceId, tabId } : undefined;
      }
      if (message.type !== "DUSK_ENGINE_CALL") return undefined;
      const [tabId] = [...mocks.engines].find(([, id]) => id === message.engineInstanceId) ?? [];
      if (tabId === undefined) return undefined;
      mocks.ran.push([tabId, message.method]);
      return { result: true };
    });
  });

  it("binds the calls to the offscreen document's engine, never a copy of its page in a tab", async () => {
    const host = await import("./offscreen.js");

    await expect(host.engineCall("dusk_sendTransaction", { kind: "transfer" })).resolves.toBe(true);
    expect(mocks.offscreenCreateDocument).toHaveBeenCalledTimes(1);
    expect(host.currentEngineInstanceId()).toBe("offscreen-1");
    expect(mocks.runtimeSendMessage).toHaveBeenCalledWith({ type: "DUSK_ENGINE_PING", tabId: null });

    // The copy's word that it loaded isn't the offscreen document's.
    host.handleEngineReady({ type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "copy-in-tab" }, { tab: { id: 5 } });
    expect(host.currentEngineInstanceId()).toBe("offscreen-1");
    await expect(host.engineCall("dusk_sendTransaction", { kind: "transfer" })).resolves.toBe(true);

    expect(mocks.ran).toEqual([[null, "dusk_sendTransaction"], [null, "dusk_sendTransaction"]]);
  });

  it("learns its engine again as the offscreen document loads anew, or is made again", async () => {
    const host = await import("./offscreen.js");
    await expect(host.engineCall("engine_lock")).resolves.toBe(true);

    mocks.engines.set(null, "offscreen-2");
    host.handleEngineReady({ type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "offscreen-2" }, { url: "chrome-extension://wallet/offscreen.html" });
    expect(host.currentEngineInstanceId()).toBe("offscreen-2");
    await expect(host.engineCall("engine_lock")).resolves.toBe(true);

    // Gone, and made again: its engine asked for its ID before any call goes.
    mocks.runtimeGetContexts.mockResolvedValue([]);
    mocks.engines.set(null, "offscreen-3");
    await expect(host.engineCall("engine_lock")).resolves.toBe(true);
    expect(mocks.offscreenCreateDocument).toHaveBeenCalledTimes(2);
    expect(host.currentEngineInstanceId()).toBe("offscreen-3");

    expect(mocks.ran).toEqual([[null, "engine_lock"], [null, "engine_lock"], [null, "engine_lock"]]);
    expect(mocks.runtimeSendMessage.mock.calls.filter(([m]) => m.type === "DUSK_ENGINE_CALL").map(([m]) => m.engineInstanceId))
      .toEqual(["offscreen-1", "offscreen-2", "offscreen-3"]);
  });

  it("recognizes real Chromium top-level offscreen documents and distinguishes open offscreen.html tabs in fallback mode", async () => {
    mocks.runtimeGetContexts.mockRejectedValue(new Error("getContexts unsupported"));
    const prevClients = globalThis.clients;
    const offscreenUrl = "chrome-extension://wallet/offscreen.html";
    // Start with only an open browser tab at offscreen.html (Chromium reports frameType "top-level").
    globalThis.clients = {
      matchAll: vi.fn(async () => [{ url: offscreenUrl, frameType: "top-level" }]),
    };
    mocks.tabsQuery.mockResolvedValue([{ id: 5, url: offscreenUrl }]);
    let created = 0;
    mocks.offscreenCreateDocument.mockImplementation(async () => {
      created += 1;
      if (created > 1) throw new Error("Only a single offscreen document may be created.");
      // Chromium also reports frameType "top-level" for the real offscreen document.
      globalThis.clients.matchAll.mockResolvedValue([
        { url: offscreenUrl, frameType: "top-level" },
        { url: offscreenUrl, frameType: "top-level" },
      ]);
    });

    try {
      const host = await import("./offscreen.js");
      await expect(host.engineCall("engine_status")).resolves.toBe(true);
      await expect(host.engineCall("engine_status")).resolves.toBe(true);
      expect(mocks.offscreenCreateDocument).toHaveBeenCalledTimes(1);
      expect(host.currentEngineInstanceId()).toBe("offscreen-1");
    } finally {
      globalThis.clients = prevClients;
    }
  });

  it("recovers cleanly if createDocument reports an offscreen document already exists", async () => {
    mocks.offscreenCreateDocument.mockRejectedValueOnce(new Error("Only a single offscreen document may be created."));
    const host = await import("./offscreen.js");
    await expect(host.engineCall("engine_status")).resolves.toBe(true);
    expect(host.currentEngineInstanceId()).toBe("offscreen-1");
  });

  it("wakes immediately on DUSK_ENGINE_READY, preserves READY during createDocument, and enforces the 3s bind deadline", async () => {
    vi.useFakeTimers();
    try {
      // 1. READY arriving while createDocument is still pending is not cleared after createDocument resolves.
      let releaseCreate;
      mocks.offscreenCreateDocument.mockImplementationOnce(
        () => new Promise((resolve) => { releaseCreate = resolve; })
      );
      const pingSeen = vi.fn();
      mocks.runtimeSendMessage.mockImplementation((message) => {
        if (message.type === "DUSK_ENGINE_PING") {
          pingSeen();
          return new Promise(() => {});
        }
        if (message.type === "DUSK_ENGINE_CALL") {
          mocks.ran.push([message.engineInstanceId, message.method]);
          return Promise.resolve({ result: true });
        }
        return Promise.resolve(undefined);
      });

      const host1 = await import("./offscreen.js");
      const firstCall = host1.engineCall("engine_status");
      await vi.waitFor(() => expect(releaseCreate).toBeTypeOf("function"));
      host1.handleEngineReady(
        { type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "ready-during-create" },
        { url: "chrome-extension://wallet/offscreen.html" }
      );
      mocks.runtimeGetContexts.mockResolvedValue([{ contextType: "OFFSCREEN_DOCUMENT" }]);
      releaseCreate();
      await expect(firstCall).resolves.toBe(true);
      expect(host1.currentEngineInstanceId()).toBe("ready-during-create");
      expect(pingSeen).not.toHaveBeenCalled();

      // 2. Hanging ping wakes immediately (0ms advanced) when DUSK_ENGINE_READY arrives.
      vi.resetModules();
      mocks.runtimeGetContexts.mockResolvedValue([{ contextType: "OFFSCREEN_DOCUMENT" }]);
      const host2 = await import("./offscreen.js");
      const secondCall = host2.engineCall("engine_status");
      await vi.waitFor(() => expect(pingSeen).toHaveBeenCalledTimes(1));
      host2.handleEngineReady(
        { type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "ready-wakes-bind" },
        { url: "chrome-extension://wallet/offscreen.html" }
      );
      await expect(secondCall).resolves.toBe(true);
      expect(host2.currentEngineInstanceId()).toBe("ready-wakes-bind");

      // 3. Unresponsive offscreen document rejects at the 3s total deadline (not ~42s).
      vi.resetModules();
      mocks.runtimeGetContexts.mockResolvedValue([{ contextType: "OFFSCREEN_DOCUMENT" }]);
      const host3 = await import("./offscreen.js");
      const thirdCall = host3.engineCall("engine_status");
      const rejected = expect(thirdCall).rejects.toThrow("Offscreen engine did not start in time");
      await vi.advanceTimersByTimeAsync(3_100);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
});
