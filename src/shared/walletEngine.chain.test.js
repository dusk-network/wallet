import { memoryStorage } from "./fixtures/memoryStorage.js";
import "fake-indexeddb/auto";

import { AccountSyncer, AddressSyncer, Bookkeeper, useAsProtocolDriver } from "@dusk/w3sper";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeNode, installWalletCore, moonlightChainId } from "./fixtures/fakeNode.js";

// The chain ID on everything the wallet signs, with the real engine, w3sper's
// real builders and the real wallet core. The node here is the one thing that
// isn't real, and it's the one being tested against: it may say anything.

// The core shared by these tests takes its time on a busy machine, and a test
// given up on would go on to unload it under the next.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const HOSTILE = "https://hostile-node.example";
const TESTNET = "https://testnet.nodes.dusk.network";
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const GAS = { limit: "100000000", price: "1" };
const CONTRACT = `0x${"ab".repeat(32)}`;

// The core's calls that sign: public ones run; shielded ones need real notes,
// so they stop there and a test reads what they were given.
const signs = (member) => /^(moonlight|phoenix)/.test(member);
const SHIELDED = /^phoenix/;

let engine;
let settings;
let networkStatus;
let calls;
let node;

// A node added as Settings adds it: the chain ID read once and kept with it,
// the engine configured from what's kept.
async function addNode(nodeUrl, says = null) {
  node = fakeNode(nodeUrl);
  node.says = says;
  vi.stubGlobal("fetch", node.fetch);
  const chainId = await networkStatus.chainIdForChoice(nodeUrl);
  const kept = await settings.setSettings({ nodeUrl, chainId });
  engine.configure({ nodeUrl: kept.nodeUrl, proverUrl: kept.proverUrl, archiverUrl: kept.archiverUrl, chainId: kept.chainId });
  return kept;
}

async function unlockOn(nodeUrl, chainId) {
  await addNode(nodeUrl, chainId);
  await engine.unlockWithMnemonic(MNEMONIC);
}

// The shielded note a shielded spend finds, and the tree it stops short of reading.
async function holdNote(nodeUrl) {
  const store = await import("./shieldedStore.js");
  await store.putNotesMap(nodeUrl, engine.getAccounts()[0], 0, new Map([[new Uint8Array(32).fill(7), new Uint8Array(632)]]));
  vi.spyOn(Bookkeeper.prototype, "pick").mockResolvedValue(new Map([[new Uint8Array(32).fill(7), new Uint8Array(632)]]));
  vi.spyOn(AddressSyncer.prototype, "openings").mockResolvedValue([new ArrayBuffer(8)]);
  vi.spyOn(AddressSyncer.prototype, "root", "get").mockReturnValue(Promise.resolve(new ArrayBuffer(32)));
}

// Every kind of transaction the wallet builds, as its screens and sites send it.
const KINDS = {
  "a public transfer": () => ({ kind: "transfer", privacy: "public", to: engine.getAccounts()[1], amount: "1000", gas: GAS }),
  "a public contract call, as Sozu's and a token's": () => ({ kind: "contract_call", privacy: "public", contractId: CONTRACT, fnName: "sozu_stake", fnArgs: "0x00", gas: GAS }),
  "a shield": () => ({ kind: "shield", amount: "1000", gas: GAS }),
  "a stake": () => ({ kind: "stake", amount: "1000000000000", ownerProfileIndex: 0, gas: GAS }),
  "a top-up": () => ((node.stake = { value: 10n ** 12n }), { kind: "stake", amount: "1000", gas: GAS }),
  "an unstake": () => ((node.stake = { value: 10n ** 12n }), { kind: "unstake", gas: GAS }),
  "a reward's withdrawal": () => ((node.stake = { value: 10n ** 12n, reward: 5000n }), { kind: "withdraw_reward", gas: GAS }),
  "a shielded transfer": () => ({ kind: "transfer", privacy: "shielded", to: engine.getAddresses()[1], amount: "1000", gas: GAS }),
  "a shielded contract call": () => ({ kind: "contract_call", privacy: "shielded", contractId: CONTRACT, fnName: "call", fnArgs: "0x00", gas: GAS }),
  "an unshield": () => ({ kind: "unshield", amount: "1000", gas: GAS }),
  "a stake paid from shielded": () => ({ kind: "stake", privacy: "shielded", amount: "1000000000000", ownerProfileIndex: 0, gas: GAS }),
};

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("localStorage", memoryStorage());
  calls = installWalletCore({ decline: (member) => (SHIELDED.test(member) ? 1 : null) });
  node = fakeNode(HOSTILE);
  vi.stubGlobal("fetch", node.fetch);
  vi.spyOn(AccountSyncer.prototype, "stakeKeys").mockImplementation(async () => [{ owner: { Account: engine.getAccounts()[0] } }]);
  settings = await import("./settings.js");
  networkStatus = await import("./networkStatus.js");
  engine = await import("./walletEngine.js");
});

afterEach(async () => {
  engine?.lock?.();
  (await engine.ensureNetwork().catch(() => null))?.disconnect?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a node that changes its answer between its label and a signature", () => {
  it("answers Testnet when it's added, Mainnet when signing, and gets no signature that works on Mainnet", async () => {
    const { networkNameFromNodeUrl } = await import("./network.js");
    const added = await addNode(HOSTILE, 2);
    expect(added.chainId).toBe(2);
    expect(networkNameFromNodeUrl(HOSTILE)).toBe("Custom");
    await engine.unlockWithMnemonic(MNEMONIC);

    node.says = 1;
    await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow(
      "hostile-node.example now says it's on Mainnet (chain 1), not Testnet (chain 2). Nothing was signed, because a signature here could count on the other network."
    );
    expect(node.signed).toEqual([]);
    expect(calls.map((c) => c.member).filter(signs)).toEqual([]);
  });

  it("signs for the chain it was added with when it says the right thing to the wallet's question and asks for another", async () => {
    await addNode(HOSTILE, 2);
    // Testnet to everyone who asks twice, then Mainnet: w3sper's own read would come last.
    node.says = (asked) => (asked <= 2 ? 2 : 1);
    await engine.unlockWithMnemonic(MNEMONIC);
    await engine.sendTransaction(KINDS["a public transfer"]());
    expect(node.signed.length).toBeGreaterThan(0);
    for (const signed of node.signed) expect(moonlightChainId(signed)).toBe(2);
  });

  it("stays fixed through a status check that hears another chain, and a switch away and back", async () => {
    await addNode(HOSTILE, 2);
    node.says = 1;
    await networkStatus.checkAllEndpoints({ nodeUrl: HOSTILE, proverUrl: HOSTILE, archiverUrl: HOSTILE });
    expect((await settings.getSettings()).chainId).toBe(2);

    await settings.setSettings({ nodeUrl: TESTNET, chainId: 2 });
    expect(await settings.setSettings({ nodeUrl: HOSTILE, chainId: null })).toMatchObject({ chainId: 2 });
    await expect(networkStatus.chainIdForChoice(HOSTILE)).rejects.toThrow("now says it's on Mainnet (chain 1), not Testnet (chain 2). To use it anyway, save it in Settings.");
    // Saving it knowingly fixes what it says now.
    await expect(networkStatus.chainIdForChoice(HOSTILE, { accept: 1 })).resolves.toBe(1);
  });

  it("refuses a custom node whose chain ID was never read, rather than take its word as it signs", async () => {
    await addNode(HOSTILE);
    node.says = 1;
    await engine.unlockWithMnemonic(MNEMONIC);
    await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow(
      "The wallet couldn't read which network hostile-node.example is on, so nothing was signed. Try again in a moment."
    );
    expect(node.signed).toEqual([]);
  });
});

describe("a send that fails, and whether it went out", () => {
  it("says nothing went out when the node can't be reached before it's signed, as with no signal", async () => {
    await unlockOn(TESTNET);
    node.drops = /\/account$/;
    const error = await engine.sendTransaction(KINDS["a public transfer"]()).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.data).toMatchObject({ sent: false });
    expect(node.signed).toEqual([]);
  });

  it("says it may have gone, with its ID to look it up by, when its hand-over gets no answer", async () => {
    await unlockOn(TESTNET);
    node.drops = /\/propagate$/;
    const error = await engine.sendTransaction(KINDS["a public transfer"]()).catch((e) => e);
    expect(error.data).toMatchObject({ sent: "unknown", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // Checked by the node before the hand-over, which got no answer.
    expect(node.signed).toHaveLength(1);
  });

  // Astra's: a node that checked it, then turned its hand-over down, didn't take it. Rusk 1.7.3's own
  // refusal (map_check_tx_error, behind HTTP 400): {"error":"Invalid input: Tx <id> not accepted: <why>"}.
  it("says nothing went out when the node turns the hand-over down in Rusk's own refusal, after checking it", async () => {
    await unlockOn(TESTNET);
    node.refuses = JSON.stringify({ error: `Invalid input: Tx ${"4f".repeat(32)} not accepted: gas price lower than minimum 1` });
    node.refusesAt = /\/propagate$/;
    const error = await engine.sendTransaction(KINDS["a public transfer"]()).catch((e) => e);
    expect(error.data.sent).toBe(false);
    expect(error.message).toBe("The node refused it: the network fee is too low. Raise it under Custom fee.");
    // Checked, then handed over and refused.
    expect(node.signed).toHaveLength(2);
  });

  // Astra's: a gateway in front of the node answers in JSON too, after the hand-over went through it.
  it("says it may have gone, with its ID, when what answers the hand-over is anything but the node's refusal, JSON or not", async () => {
    await unlockOn(TESTNET);
    node.refusesAt = /\/propagate$/;
    for (const answer of [JSON.stringify({ error: "Gateway Timeout" }), "Invalid nonce", JSON.stringify({ error: "Internal server error" })]) {
      node.refuses = answer;
      const error = await engine.sendTransaction(KINDS["a public transfer"]()).catch((e) => e);
      expect(error.data).toMatchObject({ sent: "unknown", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(error.message).toBe("The node gave no clear answer, so this may still go through. Check Activity before sending again.");
    }
  });

  it("says nothing of it for a send that went", async () => {
    await unlockOn(TESTNET);
    const sent = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(sent.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the network's gas price", () => {
  const summary = {
    version: 1, tip_height: "6073000", admission_height: "6073001", eligible_count: 999, queued_count: 500,
    eligible_gas: "2999999999", eligible_bytes: 1048319,
    limits: { block_gas: "3000000000", block_transactions: 1000, block_bytes: 1048320, min_gas_price: "2" },
    gas_price: { min: "2", median: "15", p50: "15", p75: "16", p90: "18", max: "25", average: "14" },
  };

  it("quotes the fee summary across extension messaging and counts eligible bytes, gas and transactions", async () => {
    const { defaultGasPriceOf, gasStatsRead } = await import("./txDefaults.js");
    await unlockOn(TESTNET);
    await engine.ensureNetwork();
    const requests = [];
    let body;
    vi.stubGlobal("fetch", async (input, init) => {
      requests.push([String(input), init.method, init.body]);
      return Response.json(body);
    });
    for (const [changes, price, busy, minimum = 2n] of [
      [{ limits: { ...summary.limits, min_gas_price: "18446744073709551615" }, gas_price: null }, 5n, true, 1n],
      [{ limits: { ...summary.limits, min_gas_price: "5" } }, 5n, false, 5n],
      [{}, 2n, false], [{ eligible_count: 1001 }, 5n, true], [{ eligible_bytes: 1048320 }, 5n, true],
      [{ eligible_gas: "900000000" }, 2n, false], [{ eligible_gas: "10000000000" }, 5n, true],
      [{ eligible_gas: "3000000000" }, 5n, true], [{ gas_price: null }, 2n, false],
    ]) {
      body = { ...summary, ...changes };
      const stats = JSON.parse(JSON.stringify(await engine.getCachedGasPrice({ forceRefresh: true })));
      expect(stats.summary.eligibleGas).toBe(body.eligible_gas);
      expect(gasStatsRead(stats)).toBe(true);
      expect(defaultGasPriceOf(stats)).toEqual({ busy, price, minimum, ceiling: 5n, median: body.gas_price ? 15n : null });
      expect(await engine.getCachedGasPrice()).toEqual(stats);
      expect(requests.splice(0)).toEqual([[`${TESTNET}/on/node/fee-summary`, "POST", undefined]]);
    }
  });

  it("discards malformed summaries and keeps the last valid quote on failure", async () => {
    await unlockOn(TESTNET);
    await engine.ensureNetwork();
    for (const changes of [{ version: 2 }, { eligible_bytes: "10" }, { eligible_gas: 42 }, { gas_price: { median: "400" } },
      { eligible_gas: "000010" }, { limits: { ...summary.limits, block_gas: "0" } },
      { limits: { ...summary.limits, block_bytes: 0 } }, { limits: { ...summary.limits, block_transactions: 0 } },
      { queued_count: -1 }, { limits: { ...summary.limits, block_bytes: 2 ** 53 } }]) {
      vi.stubGlobal("fetch", async () => Response.json({ ...summary, ...changes }));
      expect(await engine.getCachedGasPrice({ forceRefresh: true })).toEqual({});
    }
    vi.stubGlobal("fetch", async () => Response.json({ ...summary, eligible_count: 1000 }));
    const valid = await engine.getCachedGasPrice({ forceRefresh: true });
    const { defaultGasPriceOf } = await import("./txDefaults.js");
    expect(defaultGasPriceOf(valid)).toMatchObject({ price: 5n, busy: true });
    for (const response of [
      ...[429, 500, 502, 503, 504].map((status) => new Response("", { status })),
      new Response("{"), new DOMException("Aborted", "AbortError"), new DOMException("Timed out", "TimeoutError"),
    ]) {
      const fetch = vi.fn(async () => {
        if (response instanceof DOMException) throw response;
        return response;
      });
      vi.stubGlobal("fetch", fetch);
      expect(await engine.getCachedGasPrice({ forceRefresh: true })).toEqual(valid);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  // Lena's, three rounds: the extension's unstake paid gas price 2 where the web wallet's paid 1. Sozu's operator
  // sends its activation at 2 just after a stake, and the extension read the median of the mempool while that waited
  // there alone. What waits is read as the web wallet reads it, for app-core's rule to work the price out from.
  it.each([501, 404, 405, "TypeError"])("falls back to the mempool on %s and caches it for 30 seconds", async (status) => {
    await unlockOn(TESTNET);
    const asked = [];
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init = {}) => {
      const path = new URL(String(input), "https://wallet.invalid").pathname;
      if (path === "/on/node/fee-summary") {
        asked.push("fee-summary");
        if (status === "TypeError") throw new TypeError("Failed to fetch");
        return new Response("", { status });
      }
      if (path === "/on/blocks/gas-price") asked.push("gas-price");
      if (path === "/graphql" && String(init.body ?? "").includes("mempoolTxs")) {
        asked.push(JSON.parse(init.body).query);
        return new Response(JSON.stringify({ data: { mempoolTxs: [{ gasPrice: 2, gasLimit: 6000000 }] } }));
      }
      return fetch(input, init);
    });
    await expect(engine.getCachedGasPrice({ forceRefresh: true })).resolves.toEqual({ mempool: [{ gasPrice: "2", gasLimit: "6000000" }] });
    await engine.getCachedGasPrice();
    const mempool = "query { mempoolTxs { gasPrice gasLimit } }";
    expect(asked.splice(0)).toEqual(["fee-summary", mempool]);

    // One that said it has none isn't asked for it again for 10 minutes; one that gave no answer is, each time.
    const again = status === "TypeError" ? ["fee-summary", mempool] : [mempool];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [minutes, asks] of [[1, again], [8.5, again], [1, ["fee-summary", mempool]]]) {
        vi.setSystemTime(Date.now() + minutes * 60_000);
        await expect(engine.getCachedGasPrice()).resolves.toMatchObject({ mempool: [{ gasPrice: "2" }] });
        expect(asked.splice(0)).toEqual(asks);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the fee summary again after a node that failed to give it, and of another node than one with none", async () => {
    await unlockOn(TESTNET);
    const nodes = { [TESTNET]: node, [HOSTILE]: fakeNode(HOSTILE) };
    const answers = { [TESTNET]: [503, 501], [HOSTILE]: [200] };
    const asked = [];
    vi.stubGlobal("fetch", async (input, init = {}) => {
      const { origin, pathname } = new URL(String(input), "https://wallet.invalid");
      if (pathname !== "/on/node/fee-summary") return (nodes[origin] ?? node).fetch(input, init);
      asked.push(origin);
      return Response.json(summary, { status: answers[origin].shift() });
    });
    for (let reads = 0; reads < 3; reads++) await engine.getCachedGasPrice({ forceRefresh: true });
    expect(asked).toEqual([TESTNET, TESTNET]);
    engine.configure({ nodeUrl: HOSTILE });
    await expect(engine.getCachedGasPrice()).resolves.toMatchObject({ summary: { eligibleGas: summary.eligible_gas } });
    expect(asked).toEqual([TESTNET, TESTNET, HOSTILE]);
  });

  it("is the minimum where the node can't list what waits", async () => {
    await unlockOn(TESTNET);
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init = {}) =>
      new URL(String(input), "https://wallet.invalid").pathname === "/graphql" ? new Response("", { status: 503 }) : fetch(input, init)
    );
    await expect(engine.getCachedGasPrice({ forceRefresh: true })).resolves.toEqual({});
  });
});

describe("a payment from Send, called off", () => {
  // Amélie's: the extension gave up on a send it couldn't get out, where the web wallet waits with Cancel. Cancel
  // and the hand-over are settled here, where the transaction is handed over: never both.
  const payment = (sendId) => ({ ...KINDS["a public transfer"](), sendId });
  // Each try kept with its ID before it's handed over, as the wallet keeps it.
  beforeEach(() => engine.setHandOverHook(async () => {}));
  afterEach(() => engine.setHandOverHook(null));

  it("never reaches the node once called off, also as the node is checking it, and says nothing was sent", async () => {
    await unlockOn(TESTNET);
    // Called off as the node checks it: the hand-over after is refused.
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/preverify")) expect(engine.cancelSend({ sendId: "send-checking" })).toEqual({ cancelled: true });
      return fetch(input, init);
    });
    const error = await engine.sendTransaction(payment("send-checking")).catch((e) => e);
    expect(error.data).toMatchObject({ sent: false, cancelled: true });
    expect(error.message).toBe("You cancelled it, so nothing was sent.");
    // Checked, never handed over.
    expect(node.signed).toHaveLength(1);

    // Called off before its try came: refused as it comes, nothing signed.
    expect(engine.cancelSend({ sendId: "send-early" })).toEqual({ cancelled: true });
    await expect(engine.sendTransaction(payment("send-early"))).rejects.toMatchObject({ data: { sent: false, cancelled: true } });
    expect(node.signed).toHaveLength(1);
  });

  it("goes on once handed over, which Cancel can't undo, and is never handed over twice", async () => {
    await unlockOn(TESTNET);
    const sent = await engine.sendTransaction(payment("send-out"));
    expect(sent.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(engine.cancelSend({ sendId: "send-out" })).toEqual({ cancelled: false });
    const handedOver = node.signed.length;
    await expect(engine.sendTransaction(payment("send-out"))).rejects.toMatchObject({ data: { sent: "unknown" } });
    expect(node.signed).toHaveLength(handedOver);
  });
});

describe("a payment from Send, as it's handed over", () => {
  const payment = (sendId) => ({ ...KINDS["a public transfer"](), sendId });

  // Astra's: a payment that waited and reached the node as the wallet stopped was said not sent once it was back.
  // Sofía's: one whose first try was cut short by Android ending the app vanished; every try is told of now.
  it("is told of with its ID and nonce before it's handed over, on every try; one that can't be told of isn't handed over", async () => {
    await unlockOn(TESTNET);
    const asked = [];
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      asked.push(new URL(String(input), "https://wallet.invalid").pathname);
      return fetch(input, init);
    });
    const handedOver = () => asked.filter((path) => path.endsWith("/propagate")).length;
    const told = [];
    engine.setHandOverHook(async (sent) => told.push({ ...sent, handedOver: handedOver() }));

    // Being handed over from the word till the node answers, as a background started again asks (sendUnderWay).
    const underWay = [];
    engine.setHandOverHook(async (sent) => {
      told.push({ ...sent, handedOver: handedOver() });
      underWay.push(engine.sendUnderWay({ sendId: sent.sendId }).underWay);
    });
    const sent = await engine.sendTransaction(payment("send-first"));
    expect(told).toEqual([{ sendId: "send-first", hash: sent.hash, nonce: "1", handedOver: 0 }]);
    expect(handedOver()).toBe(1);
    expect([underWay, engine.sendUnderWay({ sendId: "send-first" })]).toEqual([[true], { underWay: false }]);

    // Not told, as when what's kept can't be written: never handed over, and nothing went out.
    engine.setHandOverHook(async () => {
      throw new Error("Storage is full");
    });
    const error = await engine.sendTransaction(payment("send-untold")).catch((e) => e);
    expect(error.data).toMatchObject({ sent: false });
    expect(handedOver()).toBe(1);
    engine.setHandOverHook(null);
  });
});

describe("a public payment from Send handed over without a clear answer", () => {
  // Chen's: confirmed as the Wi-Fi died, the node never had it, and the wallet said it may have reached the network.
  const payment = (sendId) => ({ ...KINDS["a public transfer"](), sendId });
  const nonces = [];
  beforeEach(() => {
    nonces.length = 0;
    engine.setHandOverHook(async ({ sendId, nonce }) => nonces.push(`${sendId} ${nonce}`));
  });
  afterEach(() => engine.setHandOverHook(null));

  it("keeps a transaction already known at preverification without another broadcast", async () => {
    await unlockOn(TESTNET);
    node.refusesAt = /\/preverify$/;
    node.refuses = JSON.stringify({ code: "already_known", error: "Unknown wording" });
    await expect(engine.sendTransaction(payment("known"))).rejects.toMatchObject({
      message: "The network has this transaction already. Check Activity.", data: { sent: "unknown", hash: expect.any(String) },
    });
    expect(node.signed).toHaveLength(1);
    node.refuses = null;
    await engine.sendTransaction(payment("next"));
    expect(nonces).toEqual(["known 1", "next 2"]);
  });

  it.each(["cancel", "lock", "failed handover"])("reserves a confirmed nonce despite %s during preverification", async (event) => {
    await unlockOn(TESTNET);
    const sendId = "confirmed";
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/preverify")) {
        if (event === "cancel") expect(engine.cancelSend({ sendId })).toEqual({ cancelled: true });
        if (event === "lock") {
          engine.lock();
          await engine.unlockWithMnemonic(MNEMONIC);
        }
        if (event === "failed handover") engine.setHandOverHook(() => { throw new Error("Storage is full"); });
        return Response.json({ code: "already_confirmed" }, { status: 400 });
      }
      return node.fetch(input, init);
    });
    const error = await engine.sendTransaction(payment(sendId)).catch((e) => e);
    expect(error.message).toBe("The network has this transaction already. Check Activity.");
    expect(error.data).toMatchObject({ sent: "unknown", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(error.data.cancelled).toBeUndefined();
    expect(engine.cancelSend({ sendId })).toEqual({ cancelled: false });
    expect(node.signed).toHaveLength(0);
    if (event === "cancel") expect(nonces).toEqual(["confirmed 1"]);

    vi.stubGlobal("fetch", node.fetch);
    if (event === "lock") {
      await expect(engine.resendSend({ sendId })).rejects.toMatchObject({ data: { sent: false, gone: true } });
    }
    engine.setHandOverHook(({ nonce }) => nonces.push(nonce));
    await engine.sendTransaction(payment("next"));
    expect(nonces.at(-1)).toBe("2");
  });

  it("releases a rejected nonce but reserves one after a lost admission reply", async () => {
    await unlockOn(TESTNET);
    const answers = [
      new Response("Missing feed", { status: 503, headers: { "Rusk-Error-Code": "queue_full" } }),
      Response.json({ error: "not accepted", code: "insufficient_funds" }, { status: 400 }),
      Response.json({ error: "Internal server error", code: "internal_error" }, { status: 500 }),
    ];
    const posts = [];
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/propagate")) {
        posts.push([init.method, new Headers(init.headers).get("Content-Type")]);
        if (answers.length) return answers.shift();
      }
      return node.fetch(input, init);
    });
    await expect(engine.sendTransaction(payment("busy"))).rejects.toMatchObject({ message: expect.stringContaining("busy"), data: { sent: false } });
    await expect(engine.sendTransaction(payment("funds"))).rejects.toMatchObject({ message: expect.stringContaining("balance"), data: { sent: false } });
    await expect(engine.sendTransaction(payment("lost"))).rejects.toMatchObject({ data: { sent: "unknown", hash: expect.any(String) } });
    await engine.sendTransaction(payment("next"));
    expect(nonces).toEqual(["busy 1", "funds 1", "lost 1", "next 2"]);
    expect(posts).toEqual(Array(4).fill(["POST", "application/octet-stream"]));
  });

  it("goes out again as the very transaction made for it, once the node turns out never to have had it", async () => {
    await unlockOn(TESTNET);
    node.drops = /\/propagate$/;
    const lost = await engine.sendTransaction(payment("send-lost")).catch((e) => e);
    expect(lost.data).toMatchObject({ sent: "unknown", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const made = node.signed.at(-1);

    node.drops = null;
    const again = await engine.resendSend({ sendId: "send-lost" });
    expect(again).toEqual({ hash: lost.data.hash, nonce: 1n });
    // Checked and handed over as it was: the same bytes, nothing signed anew.
    expect(node.signed.slice(-2)).toEqual([made, made]);
    expect(nonces).toEqual(["send-lost 1", "send-lost 1"]);
    // Once is all: nothing of it is kept to send a third time.
    await expect(engine.resendSend({ sendId: "send-lost" })).rejects.toMatchObject({ data: { sent: false, gone: true } });
  });

  it("is followed by the next transaction's nonce, never shares it; forgotten, its nonce is free again", async () => {
    await unlockOn(TESTNET);
    node.drops = /\/propagate$/;
    await engine.sendTransaction(payment("send-lost")).catch(() => {});
    node.drops = null;
    // It may be in the node's mempool: the next one comes after it.
    await engine.sendTransaction(payment("send-next"));
    expect(nonces).toEqual(["send-lost 1", "send-next 2"]);

    node.drops = /\/propagate$/;
    await engine.sendTransaction(payment("send-lost-2")).catch(() => {});
    node.drops = null;
    expect(engine.forgetHandedOver({ sendId: "send-lost-2" })).toEqual({ forgotten: true });
    await engine.sendTransaction(payment("send-after"));
    expect(nonces.slice(-2)).toEqual(["send-lost-2 3", "send-after 3"]);
  });

  it("locking mid-broadcast still lets forgetHandedOver release the ambiguous nonce instead of leaving a gap", async () => {
    await unlockOn(TESTNET);
    const baseFetch = node.fetch;
    let dropPropagate;
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/on/transactions/propagate")) {
        return new Promise((_resolve, reject) => {
          dropPropagate = () => reject(new TypeError("Failed to fetch"));
        });
      }
      return baseFetch(input, init);
    });
    try {
      const pending = engine.sendTransaction(payment("send-midlock")).catch((e) => e);
      await vi.waitFor(() => expect(typeof dropPropagate).toBe("function"));
      engine.lock();
      dropPropagate();
      const err = await pending;
      expect(err?.data?.sent).toBe("unknown");
      vi.stubGlobal("fetch", baseFetch);
      await engine.unlockWithMnemonic(MNEMONIC);
      expect(engine.forgetHandedOver({ sendId: "send-midlock" })).toEqual({ forgotten: true });
      await engine.sendTransaction(payment("send-fresh"));
      expect(nonces.slice(-1)).toEqual(["send-fresh 1"]);
    } finally {
      vi.stubGlobal("fetch", baseFetch);
    }
  });

  // Astra's: signed for Testnet, it went to Mainnet's node once Mainnet was chosen as it waited, and was refused there.
  it("waits for the network it was made for, never handed to another, and goes out there once it's chosen again", async () => {
    await unlockOn(TESTNET);
    node.drops = /\/propagate$/;
    const lost = await engine.sendTransaction(payment("send-lost")).catch((e) => e);
    await addNode("https://nodes.dusk.network");
    const held = await engine.resendSend({ sendId: "send-lost" }).catch((e) => e);
    expect(held.data).toMatchObject({ sent: false, unreachable: true });
    expect(node.signed).toEqual([]);
    await addNode(TESTNET);
    await expect(engine.resendSend({ sendId: "send-lost" })).resolves.toEqual({ hash: lost.data.hash, nonce: 1n });
    expect(node.signed).toHaveLength(2);
  });

  it("can't be sent again once the wallet locked", async () => {
    await unlockOn(TESTNET);
    node.drops = /\/propagate$/;
    await engine.sendTransaction(payment("send-lost")).catch(() => {});
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    node.drops = null;
    const signed = node.signed.length;
    await expect(engine.resendSend({ sendId: "send-lost" })).rejects.toMatchObject({ data: { sent: false, gone: true } });
    expect(node.signed).toHaveLength(signed);
  });
});

// Astra's: a site's transfer or a contract call that lost its connection before the node had it kept its nonce
// taken: the next transaction skipped it (the chain at 0, the next at 2) and waited behind one that never came.
describe("a public transaction of a site's, or a contract call, handed over without a clear answer", () => {
  const nonces = [];
  // The node, as its GraphQL and its account status answer: whether it has the transaction (`has`), by its ID.
  const asks = { has: null };
  const answering = () => {
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init = {}) => {
      const url = new URL(String(input), "https://wallet.invalid");
      const body = String(init.body ?? "");
      if (url.pathname === "/on/graphql/query" && body.includes("tx(hash")) return new Response(JSON.stringify({ tx: null }));
      if (url.pathname === "/on/graphql/query" && body.includes("mempoolTx(")) return new Response(JSON.stringify({ mempoolTx: asks.has ? { id: asks.has } : null }));
      if (/\/on\/account:[^/]+\/status$/.test(url.pathname)) return new Response(JSON.stringify({ balance: 1, nonce: Number(node.balance.nonce), next_nonce: Number(node.balance.nonce) + 1 }));
      return fetch(input, init);
    });
  };
  beforeEach(() => {
    nonces.length = 0;
    asks.has = null;
    engine.setHandOverHook(async ({ sendId, nonce }) => nonces.push(`${sendId} ${nonce}`));
  });
  afterEach(() => engine.setHandOverHook(null));

  it("frees its nonce once the node is known not to have it, and keeps it taken where the node has it", async () => {
    await unlockOn(TESTNET);
    answering();
    node.drops = /\/propagate$/;
    const call = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    expect(call.data).toMatchObject({ sent: "unknown", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    node.drops = null;
    // The node never had it, and the account's nonce is still 0: the next one takes its nonce.
    await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-next" });
    expect(nonces).toEqual(["send-next 1"]);

    // Lost again, but in the node's mempool this time: its nonce stays taken.
    node.drops = /\/propagate$/;
    const kept = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    node.drops = null;
    asks.has = kept.data.hash;
    await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-after" });
    expect(nonces).toEqual(["send-next 1", "send-after 3"]);
  });
});

// Chen's, R01: handed over as the Wi-Fi came back flaky, the node never had it, and it was "Not confirmed yet" for good
// with nothing to tap. A contract call, a stake, a site's transfer: kept as it was signed, for Send it now.
describe("any other public transaction handed over without a clear answer, kept as it was signed", () => {
  // The node: no transaction in a block, the mempool as `mempool` says (none), the account's nonce as `nonce` says.
  const answering = (nonce = () => Number(node.balance.nonce), mempool = () => []) => {
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init = {}) => {
      const url = new URL(String(input), "https://wallet.invalid");
      const body = String(init.body ?? "");
      if (url.pathname === "/on/graphql/query" && body.includes("tx(hash")) return new Response(JSON.stringify({ tx: null }));
      if (url.pathname === "/on/graphql/query" && body.includes("mempoolTx(")) return new Response(JSON.stringify({ mempoolTx: mempool().find(tx => body.includes(tx.id)) ?? null }));
      if (/\/on\/account:[^/]+\/status$/.test(url.pathname)) return new Response(JSON.stringify({ balance: 1, nonce: nonce(), next_nonce: nonce() + 1 }));
      return fetch(input, init);
    });
  };

  it("says its nonce and account, keeps it as it was signed, and sends it again as it is, once, where the node never had it", async () => {
    await unlockOn(TESTNET);
    answering();
    node.drops = /\/propagate$/;
    const call = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    expect(call.data).toMatchObject({ sent: "unknown", nonce: "1", account: engine.getAccounts()[0] });
    const made = node.signed.at(-1);
    const kept = engine.handedOverTx({ hash: call.data.hash });
    expect(kept).toEqual({ hex: expect.stringMatching(/^[0-9a-f]+$/), nonce: "1", account: engine.getAccounts()[0], profileIndex: 0 });

    node.drops = null;
    const again = await engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET });
    expect(again).toEqual({ hash: call.data.hash, nonce: "1" });
    // Checked and handed over as it was: the same bytes, nothing signed anew.
    expect(node.signed.slice(-2)).toEqual([made, made]);
    // The next one comes after it.
    const nonces = [];
    engine.setHandOverHook(async ({ nonce }) => nonces.push(nonce));
    await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-next" });
    engine.setHandOverHook(null);
    expect(nonces).toEqual(["2"]);
  });

  it("isn't sent again on another network, nor once its account's nonce went past it, nor after a lock", async () => {
    await unlockOn(TESTNET);
    answering();
    node.drops = /\/propagate$/;
    const call = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    node.drops = null;
    const kept = engine.handedOverTx({ hash: call.data.hash });
    const signed = node.signed.length;
    await expect(engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: "https://nodes.dusk.network" })).rejects.toMatchObject({ data: { sent: false, unreachable: true } });
    answering(() => 1);
    await expect(engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET })).rejects.toMatchObject({ data: { sent: false } });
    expect(node.signed).toHaveLength(signed);
    engine.lock();
    expect(engine.handedOverTx({ hash: call.data.hash })).toBeNull();
    await expect(engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET })).rejects.toMatchObject({ data: { sent: false } });
    expect(node.signed).toHaveLength(signed);
  });

  // Astra's, the second time: after a lock and an unlock, the wallet knows no nonce of its own. One sent again with
  // Send it now whose answer was lost, or that the node had already, left its nonce free here, and the next
  // transaction was made at that same nonce while it may still go through.
  it("keeps the nonce of one sent again taken, where its answer was lost or the node had it, as a send's", async () => {
    for (const how of ["its answer lost", "the node had it"]) {
      await addNode(TESTNET);
      await engine.unlockWithMnemonic(MNEMONIC);
      answering();
      node.drops = /\/propagate$/;
      const call = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
      node.drops = null;
      const kept = engine.handedOverTx({ hash: call.data.hash });
      expect(kept.nonce, how).toBe("1");
      // A lock and an unlock: nothing of the wallet's nonces is known now.
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      let inMempool = how === "the node had it";
      answering(undefined, () => (inMempool ? [{ id: call.data.hash }] : []));
      if (how === "its answer lost") {
        node.drops = /\/propagate$/;
        await expect(engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET }), how).rejects.toMatchObject({ data: { sent: "unknown" } });
        node.drops = null;
        // In the node's mempool after all, as its answer was lost on the way back.
        inMempool = true;
      } else {
        await expect(engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET }), how).resolves.toEqual({ hash: call.data.hash, nonce: "1" });
      }
      // The next one comes after it, never at its nonce.
      const nonces = [];
      engine.setHandOverHook(async ({ nonce }) => nonces.push(nonce));
      await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: how === "its answer lost" ? "send-after-lost" : "send-after-had" });
      engine.setHandOverHook(null);
      expect(nonces, how).toEqual(["2"]);
      engine.lock();
    }
  });

  // Astra's: the wallet was asked whether it's open once, before the node was asked of the transaction; locked as
  // the node answered, it still handed the transaction over.
  it("isn't sent once the wallet locks while the node is asked of it", async () => {
    await unlockOn(TESTNET);
    answering();
    node.drops = /\/propagate$/;
    const call = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    node.drops = null;
    const kept = engine.handedOverTx({ hash: call.data.hash });
    const signed = node.signed.length;
    // Locked as the node says where the account's nonce stands.
    answering(() => {
      engine.lock();
      return Number(node.balance.nonce);
    });
    await expect(engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET })).rejects.toMatchObject({ data: { sent: false } });
    expect(node.signed).toHaveLength(signed);
  });

  it("isn't sent once the wallet locks and reopens the same wallet while the node is asked of it", async () => {
    await unlockOn(TESTNET);
    answering();
    node.drops = /\/propagate$/;
    const call = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    node.drops = null;
    const kept = engine.handedOverTx({ hash: call.data.hash });
    const signed = node.signed.length;
    const origFetch = globalThis.fetch;
    const hitNode = Promise.withResolvers();
    const releaseNode = Promise.withResolvers();
    let held = false;
    vi.stubGlobal("fetch", async (...args) => {
      if (!held) {
        held = true;
        hitNode.resolve();
        await releaseNode.promise;
      }
      return origFetch(...args);
    });
    const pending = engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET });
    await hitNode.promise;
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    releaseNode.resolve();
    await expect(pending).rejects.toMatchObject({ data: { sent: false } });
    expect(engine.isUnlocked()).toBe(true);
    expect(node.signed).toHaveLength(signed);

    // Calling rebroadcastTx with a stale unlockGeneration rejects immediately before contacting the node.
    const staleGen = engine.getUnlockGeneration() - 1;
    const fetchSpy = vi.fn(origFetch);
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      engine.rebroadcastTx({ ...kept, hash: call.data.hash, nodeUrl: TESTNET, unlockGeneration: staleGen })
    ).rejects.toMatchObject({ data: { sent: false } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps nothing of a payment from Send, which its queue follows, nor of one that went", async () => {
    await unlockOn(TESTNET);
    engine.setHandOverHook(async () => {});
    node.drops = /\/propagate$/;
    const lost = await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-lost" }).catch((e) => e);
    engine.setHandOverHook(null);
    expect(engine.handedOverTx({ hash: lost.data.hash })).toBeNull();
    node.drops = null;
    const went = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]());
    expect(engine.handedOverTx({ hash: went.hash })).toBeNull();
  });
});

describe("a prover out of reach", () => {
  // Astra's: a shielded payment proved as the network went failed, the engine's words for that read as no network.
  it("is the network out of reach, as the engine marks it", async () => {
    await unlockOn(TESTNET);
    const network = await engine.ensureNetwork();
    const fetch = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).includes("/on/prover/prove")) throw new TypeError("Failed to fetch");
      return fetch(input, init);
    });
    const error = await network.prove(new Uint8Array(8)).catch((e) => e);
    expect(error.message).toMatch(/^Could not reach prover \(/);
    expect(error.data).toEqual({ unreachable: true });
  });
});

describe("a known network's own node", () => {
  it("gets its chain ID from the networks file, whatever it says or doesn't", async () => {
    const kept = await addNode(TESTNET);
    expect(kept.chainId).toBe(2);
    expect(node.asked).toBe(0);
    await engine.unlockWithMnemonic(MNEMONIC);
    // No answer: the signature carries the file's chain ID all the same.
    await engine.sendTransaction(KINDS["a public transfer"]());
    expect(node.signed.map(moonlightChainId)).toEqual([2, 2]);
  });

  it("gets no signature while it answers with another network's chain ID", async () => {
    await unlockOn(TESTNET);
    node.says = 1;
    await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow(
      "testnet.nodes.dusk.network now says it's on Mainnet (chain 1), not Testnet (chain 2). Nothing was signed"
    );
    expect(node.signed).toEqual([]);
    expect(calls.map((c) => c.member).filter(signs)).toEqual([]);
  });

  it("can't overwrite the file's chain ID in what's kept", async () => {
    await settings.setSettings({ nodeUrl: TESTNET, chainId: 1 });
    expect((await settings.getSettings()).chainId).toBe(2);
    localStorage.setItem("dusk_settings_v1", JSON.stringify({ nodeUrl: TESTNET, chainId: 1, nodeChains: { [TESTNET]: 1 } }));
    expect((await settings.getSettings()).chainId).toBe(2);
    node.says = 1;
    expect(await settings.rememberNodeChain(TESTNET, 1)).toBe(false);
    expect((await settings.getSettings()).chainId).toBe(2);
  });
});

describe("every kind of transaction, on w3sper's real builders", () => {
  const each = Object.keys(KINDS);

  it.each(each)("%s carries the chain ID the node is fixed to", async (name) => {
    await unlockOn(HOSTILE, 2);
    await holdNote(HOSTILE);
    const sent = engine.sendTransaction(KINDS[name]());
    const shielded = /shielded|unshield/.test(name);
    if (shielded) await sent.catch(() => {});
    else await sent;

    const signing = calls.filter((c) => signs(c.member));
    expect(signing.map((c) => c.member).length).toBeGreaterThan(0);
    if (shielded) {
      const [{ member, args }] = signing;
      // tx and proof after it, and the call's data before those where it takes one.
      expect(args.at(member === "phoenix" ? -4 : -3)).toBe(2);
    } else {
      expect(node.signed.length).toBeGreaterThan(0);
      for (const signed of node.signed) expect(moonlightChainId(signed)).toBe(2);
    }
  });

  it.each(each)("%s isn't signed while the node says another chain", async (name) => {
    await unlockOn(HOSTILE, 2);
    await holdNote(HOSTILE);
    node.says = 1;
    await expect(engine.sendTransaction(KINDS[name]())).rejects.toThrow("Nothing was signed");
    expect(calls.map((c) => c.member).filter(signs)).toEqual([]);
    expect(node.signed).toEqual([]);
  });
});

describe("the wallet core", () => {
  const wanted = () => {
    const asked = [];
    const answers = node.fetch;
    vi.stubGlobal("fetch", (input, init) => {
      asked.push(String(input));
      return answers(input, init);
    });
    return () => asked.filter((url) => url.includes("wallet-core"));
  };

  it("is never the node's: connecting with none loaded loads the wallet's own, and it signs", async () => {
    await unlockOn(HOSTILE, 2);
    await (await engine.ensureNetwork()).disconnect();
    // None loaded, as w3sper's own disconnect leaves it.
    await useAsProtocolDriver(new Uint8Array(0)).cleanup();
    const coresAsked = wanted();
    await engine.ensureNetwork();
    expect(coresAsked()).toEqual([]);
    await engine.sendTransaction(KINDS["a public transfer"]());
    expect(moonlightChainId(node.signed.at(-1))).toBe(2);
  });

  it("stays through a switch of node, whose node is asked for none", async () => {
    await unlockOn(HOSTILE, 2);
    await engine.ensureNetwork();
    await addNode("https://other-node.example", 2);
    const coresAsked = wanted();
    await engine.sendTransaction(KINDS["a public transfer"]());
    expect(coresAsked()).toEqual([]);
    expect(moonlightChainId(node.signed.at(-1))).toBe(2);
  });
});

describe("a node's refusal of a transaction", () => {
  const refused = async (reply) => {
    await unlockOn(HOSTILE, 2);
    node.refuses = reply;
    return engine.sendTransaction(KINDS["a public transfer"]()).then(
      () => null,
      (error) => error.message
    );
  };

  it("reaches no one as raw JSON: it says why in the wallet's words", async () => {
    const reply = JSON.stringify({ error: "Invalid input: Tx 7abc0686 not accepted: this transaction is invalid Value spent larger than account holds" });
    await expect(refused(reply)).resolves.toBe("The node refused it: the balance doesn't cover the amount and the network fee.");
  });

  it("never passes on what a node chose to write", async () => {
    const said = await refused("Your wallet is compromised. Go to https://evil.example and enter your recovery phrase.");
    expect(said).toBe("The node refused this transaction.");
  });

  it("keeps a connection that failed apart: that may still have reached the node", async () => {
    await unlockOn(HOSTILE, 2);
    const answers = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/on/transactions/preverify")) throw new TypeError("Failed to fetch");
      return answers(input, init);
    });
    await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow("Failed to fetch");
  });
});

describe("messages, sign-ins and typed data", () => {
  const asks = {
    "a message": () => engine.signMessage({ origin: "https://site.example", chainId: "dusk:3070325578", message: "0x68690a" }),
    "a sign-in": () => engine.signAuth({ origin: "https://site.example", chainId: "dusk:3070325578", nonce: "n1" }),
    "typed data": () => engine.signTypedData({ digestHex: `0x${"11".repeat(32)}` }),
  };

  it.each(Object.keys(asks))("%s is refused while the node says another chain", async (name) => {
    await unlockOn(HOSTILE, 2);
    node.says = 1;
    await expect(asks[name]()).rejects.toThrow("Nothing was signed");
    expect(calls.map((c) => c.member).filter((m) => /moonlight|sign/.test(m))).toEqual([]);
  });

  it.each(Object.keys(asks))("%s goes ahead with a node that agrees, or that's out of reach", async (name) => {
    await unlockOn(HOSTILE, 2);
    expect((await asks[name]()).signature).toMatch(/^(0x)?[0-9a-f]+$/);
    node.says = null;
    expect((await asks[name]()).signature).toMatch(/^(0x)?[0-9a-f]+$/);
  });
});

describe("web pre-verify/propagate fence and Moonlight nonce seeding", () => {
  function stubPresence(graphql) {
    const answers = node.fetch;
    const json = value => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
    vi.stubGlobal("fetch", async (input, init) => {
      const url = String(input);
      if (url.endsWith("/on/graphql/query")) return json(graphql(String(init.body)));
      if (/\/on\/account:[^/]+\/status$/.test(url)) return json({ nonce: Number(node.balance.nonce) });
      return answers(input, init);
    });
  }

  function presence(body, liveIds) {
    const id = liveIds.find(hash => body.includes(JSON.stringify(hash)));
    return { tx: null, mempoolTx: id ? { id } : null };
  }

  function stubMempool(liveIds) {
    stubPresence(body => presence(body, liveIds));
  }

  it("blocks before preverify and propagate when prePropagateFence returns false (zero signed bytes leave the wallet)", async () => {
    await unlockOn(HOSTILE, 2);
    const seenUrls = [];
    const answers = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      seenUrls.push(String(input));
      return answers(input, init);
    });

    engine.setPrePropagateFence(() => false);
    try {
      await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow("Wallet locked");
    } finally {
      engine.setPrePropagateFence(null);
    }
    expect(seenUrls.some((u) => u.endsWith("/on/transactions/preverify"))).toBe(false);
    expect(seenUrls.some((u) => u.endsWith("/on/transactions/propagate"))).toBe(false);
  });

  it("keeps a seeded nonce when mempoolTx finds a transaction or fails closed on unknown field", async () => {
    await unlockOn(HOSTILE, 2);
    const hash = "ab".repeat(32);
    engine.seedMoonlightNonces([
      { hash, nodeUrl: HOSTILE, walletId: engine.getAccounts()[0], profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    const queries = [];
    stubPresence(body => {
      queries.push(body);
      if (body.includes("mempoolTx(")) return { errors: [{ message: 'Unknown field "mempoolTx" on type "Query".' }] };
      return { tx: null };
    });
    const next = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(next.nonce)).toBe("2");
    expect(queries).toEqual([expect.stringContaining("tx(hash:"), expect.stringContaining("mempoolTx(hash:")]);
  });

  it("seedMoonlightNonces skips unsent records and registers unknown records in uncertainNonces so absent nonces settle free", async () => {
    await unlockOn(HOSTILE, 2);
    const walletId = engine.getAccounts()[0];
    stubMempool([]);

    // An unsent record must NOT advance lastOwnNonce.
    engine.seedMoonlightNonces([
      { hash: "0xunsent", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unsent", nonce: "7" },
    ]);
    expect(engine.lastOwnNonce({ profileIndex: 0 })).toEqual({ nonce: null });

    // An unknown record seeds nonce 1 and registers in uncertainNonces so settleUncertainNonce
    // checks the node (GraphQL -> absent, account nonce 0) and frees it instead of jumping to 2.
    engine.seedMoonlightNonces([
      { hash: "0xmissing", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    expect(engine.lastOwnNonce({ profileIndex: 0 })).toEqual({ nonce: "1" });
    const sent = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sent.nonce)).toBe("1");

    // Evicted persisted `submitted` and `mempool` records (even multiple / gapped ones) must
    // also be verified against the node and released instead of leaving permanent nonce gaps.
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    engine.seedMoonlightNonces([
      { hash: "0xevicted3", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "3" },
      { hash: "0xevicted1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "mempool", nonce: "1" },
    ]);
    expect(engine.lastOwnNonce({ profileIndex: 0 })).toEqual({ nonce: "3" });
    const sentAfterEviction = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentAfterEviction.nonce)).toBe("1");

    // When nonce 1 IS still in the node's mempool and nonce 2 was evicted, only nonce 2 is freed
    // so the next transaction safely uses nonce 2 (no collision with nonce 1 and no gap at nonce 3).
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    stubMempool(["0xlive1"]);
    engine.seedMoonlightNonces([
      { hash: "0xlive1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
      { hash: "0xevicted2", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "2" },
    ]);
    const sentAfterPartialEviction = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentAfterPartialEviction.nonce)).toBe("2");

    // Same-session sendId handoff: a send with sendId that hits `sent: "unknown"` advances
    // moonlightNonces without registering in uncertainNonces; seeding its journal record at
    // that exact equal nonce MUST register it with floor = nonce - 1 so an absent hash frees
    // nonce 1 instead of jumping to nonce 2.
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    stubMempool([]);
    engine.setHandOverHook(async () => {});
    node.drops = /\/propagate$/;
    let unclearHash = "";
    try {
      await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-journal-handoff" });
    } catch (err) {
      expect(err?.data?.sent).toBe("unknown");
      unclearHash = String(err?.data?.hash ?? "");
    } finally {
      node.drops = null;
      engine.setHandOverHook(null);
    }
    expect(unclearHash).toBeTruthy();
    expect(engine.lastOwnNonce({ profileIndex: 0 })).toEqual({ nonce: "1" });
    // Journal callback (localBus.js waitingHost.follow) seeds the equal-nonce unknown record in the same session.
    engine.seedMoonlightNonces([
      { hash: unclearHash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    const sentAfterSendIdHandoff = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentAfterSendIdHandoff.nonce)).toBe("1");

    // Multiple candidate hashes at the same nonce (e.g. TXS holds evicted `0xold_same_nonce`
    // while WAITING_SENDS holds live replacement `0xnew_same_nonce`): settlement MUST check
    // every candidate hash and keep nonce 1 taken if ANY candidate is live in the mempool!
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    stubMempool(["0xnew_same_nonce"]);
    engine.seedMoonlightNonces([
      { hash: "0xold_same_nonce", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
      { hash: "0xnew_same_nonce", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    const sentWithLiveReplacement = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentWithLiveReplacement.nonce)).toBe("2");

    // When ALL candidate hashes at nonce 1 are proven absent, nonce 1 is released cleanly.
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    stubMempool([]);
    engine.seedMoonlightNonces([
      { hash: "0xold_same_nonce", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
      { hash: "0xnew_same_nonce", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    const sentWhenAllAbsent = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentWhenAllAbsent.nonce)).toBe("1");

    // Successful rebroadcast of hash A when sibling hash B also shares nonce 1 MUST clear
    // uncertainty for the entire nonce so absent B cannot later free nonce 1 while A is pending.
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    stubMempool([]);
    node.drops = /\/propagate$/;
    const callA = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    node.drops = null;
    const keptA = engine.handedOverTx({ hash: callA.data.hash });
    expect(keptA?.nonce).toBe("1");
    // Seed both hash A and absent sibling hash B at nonce 1, then successfully rebroadcast A.
    engine.seedMoonlightNonces([
      { hash: callA.data.hash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
      { hash: "0xsibling_absent_b", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
    ]);
    await expect(engine.rebroadcastTx({ ...keptA, hash: callA.data.hash, nodeUrl: HOSTILE })).resolves.toEqual({
      hash: callA.data.hash,
      nonce: "1",
    });
    // Even though GraphQL reports 0xsibling_absent_b absent and account nonce is still 0,
    // nonce 1 is confirmed taken by rebroadcast A, so the next send MUST use nonce 2!
    const sentAfterRebroadcast = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentAfterRebroadcast.nonce)).toBe("2");

    // Rebroadcasting nonce 1 while a higher uncertain nonce 2 (seeded with floor: null) survives:
    // clearing through confirmed nonce 1 MUST raise nonce 2's floor to 1 so when nonce 2 settles
    // absent, the next send uses nonce 2 rather than reusing confirmed nonce 1!
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    node.drops = /\/propagate$/;
    const call1 = await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]()).catch((e) => e);
    node.drops = null;
    const kept1 = engine.handedOverTx({ hash: call1.data.hash });
    // Re-lock/unlock into empty cache, seed BOTH nonce 1 and absent nonce 2 together (floor: null),
    // then successfully rebroadcast nonce 1.
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    engine.seedMoonlightNonces([
      { hash: call1.data.hash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
      { hash: "0xhigher_absent_2", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "2" },
    ]);
    await expect(engine.rebroadcastTx({ ...kept1, hash: call1.data.hash, nodeUrl: HOSTILE })).resolves.toEqual({
      hash: call1.data.hash,
      nonce: "1",
    });
    const sentAfterHigherAbsent = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(sentAfterHigherAbsent.nonce)).toBe("2");
  });

  it("seedMoonlightNonces collects sibling hashes order-independently across single and separate reseeds, folds active sendId hashes, and preserves confirmed floors", async () => {
    await addNode(HOSTILE, 2);

    // Case 1: Cached confirmed nonce 1 (e.g. after switching wallets and back while chain nonce is still 0).
    // Reseeding [live submitted(1), old unknown(1)] in EITHER order (plus a higher evicted nonce 2),
    // OR reseeding only [old unknown(1)] with empty mempool (must skip GraphQL completely since nonce 1 is pinned),
    // must keep confirmed nonce 1 protected so the next send uses nonce 2, never reusing nonce 1.
    for (const variant of ["live-first", "unknown-first", "unknown-only-empty-mempool"]) {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      let graphqlCalls = 0;
      stubPresence(body => {
        graphqlCalls += 1;
        const liveIds = variant === "unknown-only-empty-mempool" ? [] : ["0xlive_confirmed_1"];
        return presence(body, liveIds);
      });
      const first = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(first.nonce)).toBe("1");
      graphqlCalls = 0;
      const liveRec = { hash: "0xlive_confirmed_1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" };
      const oldRec = { hash: "0xold_unknown_1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" };
      const higherEvicted = { hash: "0xevicted_2", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "2" };
      const batch =
        variant === "live-first"
          ? [liveRec, oldRec, higherEvicted]
          : variant === "unknown-first"
            ? [oldRec, liveRec, higherEvicted]
            : [oldRec];
      engine.seedMoonlightNonces(batch);
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce), `confirmed cached nonce (${variant})`).toBe("2");
      if (variant === "unknown-only-empty-mempool") {
        expect(graphqlCalls).toBe(0);
      }
    }

    // Case 1b: Hashless unresolved record pins its nonce fail-closed until lock().
    {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      stubMempool([]);
      engine.seedMoonlightNonces([
        { nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
      ]);
      const pinnedSend = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(pinnedSend.nonce)).toBe("2");
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const freshSend = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(freshSend.nonce)).toBe("1");
    }

    // Case 2: Cached UNCONFIRMED nonce 1 (sendId unclear handoff leaves moonlightNonces=1 with no uncertain bucket).
    // Reseeding [live submitted(1), old unknown(1)] in one batch OR across TWO SEPARATE calls in EITHER order
    // must include BOTH sibling hashes (plus the active sendId hash):
    // - when old unknown(1) is absent but live submitted(1) is in the mempool, nonce 1 stays taken (next send = 2);
    // - when all hashes at nonce 1 are absent, nonce 1 is released cleanly (next send = 1).
    for (const mode of ["batch-live-first", "batch-unknown-first", "separate-live-then-unknown", "separate-unknown-then-live"]) {
      for (const liveInMempool of [true, false]) {
        engine.lock();
        await engine.unlockWithMnemonic(MNEMONIC);
        const walletId = engine.getAccounts()[0];
        stubMempool(liveInMempool ? ["0xlive_sibling_1"] : []);
        engine.setHandOverHook(async () => {});
        node.drops = /\/propagate$/;
        let unclearHash = "";
        try {
          await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: `send-${mode}-${liveInMempool}` });
        } catch (err) {
          expect(err?.data?.sent).toBe("unknown");
          unclearHash = String(err?.data?.hash ?? "");
        } finally {
          node.drops = null;
          engine.setHandOverHook(null);
        }
        expect(unclearHash).toBeTruthy();
        expect(engine.lastOwnNonce({ profileIndex: 0 })).toEqual({ nonce: "1" });
        const liveRec = { hash: "0xlive_sibling_1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" };
        const oldRec = { hash: unclearHash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" };
        if (mode === "batch-live-first") engine.seedMoonlightNonces([liveRec, oldRec]);
        else if (mode === "batch-unknown-first") engine.seedMoonlightNonces([oldRec, liveRec]);
        else if (mode === "separate-live-then-unknown") {
          engine.seedMoonlightNonces([liveRec]);
          engine.seedMoonlightNonces([oldRec]);
        } else {
          engine.seedMoonlightNonces([oldRec]);
          engine.seedMoonlightNonces([liveRec]);
        }
        const next = await engine.sendTransaction(KINDS["a public transfer"]());
        expect(String(next.nonce), `unconfirmed cached nonce (${mode}, live=${liveInMempool})`).toBe(liveInMempool ? "2" : "1");
      }
    }

    // Case 3: Active sendId unclear handoff whose hash IS live in mempool, while a reseed at nonce 1
    // contains ONLY an absent sibling hash (omitting the sendId hash): recordUncertainNonce folds in
    // the active sendId hash so settlement finds it live and keeps nonce 1 taken (next send = 2).
    {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      engine.setHandOverHook(async () => {});
      node.drops = /\/propagate$/;
      let liveSendHash = "";
      try {
        await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-folded-live" });
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
        liveSendHash = String(err?.data?.hash ?? "");
      } finally {
        node.drops = null;
        engine.setHandOverHook(null);
      }
      stubMempool([liveSendHash]);
      engine.seedMoonlightNonces([
        { hash: "0xold_absent_only_1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
      ]);
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce)).toBe("2");
    }

    // Case 4: Cached unconfirmed nonce 2 reseeded with live submitted(1) + absent unknown(2) in EITHER order:
    // stepping down from absent nonce 2 must still verify live submitted(1) and keep nonce 1 taken (next send = 2).
    for (const order of ["low-first", "high-first"]) {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      stubMempool(["0xlive_1"]);
      engine.seedMoonlightNonces([
        { hash: "0xabsent_2", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "2" },
      ]);
      const lowRec = { hash: "0xlive_1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" };
      const highRec = { hash: "0xabsent_2", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "2" };
      engine.seedMoonlightNonces(order === "low-first" ? [lowRec, highRec] : [highRec, lowRec]);
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce), `step-down into live nonce 1 (${order})`).toBe("2");
    }
  });

  it("forgetHandedOver preserves live siblings and confirmed nonces, and avoids permanent gaps below higher uncertain nonces", async () => {
    await addNode(HOSTILE, 2);
    const answers = node.fetch;

    // 1. Releasing an absent sendId handoff at nonce 1 while a live sibling exists at nonce 1
    // must keep nonce 1 in uncertainNonces so settlement checks the live sibling (next send = 2).
    {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      stubMempool(["0xlive_sibling_after_forget"]);
      engine.setHandOverHook(async () => {});
      node.drops = /\/propagate$/;
      let absentHash = "";
      try {
        await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-forget-with-sibling" });
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
        absentHash = String(err?.data?.hash ?? "");
      } finally {
        node.drops = null;
        engine.setHandOverHook(null);
      }
      engine.seedMoonlightNonces([
        { hash: "0xlive_sibling_after_forget", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
        { hash: absentHash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
      ]);
      expect(engine.forgetHandedOver({ sendId: "send-forget-with-sibling" })).toEqual({ forgotten: true });
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce)).toBe("2");
    }

    // 2. Releasing a lower sendId handoff at nonce 1 while an absent tx is seeded at nonce 2
    // must NOT strand a permanent floor=1 gap: settling nonce 2 absent frees nonce 1 cleanly.
    {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      stubMempool([]);
      engine.setHandOverHook(async () => {});
      node.drops = /\/propagate$/;
      try {
        await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-lower-forgotten" });
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
      } finally {
        node.drops = null;
        engine.setHandOverHook(null);
      }
      engine.seedMoonlightNonces([
        { hash: "0xabsent_higher_2", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "2" },
      ]);
      expect(engine.forgetHandedOver({ sendId: "send-lower-forgotten" })).toEqual({ forgotten: true });
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce)).toBe("1");
    }

    // 3. Confirmed-floor guard on forgetHandedOver: once settlement observes the sendId hash in
    // mempool (confirming nonce 1) and the next send aborts before propagation, a later
    // forgetHandedOver({ sendId }) must NOT decrement confirmed nonce 1.
    {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      engine.setHandOverHook(async () => {});
      node.drops = /\/propagate$/;
      let seenHash = "";
      try {
        await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-confirmed-before-forget" });
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
        seenHash = String(err?.data?.hash ?? "");
      } finally {
        node.drops = null;
        engine.setHandOverHook(null);
      }
      stubMempool([seenHash]);
      engine.seedMoonlightNonces([
        { hash: seenHash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
      ]);
      // Next send runs settleUncertainNonce (confirming nonce 1 via mempool), then aborts before propagate.
      engine.setPrePropagateFence(() => false);
      try {
        await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow();
      } finally {
        engine.setPrePropagateFence(null);
      }
      // Now mempool looks empty and waitingSends calls forgetHandedOver: confirmed nonce 1 must stay protected.
      stubMempool([]);
      expect(engine.forgetHandedOver({ sendId: "send-confirmed-before-forget" })).toEqual({ forgotten: true });
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce)).toBe("2");
    }

    // 4. Active sendId at nonce 1 + uncertain non-sendId call at nonce 2:
    // - without reseeding nonce 1, settling absent nonce 2 stops at active sendId (next send = 2);
    // - after reseeding nonce 1 with both hashes absent, settling clears both and marks sendId gone.
    for (const reseedNonce1 of [false, true]) {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      stubMempool([]);
      engine.setHandOverHook(async () => {});
      node.drops = /\/propagate$/;
      try {
        await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: `send-stepdown-${reseedNonce1}` });
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
      }
      try {
        await engine.sendTransaction(KINDS["a public contract call, as Sozu's and a token's"]());
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
      } finally {
        node.drops = null;
        engine.setHandOverHook(null);
      }
      if (reseedNonce1) {
        engine.seedMoonlightNonces([
          { hash: "0xold_absent_1", nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
        ]);
      }
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce), `stepdown reseedNonce1=${reseedNonce1}`).toBe(reseedNonce1 ? "1" : "2");
      if (reseedNonce1) {
        await expect(engine.resendSend({ sendId: `send-stepdown-${reseedNonce1}` })).rejects.toMatchObject({
          data: { sent: false, gone: true },
        });
      }
    }

    // 5. Forgetting a seeded sendId with no remaining sibling immediately removes its hash
    // from uncertainNonces so lastOwnNonce clears and the next send allocates nonce 1 even if GraphQL is down.
    {
      engine.lock();
      await engine.unlockWithMnemonic(MNEMONIC);
      const walletId = engine.getAccounts()[0];
      engine.setHandOverHook(async () => {});
      node.drops = /\/propagate$/;
      let hash = "";
      try {
        await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-forget-clears-bucket" });
      } catch (err) {
        expect(err?.data?.sent).toBe("unknown");
        hash = String(err?.data?.hash ?? "");
      } finally {
        node.drops = null;
        engine.setHandOverHook(null);
      }
      engine.seedMoonlightNonces([
        { hash, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
      ]);
      expect(engine.forgetHandedOver({ sendId: "send-forget-clears-bucket" })).toEqual({ forgotten: true });
      expect(engine.lastOwnNonce({ profileIndex: 0 })).toEqual({ nonce: null });
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/graphql/query")) return new Response("unavailable", { status: 503 });
        return answers(input, init);
      });
      const next = await engine.sendTransaction(KINDS["a public transfer"]());
      expect(String(next.nonce)).toBe("1");
    }
  });

  it("interrupted settlement (A absent, B unknown) preserves A in entry and clears unclearSends cleanly on full absent pass", async () => {
    await addNode(HOSTILE, 2);
    const answers = node.fetch;
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    const walletId = engine.getAccounts()[0];
    engine.setHandOverHook(async () => {});
    node.drops = /\/propagate$/;
    let hashA = "";
    try {
      await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-interrupted-settle" });
    } catch (err) {
      expect(err?.data?.sent).toBe("unknown");
      hashA = String(err?.data?.hash ?? "");
    } finally {
      node.drops = null;
      engine.setHandOverHook(null);
    }
    const hashB = "0xsibling_interrupted_b";
    // Seed A first then B so settlement checks A before B.
    engine.seedMoonlightNonces([
      { hash: hashA, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
      { hash: hashB, nodeUrl: HOSTILE, walletId, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
    ]);

    // Attempt 1: A returns absent, B returns HTTP 500 (unknown), and send aborts before handoff.
    let failB = true;
    vi.stubGlobal("fetch", async (input, init) => {
      const url = String(input);
      if (url.endsWith("/on/graphql/query")) {
        const body = String(init?.body ?? "");
        if (failB && body.includes(hashB)) {
          return new Response("node blip", { status: 500 });
        }
        return new Response(JSON.stringify({ tx: null, mempoolTx: null }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/on\/account:[^/]+\/status$/.test(url)) {
        return new Response(JSON.stringify({ nonce: Number(node.balance.nonce) }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return answers(input, init);
    });
    engine.setPrePropagateFence(() => false);
    try {
      await expect(engine.sendTransaction(KINDS["a public transfer"]())).rejects.toThrow();
    } finally {
      engine.setPrePropagateFence(null);
    }

    // Attempt 2: both A and B now return absent; settlement must re-check both, clear A from unclearSends,
    // allocate nonce 1, and mark send-interrupted-settle gone on resendSend.
    failB = false;
    const next = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(next.nonce)).toBe("1");
    await expect(engine.resendSend({ sendId: "send-interrupted-settle" })).rejects.toMatchObject({
      data: { sent: false, gone: true },
    });
  });

  it("keepUnclear eviction hands off the oldest unclear send to uncertainNonces so its live nonce is not reused", async () => {
    await addNode(HOSTILE, 2);
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    engine.setHandOverHook(async () => {});
    node.drops = /\/propagate$/;
    let oldestHash = "";
    try {
      for (let i = 1; i <= 17; i += 1) {
        try {
          await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: `evict-${i}` });
        } catch (err) {
          expect(err?.data?.sent).toBe("unknown");
          if (i === 1) oldestHash = String(err?.data?.hash ?? "");
        }
      }
    } finally {
      node.drops = null;
      engine.setHandOverHook(null);
    }
    expect(oldestHash).toBeTruthy();
    // Evicted send #1 is no longer in unclearSends.
    await expect(engine.resendSend({ sendId: "evict-1" })).rejects.toMatchObject({
      data: { sent: false, gone: true },
    });
    // Forget sends #2..#17 while send #1 remains live in the mempool.
    for (let i = 2; i <= 17; i += 1) {
      expect(engine.forgetHandedOver({ sendId: `evict-${i}` })).toEqual({ forgotten: true });
    }
    stubMempool([oldestHash]);
    // Because send #1 was handed off to uncertainNonces on eviction, nonce 1 stays held (next send = 2).
    const next = await engine.sendTransaction(KINDS["a public transfer"]());
    expect(String(next.nonce)).toBe("2");
  });

  it("removeWallet forgets pinnedNonces, uncertainNonces, and unclearSends for the removed wallet", async () => {
    const OTHER_MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    await addNode(HOSTILE, 2);
    let liveMempool = [];
    stubPresence(body => presence(body, liveMempool));

    const removeAndReaddW1 = async () => {
      await engine.switchWallet({ walletKey: "w2" });
      engine.removeWallet({ walletKey: "w1" });
      engine.addWallet({ walletKey: "w1", n: 1, mnemonic: MNEMONIC });
      await engine.switchWallet({ walletKey: "w1" });
    };

    // 1. pinnedNonces (confirmed send at nonce 1) cleared on removeWallet.
    engine.lock();
    await engine.unlockWallets({
      wallets: [
        { id: "w1", n: 1, mnemonic: MNEMONIC },
        { id: "w2", n: 2, mnemonic: OTHER_MNEMONIC },
      ],
      walletKey: "w1",
    });
    const walletId1 = engine.getAccounts()[0];
    liveMempool = [];
    expect(String((await engine.sendTransaction(KINDS["a public transfer"]())).nonce)).toBe("1");
    await removeAndReaddW1();
    engine.seedMoonlightNonces([
      { hash: "0xold_absent_after_remove", nodeUrl: HOSTILE, walletId: walletId1, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    expect(String((await engine.sendTransaction(KINDS["a public transfer"]())).nonce)).toBe("1");

    // 2. uncertainNonces cleared on removeWallet (surviving live hash in mempool must not linger after re-add).
    engine.lock();
    await engine.unlockWallets({
      wallets: [
        { id: "w1", n: 1, mnemonic: MNEMONIC },
        { id: "w2", n: 2, mnemonic: OTHER_MNEMONIC },
      ],
      walletKey: "w1",
    });
    liveMempool = ["0xlive_uncertain_before_remove"];
    engine.seedMoonlightNonces([
      { hash: "0xlive_uncertain_before_remove", nodeUrl: HOSTILE, walletId: walletId1, profileIndex: 0, privacy: "public", status: "submitted", nonce: "1" },
    ]);
    await removeAndReaddW1();
    engine.seedMoonlightNonces([
      { hash: "0xabsent_after_remove_2", nodeUrl: HOSTILE, walletId: walletId1, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    expect(String((await engine.sendTransaction(KINDS["a public transfer"]())).nonce)).toBe("1");

    // 3. unclearSends cleared on removeWallet (cannot be resent or hold nonce after re-add).
    engine.lock();
    await engine.unlockWallets({
      wallets: [
        { id: "w1", n: 1, mnemonic: MNEMONIC },
        { id: "w2", n: 2, mnemonic: OTHER_MNEMONIC },
      ],
      walletKey: "w1",
    });
    engine.setHandOverHook(async () => {});
    node.drops = /\/propagate$/;
    let unclearW1Hash = "";
    try {
      await engine.sendTransaction({ ...KINDS["a public transfer"](), sendId: "send-removed-wallet" });
    } catch (err) {
      expect(err?.data?.sent).toBe("unknown");
      unclearW1Hash = String(err?.data?.hash ?? "");
    } finally {
      node.drops = null;
      engine.setHandOverHook(null);
    }
    liveMempool = [unclearW1Hash];
    await removeAndReaddW1();
    await expect(engine.resendSend({ sendId: "send-removed-wallet" })).rejects.toMatchObject({
      data: { sent: false, gone: true },
    });
    engine.seedMoonlightNonces([
      { hash: "0xabsent_after_remove_3", nodeUrl: HOSTILE, walletId: walletId1, profileIndex: 0, privacy: "public", status: "unknown", nonce: "1" },
    ]);
    expect(String((await engine.sendTransaction(KINDS["a public transfer"]())).nonce)).toBe("1");
  });

  it("does not permanently freeze Phoenix notes on ambiguous propagate errors, reserves on success, and fences against reset epoch", async () => {
    const store = await import("./shieldedStore.js");
    await unlockOn(HOSTILE, 2);
    const walletId = engine.getAccounts()[0];
    const nf = new Uint8Array(32).fill(0x5a);
    const nfHex = "5a".repeat(32);
    await store.putNotesMap(HOSTILE, walletId, 0, new Map([[nf, new Uint8Array(632)]]));

    const makeMockBuilder = (hashHex) => {
      const built = {
        buffer: new Uint8Array([1, 2, 3, 4]),
        hash: hashHex,
        nullifiers: [nf],
      };
      const builder = {
        gas: () => builder,
        memo: () => builder,
        obfuscated: () => builder,
        build: async () => built,
      };
      return builder;
    };

    const asSpy = vi.spyOn(Bookkeeper.prototype, "as").mockImplementation(() => ({
      unshield: () => makeMockBuilder("0xphoenix_unclear"),
    }));

    const answers = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/on/transactions/propagate")) {
        throw new TypeError("Connection closed before answer");
      }
      return answers(input, init);
    });

    await expect(
      engine.sendTransaction({ kind: "unshield", amount: "1000", gas: GAS })
    ).rejects.toThrow();

    // Ambiguous network error must NOT permanently freeze spendable Phoenix notes.
    expect(await store.getPendingNullifiersForTx(HOSTILE, walletId, 0, "0xphoenix_unclear")).toEqual([]);
    const spendableHexes = [...(await store.getSpendableNotesMap(HOSTILE, walletId, 0)).keys()].map((k) =>
      Array.from(k, (b) => b.toString(16).padStart(2, "0")).join("")
    );
    expect(spendableHexes).toContain(nfHex);

    // On confirmed propagation, nullifiers are reserved; if a wallet reset bumped the
    // durable shielded epoch during propagate, the stale reservation is aborted atomically.
    asSpy.mockImplementation(() => ({
      unshield: () => makeMockBuilder("0xphoenix_reset_race"),
    }));
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/on/transactions/propagate")) {
        await store.clearShieldedStore();
      }
      return answers(input, init);
    });

    await engine.sendTransaction({ kind: "unshield", amount: "1000", gas: GAS });
    expect(await store.getPendingNullifiersForTx(HOSTILE, walletId, 0, "0xphoenix_reset_race")).toEqual([]);

    // Normal confirmed propagation reserves pending nullifiers.
    await store.putNotesMap(HOSTILE, walletId, 0, new Map([[nf, new Uint8Array(632)]]));
    asSpy.mockImplementation(() => ({
      unshield: () => makeMockBuilder("0xphoenix_ok"),
    }));
    vi.stubGlobal("fetch", answers);

    await engine.sendTransaction({ kind: "unshield", amount: "1000", gas: GAS });
    expect(await store.getPendingNullifiersForTx(HOSTILE, walletId, 0, "0xphoenix_ok")).toEqual([nfHex]);

    // With a host pending-nullifier fence (web mode), synchronous lock() (e.g. pagehide
    // or cross-tab takeover) during confirmed propagation STILL reserves the spent nullifiers
    // in IndexedDB so another tab cannot select those still-pending notes again, while
    // destructive reset, wallet removal, or fence invalidation aborts the write cleanly.
    const nf2 = new Uint8Array(32).fill(0x6b);
    const nf2Hex = "6b".repeat(32);
    const makeUnshield = (hashHex, nullifier) => ({
      unshield: () => {
        const built = { buffer: new Uint8Array([1, 2, 3, 4]), hash: hashHex, nullifiers: [nullifier] };
        const builder = { gas: () => builder, memo: () => builder, obfuscated: () => builder, build: async () => built };
        return builder;
      },
    });
    let allowPending = true;
    engine.setPendingNullifierFence(() => () => allowPending);
    try {
      // 1) Non-destructive lock() mid-propagate -> confirmed reservation MUST persist & hide note.
      await store.clearNotes(HOSTILE, walletId, 0);
      await store.putNotesMap(HOSTILE, walletId, 0, new Map([[nf2, new Uint8Array(632)]]));
      asSpy.mockImplementation(() => makeUnshield("0xphoenix_pagehide_lock", nf2));
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/transactions/propagate")) {
          engine.lock();
        }
        return answers(input, init);
      });
      await engine.sendTransaction({ kind: "unshield", amount: "1000", gas: GAS });
      expect(await store.getPendingNullifiersForTx(HOSTILE, walletId, 0, "0xphoenix_pagehide_lock")).toEqual([nf2Hex]);
      expect((await store.getSpendableNotesMap(HOSTILE, walletId, 0)).size).toBe(0);

      // 2) Wallet removal (forgetWalletNotes) mid-propagate -> per-wallet epoch bump aborts write
      //    for the removed wallet without bumping the global epoch or another wallet's epoch.
      await engine.unlockWithMnemonic(MNEMONIC);
      await store.clearNotes(HOSTILE, walletId, 0);
      await store.putNotesMap(HOSTILE, walletId, 0, new Map([[nf2, new Uint8Array(632)]]));
      const globalBefore = await store.getShieldedEpoch();
      const otherBefore = await store.getWalletShieldedEpoch("other-wallet-id");
      asSpy.mockImplementation(() => makeUnshield("0xphoenix_wallet_removed", nf2));
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/transactions/propagate")) {
          engine.lock();
          await store.forgetWalletNotes(walletId);
        }
        return answers(input, init);
      });
      await engine.sendTransaction({ kind: "unshield", amount: "1000", gas: GAS });
      expect(await store.getPendingNullifiersForTx(HOSTILE, walletId, 0, "0xphoenix_wallet_removed")).toEqual([]);
      expect(await store.getShieldedEpoch()).toBe(globalBefore);
      expect(await store.getWalletShieldedEpoch("other-wallet-id")).toBe(otherBefore);

      // 3) Host fence flips false (reset / storage clear) mid-propagate -> writes nothing.
      await engine.unlockWithMnemonic(MNEMONIC);
      await store.clearNotes(HOSTILE, walletId, 0);
      await store.putNotesMap(HOSTILE, walletId, 0, new Map([[nf2, new Uint8Array(632)]]));
      asSpy.mockImplementation(() => makeUnshield("0xphoenix_fence_cleared", nf2));
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/transactions/propagate")) {
          allowPending = false;
          engine.lock();
        }
        return answers(input, init);
      });
      await engine.sendTransaction({ kind: "unshield", amount: "1000", gas: GAS });
      expect(await store.getPendingNullifiersForTx(HOSTILE, walletId, 0, "0xphoenix_fence_cleared")).toEqual([]);
    } finally {
      engine.setPendingNullifierFence(null);
      vi.stubGlobal("fetch", answers);
    }
  });

  it("runs _onBeforePropagate through real submission + dappRpc before /propagate (fails closed on store/fence failure, drops on refusal, upgrades on success, survives mid-propagate stall)", async () => {
    await unlockOn(HOSTILE, 2);
    const txStore = await import("./txStore.js");
    const { createDappRpc } = await import("./dappRpc.js");
    const { approveOrigin } = await import("./permissions.js");
    const { STORAGE_KEYS, storage } = await import("./storage.js");
    await txStore.clearTxs();
    await storage.set({ [STORAGE_KEYS.VAULT]: { v: 1 } });

    const walletId = engine.getAccounts()[0];
    const origin = "https://bridge.testnet.dusk.network";
    await approveOrigin(origin, { profileId: `account:0:${walletId}`, accountIndex: 0, grants: { publicAccount: true } }, walletId);

    const answers = node.fetch;
    let propagateCalls = 0;
    let fenceOk = true;
    let putShouldFail = false;
    let beforeBroadcastHook = null;

    const makeRpc = () =>
      createDappRpc({
        engineCall: async (method, params) => {
          if (method === "dusk_sendTransaction") {
            const { txEpoch: _e, ...rest } = params;
            const r = await engine.sendTransaction(rest);
            return { hash: r.hash, nonce: r.nonce?.toString?.() };
          }
          if (method === "dusk_getCachedGasPrice") return { average: 1, median: 1 };
          throw new Error(`unexpected ${method}`);
        },
        ensureEngineConfigured: async () => {},
        getEngineStatus: async () => ({ isUnlocked: true, accounts: engine.getAccounts(), addresses: engine.getAddresses(), selectedAccountIndex: 0 }),
        getEngineStatusStrict: async () => ({ isUnlocked: true, accounts: engine.getAccounts(), addresses: engine.getAddresses(), selectedAccountIndex: 0 }),
        invalidateEngineConfig: () => {},
        requestUserApproval: async () => null,
        cancelPendingApprovals: () => {},
        sendOutcome: () => {},
        siteWalletId: async () => walletId,
        notifyTxSubmitted: async () => {},
        readCurrent: (fn) => fn(),
        siteNames: async () => new Map(),
        handOverRequestLink: async () => {},
        broadcastChainChangedAll: async () => {},
        putTxMeta: (h, meta, opts) => (putShouldFail ? Promise.resolve(false) : txStore.putTxMeta(h, meta, { ...opts, lock: false, useDefaultFence: false })),
        patchTxMeta: (h, patch, opts) => txStore.patchTxMeta(h, patch, { ...opts, lock: false, useDefaultFence: false }),
        dropUnclearTxMeta: (h, opts) => txStore.dropUnclearTxMeta(h, { ...opts, lock: false, useDefaultFence: false }),
        handedOverTx: engine.handedOverTx,
        walletVersion: () => "0.4.1",
      });

    const rpc = makeRpc();
    const txParams = () => ({ kind: "transfer", privacy: "public", to: walletId, amount: "1000", gas: GAS });

    engine.setPrePropagateFence(() => fenceOk);
    try {
      // 1) putTxMeta returns false -> propagate MUST NOT be called, error has sent: false, txStore stays empty.
      propagateCalls = 0;
      putShouldFail = true;
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/transactions/propagate")) propagateCalls += 1;
        return answers(input, init);
      });
      const putErr = await rpc(origin, { method: "dusk_sendTransaction", params: txParams() }).catch((e) => e);
      expect(putErr).toBeInstanceOf(Error);
      expect(putErr?.data?.sent).toBe(false);
      expect(propagateCalls).toBe(0);
      expect(await txStore.listTxs({ walletId })).toEqual([]);
      putShouldFail = false;

      // 2) prePropagateFence flips false DURING _onBeforePropagate -> propagate MUST NOT be called, sent: false, pre-recorded unknown entry dropped.
      propagateCalls = 0;
      fenceOk = true;
      beforeBroadcastHook = async () => {
        fenceOk = false;
      };
      const fenceErr = await rpc(origin, { method: "dusk_sendTransaction", params: txParams() }, { onBeforeBroadcast: beforeBroadcastHook }).catch((e) => e);
      expect(fenceErr).toBeInstanceOf(Error);
      expect(fenceErr?.data?.sent).toBe(false);
      expect(propagateCalls).toBe(0);
      expect(await txStore.listTxs({ walletId })).toEqual([]);
      fenceOk = true;
      beforeBroadcastHook = null;

      // 3) Clean node refusal at /propagate -> sent: false, pre-recorded unknown entry is dropped.
      propagateCalls = 0;
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/transactions/propagate")) {
          propagateCalls += 1;
          return new Response(
            JSON.stringify({ error: `Invalid input: Tx ${"00".repeat(32)} not accepted: this transaction is invalid` }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        return answers(input, init);
      });
      const refErr = await rpc(origin, { method: "dusk_sendTransaction", params: txParams() }).catch((e) => e);
      expect(refErr).toBeInstanceOf(Error);
      expect(refErr?.data?.sent).toBe(false);
      expect(propagateCalls).toBe(1);
      expect(await txStore.listTxs({ walletId })).toEqual([]);

      // 4) Mid-propagate stall (simulating popup closed while /propagate is in flight) ->
      //    txStore ALREADY holds status: "unknown" with signedTx, nonce, account BEFORE /propagate finishes,
      //    and on success it upgrades to status: "submitted" with signedTx stripped.
      propagateCalls = 0;
      let releasePropagate;
      let seenAtPropagate = null;
      vi.stubGlobal("fetch", async (input, init) => {
        if (String(input).endsWith("/on/transactions/propagate")) {
          propagateCalls += 1;
          seenAtPropagate = await txStore.listTxs({ walletId });
          await new Promise((r) => {
            releasePropagate = r;
          });
        }
        return answers(input, init);
      });
      let broadcastedHash = "";
      const sendPromise = rpc(
        origin,
        { method: "dusk_sendTransaction", params: txParams() },
        {
          onBeforeBroadcast: async ({ hash }) => {
            broadcastedHash = hash;
          },
        }
      );
      await vi.waitFor(() => expect(typeof releasePropagate).toBe("function"));
      expect(propagateCalls).toBe(1);
      expect(broadcastedHash).toBeTruthy();
      expect(seenAtPropagate).toHaveLength(1);
      expect(seenAtPropagate[0]).toMatchObject({
        hash: broadcastedHash,
        status: "unknown",
        account: walletId,
        origin,
      });
      expect(typeof seenAtPropagate[0].signedTx).toBe("string");
      expect(seenAtPropagate[0].signedTx.length).toBeGreaterThan(10);
      expect(seenAtPropagate[0].nonce).toBeTruthy();

      // Now let /propagate succeed -> record upgrades to "submitted" and strips signedTx.
      releasePropagate();
      const done = await sendPromise;
      expect(done.hash).toBe(broadcastedHash);
      const afterSuccess = await txStore.getTxMeta(broadcastedHash);
      expect(afterSuccess).toMatchObject({ status: "submitted", origin });
      expect(afterSuccess.signedTx).toBeUndefined();
    } finally {
      engine.setPrePropagateFence(null);
      vi.stubGlobal("fetch", answers);
    }
  });
});

// The extension's engine page (runtime.js, Chrome's offscreen document or Firefox's engine tab), with the real
// engine: a site's send asks the background, by the one-off ID its call carries, to keep it as signed before it's
// handed to the node, and nothing's handed over without the background's word that it's kept (rpc.js keeps it).
describe("a site's send from the extension's engine page", () => {
  let propagated;

  beforeEach(async () => {
    await unlockOn(TESTNET);
    propagated = [];
    const answers = node.fetch;
    vi.stubGlobal("fetch", async (input, init) => {
      if (String(input).endsWith("/on/transactions/propagate")) propagated.push(new Uint8Array(init.body));
      return answers(input, init);
    });
  });

  afterEach(() => {
    vi.doUnmock("../platform/extensionApi.js");
  });

  // The engine page as the extension loads it, the background answering its asks as `answer` does.
  async function enginePage(answer) {
    const asked = [];
    const addListener = vi.fn();
    vi.doMock("../platform/extensionApi.js", () => ({
      getExtensionApi: () => ({ runtime: { onMessage: { addListener } } }),
      runtimeSendMessage: vi.fn(async (message) => {
        if (message?.type !== "DUSK_ENGINE_PRE_PROPAGATE") return undefined;
        asked.push({ ...message, handedOverBefore: propagated.length });
        return answer(message);
      }),
      tabsGetCurrent: vi.fn(async () => undefined),
    }));
    await import("../engine/runtime.js");
    const listener = addListener.mock.calls[0][0];
    // The engine the background binds its calls to, by the ID it says.
    const { engineInstanceId } = await new Promise((resolve) => listener({ type: "DUSK_ENGINE_PING", tabId: null }, {}, resolve));
    const send = (params) =>
      new Promise((resolve) => listener({ type: "DUSK_ENGINE_CALL", id: "send", engineInstanceId, method: "dusk_sendTransaction", params }, {}, resolve));
    return { asked, send, engineInstanceId };
  }

  it("is handed to the node only once the background said it's kept, by its call's ID, as it was signed", async () => {
    const { bytesToHex } = await import("./bytes.js");
    const { asked, send, engineInstanceId } = await enginePage(() => ({ ok: true }));

    const response = await send({ ...KINDS["a public transfer"](), txEpoch: 3, _prePropagateId: "call-1" });
    expect(response.error).toBeUndefined();
    const { hash, nonce } = response.result;
    expect(asked).toEqual([
      { type: "DUSK_ENGINE_PRE_PROPAGATE", id: "call-1", engineInstanceId, hash, hex: expect.stringMatching(/^[0-9a-f]+$/), nonce, account: engine.getAccounts()[0], profileIndex: 0, handedOverBefore: 0 },
    ]);
    // What the background kept is what the node got.
    expect(propagated).toHaveLength(1);
    expect(asked[0].hex).toBe(bytesToHex(propagated[0]));
  });

  it.each([
    ["refuses it", () => ({ ok: false })],
    ["says nothing", () => undefined],
    ["can't be reached", () => { throw new Error("Could not establish connection. Receiving end does not exist."); }],
  ])("hands nothing to the node where the background %s, and says nothing went", async (_scenario, answer) => {
    const { asked, send } = await enginePage(answer);

    const response = await send({ ...KINDS["a public transfer"](), txEpoch: 3, _prePropagateId: "call-2" });
    expect(response.error).toMatchObject({ data: { sent: false } });
    expect(asked).toHaveLength(1);
    expect(propagated).toEqual([]);
  });
});
