import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runtimeSendMessage: vi.fn(),
  offscreenCreateDocument: vi.fn(async () => {}),
  runtimeGetContexts: vi.fn(async () => []),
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

  it("wakes an in-flight bind immediately on DUSK_ENGINE_READY and ignores tab clients in clients.matchAll fallback", async () => {
    mocks.runtimeGetContexts.mockRejectedValue(new Error("getContexts unsupported"));
    const prevClients = globalThis.clients;
    globalThis.clients = {
      matchAll: vi.fn(async () => [
        { url: "chrome-extension://wallet/offscreen.html", frameType: "top-level" },
      ]),
    };
    mocks.offscreenCreateDocument.mockImplementation(async () => {
      globalThis.clients.matchAll.mockResolvedValue([
        { url: "chrome-extension://wallet/offscreen.html", frameType: "top-level" },
        { url: "chrome-extension://wallet/offscreen.html", frameType: "none" },
      ]);
    });
    // First ping hangs until READY arrives.
    mocks.runtimeSendMessage.mockImplementation((message) => {
      if (message.type === "DUSK_ENGINE_PING") return new Promise(() => {});
      if (message.type === "DUSK_ENGINE_CALL") {
        mocks.ran.push([message.engineInstanceId, message.method]);
        return Promise.resolve({ result: true });
      }
      return Promise.resolve(undefined);
    });

    try {
      const host = await import("./offscreen.js");
      const pending = host.engineCall("engine_status");
      await vi.waitFor(() => expect(mocks.offscreenCreateDocument).toHaveBeenCalledTimes(1));
      host.handleEngineReady(
        { type: "DUSK_ENGINE_READY", ok: true, engineInstanceId: "offscreen-fast" },
        { url: "chrome-extension://wallet/offscreen.html" }
      );
      await expect(pending).resolves.toBe(true);
      expect(host.currentEngineInstanceId()).toBe("offscreen-fast");
      expect(mocks.ran).toEqual([["offscreen-fast", "engine_status"]]);
    } finally {
      globalThis.clients = prevClients;
    }
  });
});
