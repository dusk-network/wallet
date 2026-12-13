import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const INPAGE_SOURCE = readFileSync(resolve(import.meta.dirname, "./inpage.js"), "utf8");

function loadInpage() {
  const listeners = new Map();
  const posted = [];
  let announced = null;

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const win = {
    location: { origin: "https://dapp.example" },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      if (event?.type === "dusk:announceProvider") announced = event.detail;
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin });
    },
  };

  const sandbox = {
    window: win,
    CustomEvent: FakeCustomEvent,
    crypto: globalThis.crypto,
    console,
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    ArrayBuffer,
    Uint8Array,
    Object,
    Reflect,
    Error,
    String,
    Boolean,
    Number,
  };

  vm.runInNewContext(INPAGE_SOURCE, sandbox);

  const deliverMessage = (data) => {
    for (const fn of [...(listeners.get("message") ?? [])]) {
      fn({ source: win, data });
    }
  };

  return {
    win,
    posted,
    provider: announced?.provider,
    info: announced?.info,
    deliverMessage,
  };
}

describe("inpage provider atomic state and expected forwarding", () => {
  afterEach(() => {
    // isolated VM per test
  });

  it("applies DUSK_PROVIDER_STATE atomically and emits events with consistent state", () => {
    const { provider, deliverMessage } = loadInpage();
    expect(provider).toBeTruthy();

    const observed = [];
    const snap = (event) => ({
      event,
      isAuthorized: provider.isAuthorized,
      chainId: provider.chainId,
      node: provider.node,
      profiles: provider.profiles,
    });
    provider.on("chainChanged", () => observed.push(snap("chainChanged")));
    provider.on("duskNodeChanged", () => observed.push(snap("duskNodeChanged")));
    provider.on("profilesChanged", () => observed.push(snap("profilesChanged")));
    provider.on("connect", () => observed.push(snap("connect")));

    const p0 = { profileId: "account:0:acct0", account: "acct0" };
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p0],
      },
    });

    expect(observed.map((x) => x.event)).toEqual([
      "chainChanged",
      "duskNodeChanged",
      "profilesChanged",
      "connect",
    ]);
    // Every single listener must see the complete applied snapshot, never half-updated state.
    for (const entry of observed) {
      expect(entry.isAuthorized).toBe(true);
      expect(entry.chainId).toBe("dusk:2");
      expect(entry.node).toEqual({
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
      });
      expect(entry.profiles).toEqual([p0]);
    }
  });

  it("hydrates full response.state before resolving RPC and emits diff cleanly", async () => {
    const { provider, posted, deliverMessage } = loadInpage();
    const events = [];
    provider.on("chainChanged", (c) => events.push(["chainChanged", c]));
    provider.on("duskNodeChanged", (n) => events.push(["duskNodeChanged", n]));
    provider.on("profilesChanged", (p) => events.push(["profilesChanged", p]));
    provider.on("connect", (d) => events.push(["connect", d]));

    const reqPromise = provider.request({ method: "dusk_profiles" });
    const rpcMsg = posted.find((m) => m.data.type === "DUSK_RPC_REQUEST");
    expect(rpcMsg).toBeTruthy();

    const p0 = { profileId: "account:0:acct0", account: "acct0" };
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: rpcMsg.data.id,
      response: {
        result: [p0],
        state: {
          isConnected: true,
          chainId: "dusk:2",
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          profiles: [p0],
        },
      },
    });

    const res = await reqPromise;
    expect(res).toEqual([p0]);
    expect(provider.isAuthorized).toBe(true);
    expect(provider.chainId).toBe("dusk:2");
    expect(provider.node).toEqual({
      chainId: "dusk:2",
      nodeUrl: "https://testnet.nodes.dusk.network",
      networkName: "Testnet",
    });
    expect(events.map((e) => e[0])).toEqual([
      "chainChanged",
      "duskNodeChanged",
      "profilesChanged",
      "connect",
    ]);
  });

  it("does not clear state when dusk_disconnect resolves to false", async () => {
    const { provider, posted, deliverMessage } = loadInpage();
    const p0 = { profileId: "account:0:acct0", account: "acct0" };
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p0],
      },
    });

    const disconnected = [];
    provider.on("disconnect", (d) => disconnected.push(d));

    const reqPromise = provider.request({ method: "dusk_disconnect" });
    const rpcMsg = posted.filter((m) => m.data.type === "DUSK_RPC_REQUEST").at(-1);
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: rpcMsg.data.id,
      response: { result: false },
    });

    await expect(reqPromise).resolves.toBe(false);
    expect(provider.isAuthorized).toBe(true);
    expect(provider.profiles).toEqual([p0]);
    expect(disconnected).toEqual([]);
  });

  it("forwards plain request.expected and rejects non-plain request.expected", async () => {
    const { provider, posted, deliverMessage } = loadInpage();

    class CustomExpected {
      constructor() {
        this.chainId = "dusk:2";
      }
    }
    await expect(
      provider.request({ method: "dusk_signMessage", params: { message: "hi" }, expected: new CustomExpected() })
    ).rejects.toMatchObject({ code: -32602 });

    const reqPromise = provider.request({
      method: "dusk_signMessage",
      params: { message: "hi" },
      expected: { chainId: "dusk:2", account: "acct0" },
    });
    const rpcMsg = posted.filter((m) => m.data.type === "DUSK_RPC_REQUEST").at(-1);
    expect(rpcMsg.data.request).toEqual({
      method: "dusk_signMessage",
      params: { message: "hi" },
      expected: { chainId: "dusk:2", account: "acct0" },
    });

    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: rpcMsg.data.id,
      response: { result: { ok: true } },
    });
    await expect(reqPromise).resolves.toEqual({ ok: true });
  });

  it("clears stale provider.node before emitting individual chainChanged events", () => {
    const { provider, deliverMessage } = loadInpage();
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [{ profileId: "account:0:acct0", account: "acct0" }],
      },
    });
    expect(provider.node?.chainId).toBe("dusk:2");

    let seenNodeDuringChainChanged = "not-called";
    provider.on("chainChanged", (nextChain) => {
      expect(nextChain).toBe("dusk:1");
      seenNodeDuringChainChanged = provider.node;
    });

    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_EVENT",
      name: "chainChanged",
      data: "dusk:1",
    });

    expect(seenNodeDuringChainChanged).toBeNull();
    expect(provider.chainId).toBe("dusk:1");
    expect(provider.node).toBeNull();
  });

  it("ignores delayed dusk_chainId and dusk_profiles (with response.state) after a newer network push", async () => {
    const { provider, posted, deliverMessage } = loadInpage();
    const p0 = { profileId: "account:0:acct0", account: "acct0" };
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p0],
      },
    });

    const chainPromise = provider.request({ method: "dusk_chainId" });
    const profilesPromise = provider.request({ method: "dusk_profiles" });
    const reqs = posted.filter((m) => m.data.type === "DUSK_RPC_REQUEST");
    const chainReq = reqs.find((m) => m.data.request.method === "dusk_chainId");
    const profilesReq = reqs.find((m) => m.data.request.method === "dusk_profiles");

    // Wallet switches from dusk:2 to dusk:1 while both read RPCs are still in flight.
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_EVENT",
      name: "chainChanged",
      data: "dusk:1",
    });
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_EVENT",
      name: "duskNodeChanged",
      data: { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network", networkName: "Mainnet" },
    });

    const staleEvents = [];
    provider.on("chainChanged", (c) => staleEvents.push(["chainChanged", c]));
    provider.on("duskNodeChanged", (n) => staleEvents.push(["duskNodeChanged", n]));
    provider.on("profilesChanged", (p) => staleEvents.push(["profilesChanged", p]));

    // Delayed dusk_chainId reply from dusk:2 arrives after switch.
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: chainReq.data.id,
      response: { result: "dusk:2" },
    });
    await expect(chainPromise).resolves.toBe("dusk:2");
    expect(provider.chainId).toBe("dusk:1");
    expect(provider.node).toEqual({
      chainId: "dusk:1",
      nodeUrl: "https://nodes.dusk.network",
      networkName: "Mainnet",
    });

    // Delayed dusk_profiles reply carrying old dusk:2 response.state arrives after switch.
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: profilesReq.data.id,
      response: {
        result: [p0],
        state: {
          isConnected: true,
          chainId: "dusk:2",
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          profiles: [p0],
        },
      },
    });
    await expect(profilesPromise).resolves.toEqual([p0]);
    expect(provider.chainId).toBe("dusk:1");
    expect(provider.node).toEqual({
      chainId: "dusk:1",
      nodeUrl: "https://nodes.dusk.network",
      networkName: "Mainnet",
    });
    expect(staleEvents).toEqual([]);
  });

  it("still hydrates cold-start dusk_profiles response.state when concurrent dusk_chainId replies first", async () => {
    const { provider, posted, deliverMessage } = loadInpage();
    const p0 = { profileId: "account:0:acct0", account: "acct0" };

    const chainPromise = provider.request({ method: "dusk_chainId" });
    const profilesPromise = provider.request({ method: "dusk_profiles" });
    const reqs = posted.filter((m) => m.data.type === "DUSK_RPC_REQUEST");
    const chainReq = reqs.find((m) => m.data.request.method === "dusk_chainId");
    const profilesReq = reqs.find((m) => m.data.request.method === "dusk_profiles");

    // dusk_chainId finishes first, then dusk_profiles brings the full atomic response.state.
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: chainReq.data.id,
      response: { result: "dusk:2" },
    });
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: profilesReq.data.id,
      response: {
        result: [p0],
        state: {
          isConnected: true,
          chainId: "dusk:2",
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          profiles: [p0],
        },
      },
    });

    await expect(chainPromise).resolves.toBe("dusk:2");
    await expect(profilesPromise).resolves.toEqual([p0]);
    expect(provider.isAuthorized).toBe(true);
    expect(provider.chainId).toBe("dusk:2");
    expect(provider.node).toEqual({
      chainId: "dusk:2",
      nodeUrl: "https://testnet.nodes.dusk.network",
      networkName: "Testnet",
    });
    expect(provider.profiles).toEqual([p0]);
  });

  it("ignores delayed dusk_profiles response.state after dusk_disconnect confirms true", async () => {
    const { provider, posted, deliverMessage } = loadInpage();
    const p0 = { profileId: "account:0:acct0", account: "acct0" };
    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p0],
      },
    });

    const profilesPromise = provider.request({ method: "dusk_profiles" });
    const discPromise = provider.request({ method: "dusk_disconnect" });
    const reqs = posted.filter((m) => m.data.type === "DUSK_RPC_REQUEST");
    const profilesReq = reqs.find((m) => m.data.request.method === "dusk_profiles");
    const discReq = reqs.find((m) => m.data.request.method === "dusk_disconnect");

    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: discReq.data.id,
      response: { result: true },
    });
    await expect(discPromise).resolves.toBe(true);
    expect(provider.isAuthorized).toBe(false);

    deliverMessage({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: profilesReq.data.id,
      response: {
        result: [p0],
        state: {
          isConnected: true,
          chainId: "dusk:2",
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          profiles: [p0],
        },
      },
    });
    await expect(profilesPromise).resolves.toEqual([p0]);
    expect(provider.isAuthorized).toBe(false);
    expect(provider.profiles).toEqual([]);
    expect(provider.chainId).toBeNull();
    expect(provider.node).toBeNull();
  });
});
