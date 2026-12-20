import { afterEach, describe, expect, it, vi } from "vitest";

describe("txLifecycle reconciliation", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  function mockFetchJson(...responses) {
    const fetchMock = vi.fn();
    for (const body of responses) {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify(body),
      });
    }
    globalThis.fetch = fetchMock;
    return fetchMock;
  }

  it("classifies finalized success", async () => {
    mockFetchJson({ tx: { id: "abc", err: null } });
    const { classifyTxPresence } = await import("./txLifecycle.js");

    await expect(classifyTxPresence("https://node.example", "abc")).resolves.toMatchObject({
      state: "executed_success",
      tx: { id: "abc" },
    });
  });

  it("classifies finalized failure", async () => {
    mockFetchJson({ tx: { id: "abc", err: "OutOfGas" } });
    const { classifyTxPresence } = await import("./txLifecycle.js");

    await expect(classifyTxPresence("https://node.example", "abc")).resolves.toMatchObject({
      state: "executed_failed",
      error: "OutOfGas",
    });
  });

  const legacy = { errors: [{ message: 'Unknown field "mempoolTx" on type "Query". Did you mean "mempoolTxs"?' }] };
  const full = Array.from({ length: 100 }, (_, i) => ({ id: i.toString(16).padStart(64, "0") }));

  it("finds a transaction past the first page by hash without requiring a state field", async () => {
    const { classifyTxPresence } = await import("./txLifecycle.js");
    const id = "ab".repeat(32);
    const pool = [...full, { id }];
    const fetch = mockFetchJson({ tx: null }, { mempoolTx: pool[100], mempoolTxs: pool.slice(0, 100) });
    await expect(classifyTxPresence("https://node.example", id)).resolves.toEqual({ state: "mempool", tx: { id } });
    expect(fetch.mock.calls[1][1].body).toBe(`query { mempoolTx(hash: "${id}") { id } }`);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("handles standard GraphQL data envelope for explicit misses", async () => {
    const { classifyTxPresence } = await import("./txLifecycle.js");
    mockFetchJson({ data: { tx: null } }, { data: { mempoolTx: null } });
    await expect(classifyTxPresence("https://node.example", "abc")).resolves.toEqual({ state: "not_found" });
  });

  it.each([
    {}, { mempoolTx: {} }, { mempoolTx: { id: "other" } },
    legacy,
    { errors: [{ message: 'Cannot query field "mempoolTx" on type "Query".' }] },
    { errors: [{ message: 'Unknown field "mempoolTxs" on type "Query".' }] },
    { errors: [{ message: "mempoolTx unavailable" }], mempoolTx: null },
    { errors: [...legacy.errors, { message: "Request failed" }] },
    legacy.errors,
  ])("stays unavailable without falling back to mempoolTxs on failed or malformed lookups %#", async (reply) => {
    const { classifyTxPresence } = await import("./txLifecycle.js");
    const { txRecoveryReasonLabel } = await import("../ui/popup/views/txDisplay.js");
    const fetch = mockFetchJson({ tx: null }, reply, { mempoolTxs: [] });
    const presence = await classifyTxPresence("https://node.example", "abc");
    expect(presence.state).toBe("unavailable");
    expect(fetch).toHaveBeenCalledTimes(2);
    if (reply && !Array.isArray(reply) && !reply.errors) {
      expect(txRecoveryReasonLabel(presence.error)).toBe("The wallet could not complete the latest network status check.");
    }
  });

  it("never releases a nonce on HTTP error HTML pages or non-JSON 200 responses, and keeps friendly error labels", async () => {
    const { classifyTxPresence, handedOverState } = await import("./txLifecycle.js");
    const { txRecoveryReasonLabel } = await import("../ui/popup/views/txDisplay.js");

    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ tx: null }) })
      .mockResolvedValueOnce({ ok: false, status: 502, text: async () => "<html><body>502 Bad Gateway</body></html>" });
    const badGateway = await classifyTxPresence("https://node.example", "abc");
    expect(badGateway).toEqual({ state: "unavailable", error: "GraphQL request failed (502)" });
    expect(txRecoveryReasonLabel(badGateway.error)).toBe("The wallet could not complete the latest network status check.");

    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ tx: null }) })
      .mockResolvedValueOnce({ ok: true, text: async () => "not json" });
    const badJson = await classifyTxPresence("https://node.example", "abc");
    expect(badJson).toEqual({ state: "unavailable", error: "GraphQL response was not valid JSON" });
    expect(txRecoveryReasonLabel(badJson.error)).toBe("The wallet could not complete the latest network status check.");

    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: { tx: null } }))
      .mockResolvedValueOnce(Response.json(legacy.errors, { status: 400 }));
    await expect(handedOverState("https://node.example", { hash: "abc", account: "sender", nonce: 1n })).resolves.toEqual({ state: "unknown" });
  });

  it("never falls back on a transport failure mentioning the field", async () => {
    const { classifyTxPresence } = await import("./txLifecycle.js");
    const fetch = mockFetchJson({ tx: null }).mockRejectedValueOnce(new Error(legacy.errors[0].message));
    await expect(classifyTxPresence("https://node.example", "abc")).resolves.toMatchObject({ state: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("requires an explicit chain miss before checking the pool", async () => {
    const { classifyTxPresence } = await import("./txLifecycle.js");
    const fetch = mockFetchJson({}, { mempoolTx: null });
    await expect(classifyTxPresence("https://node.example", "abc")).resolves.toMatchObject({ state: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves large GraphQL integers and derives actual fee", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({
        tx: {
          id: "abc",
          err: null,
          memo: "value: 9007199254740993, unchanged",
          gasSpent: "9007199254740993",
          blockHash: "block-1",
          blockHeight: "18446744073709551615",
          blockTimestamp: "1753000000",
          tx: { gasPrice: "2" },
        },
      }).replace('"9007199254740993"', "9007199254740993"),
    });
    const { classifyTxPresence, finalizedTxMetadata } = await import("./txLifecycle.js");

    const presence = await classifyTxPresence("https://node.example", "abc");
    expect(presence.tx.memo).toBe("value: 9007199254740993, unchanged");
    expect(finalizedTxMetadata(presence.tx)).toMatchObject({
      gasSpent: "9007199254740993",
      gasPrice: "2",
      feePaid: "18014398509481986",
      blockHeight: "18446744073709551615",
      finalizedAt: 1_753_000_000_000,
    });
  });

  it("classifies unavailable when GraphQL fails", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 });
    const { classifyTxPresence } = await import("./txLifecycle.js");

    await expect(classifyTxPresence("https://node.example", "abc")).resolves.toMatchObject({
      state: "unavailable",
    });
  });

  // Chen's: a payment handed over as the Wi-Fi died, which the node never had, was said to "may still have reached
  // the network". Where it stands is asked of the node: its chain, its mempool, and the account's nonce.
  describe("where a public transaction handed over without a clear answer stands", () => {
    const tx = { hash: "abc", account: "chen-account", nonce: "131" };
    const status = (nonce) => ({ balance: 481844605, nonce, next_nonce: nonce + 1 });

    it("is in the chain, or in the node's mempool: it went", async () => {
      mockFetchJson({ tx: { id: "abc", err: null } });
      const { handedOverState } = await import("./txLifecycle.js");
      await expect(handedOverState("https://node.example", tx)).resolves.toMatchObject({ state: "in" });
      mockFetchJson({ tx: null }, { mempoolTx: { id: "abc" } });
      await expect(handedOverState("https://node.example", tx)).resolves.toMatchObject({ state: "in" });
    });

    it("is absent where neither has it and the account's nonce hasn't reached it: the node never had it", async () => {
      const fetchMock = mockFetchJson({ tx: null }, { mempoolTx: null }, status(130));
      const { handedOverState } = await import("./txLifecycle.js");
      await expect(handedOverState("https://node.example", tx)).resolves.toEqual({ state: "absent" });
      expect(String(fetchMock.mock.calls[2][0])).toBe("https://node.example/on/account:chen-account/status");
    });

    // Marek's: the browser died before a payment left it, and the account's next send took its nonce: it said "on
    // its way" for good. Not sent only once the account's transaction at its nonce is seen, and is another.
    const OTHER = "e7".repeat(32);
    const OWN = "ab".repeat(32);
    const made = Date.now() - 60_000;
    const head = { pair: { json: { last_block: [4860000, "aa"], last_finalized_block: [4859998, "bb"] } } };
    const sent = (...ids) => ({ h: { json: ids.map((origin, i) => ({ block_height: 4859990 + i, origin, events: [] })) } });
    const nonces = (...list) => Object.fromEntries(list.map((n, i) => [`t${i}`, { tx: { json: JSON.stringify({ type: "moonlight", sender: "chen-account", receiver: "someone", value: 1, nonce: n }) } }]));

    it("is replaced where neither has it, the account's nonce went past it, and its transaction at that nonce is another", async () => {
      const fetchMock = mockFetchJson({ tx: null }, { mempoolTx: null }, status(132), head, sent("c1".repeat(32), OTHER), nonces(130, 131));
      const { handedOverState } = await import("./txLifecycle.js");
      await expect(handedOverState("https://node.example", { ...tx, at: made })).resolves.toEqual({ state: "replaced", by: OTHER });
      // The account's own sends, from before the payment was made on.
      const history = String(fetchMock.mock.calls[4][1].body);
      expect(history).toContain('moonlightHistory(sender: "chen-account", fromBlock: ');
      expect(Number(history.match(/fromBlock: (\d+)/)[1])).toBeLessThan(4860000 - 6);
    });

    it("is used, which says nothing yet, where the account's nonce went past it with no transaction seen at its nonce", async () => {
      const { handedOverState } = await import("./txLifecycle.js");
      // The chain's list is behind: what it has of the account isn't at that nonce.
      mockFetchJson({ tx: null }, { mempoolTx: null }, status(131), head, sent("c1".repeat(32)), nonces(130));
      await expect(handedOverState("https://node.example", { ...tx, at: made })).resolves.toEqual({ state: "used" });
      // Nothing listed of it at all.
      mockFetchJson({ tx: null }, { mempoolTx: null }, status(131), head, { h: null });
      await expect(handedOverState("https://node.example", { ...tx, at: made })).resolves.toEqual({ state: "used" });
      // A node without the archive: it can't be told.
      mockFetchJson({ tx: null }, { mempoolTx: null }, status(131), head, { errors: [{ message: 'Unknown field "moonlightHistory" on type "Query".' }] });
      await expect(handedOverState("https://node.example", { ...tx, at: made })).resolves.toEqual({ state: "unknown" });
      // Its own, listed at that nonce before the lookup by its ID has it: it went.
      mockFetchJson({ tx: null }, { mempoolTx: null }, status(131), head, sent(OWN), nonces(131));
      await expect(handedOverState("https://node.example", { ...tx, hash: OWN, at: made })).resolves.toEqual({ state: "in" });
      // Not asked to prove it, as before the next send: used, nothing more looked for.
      const fetchMock = mockFetchJson({ tx: null }, { mempoolTx: null }, status(131));
      await expect(handedOverState("https://node.example", tx, { prove: false })).resolves.toEqual({ state: "used" });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("is unknown where the node can't be asked, or gives no nonce", async () => {
      const { handedOverState } = await import("./txLifecycle.js");
      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
      await expect(handedOverState("https://node.example", tx)).resolves.toEqual({ state: "unknown" });
      mockFetchJson({ tx: null }, { mempoolTx: null }, { balance: 1 });
      await expect(handedOverState("https://node.example", tx)).resolves.toEqual({ state: "unknown" });
      // Nothing to tell by without a nonce: never absent.
      mockFetchJson({ tx: null }, { mempoolTx: null });
      await expect(handedOverState("https://node.example", { hash: "abc" })).resolves.toEqual({ state: "unknown" });
    });
  });

  // Chen's: a payment that waited went out after she'd paid the same from her other phone. Before one goes out by
  // itself, the account's nonce now is read: its chain's, or past it, its own sends waiting in the node's mempool.
  describe("an account's nonce now", () => {
    const reply = (body) => ({ ok: true, text: async () => JSON.stringify(body) });
    const node = (status, mempool) => vi.fn(async (url, init) => (String(url).includes("/on/account:") ? reply(status) : /mempoolTxs/.test(String(init?.body)) ? mempool : reply({})));
    const json = (sender, nonce, type = "moonlight") => JSON.stringify({ type, sender, receiver: "someone", value: 1, nonce });

    it("is its chain's, or the last of its own transactions waiting in the node's mempool", async () => {
      const { accountNonceNow } = await import("./txLifecycle.js");
      const waiting = [{ id: "a", json: json("chen-account", 42) }, { id: "b", json: json("someone", 99) }, { id: "c", json: json("chen-account", 77, "phoenix") }, { id: "d", json: "not json" }];
      globalThis.fetch = node({ nonce: 41 }, reply({ mempoolTxs: waiting }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(42n);
      globalThis.fetch = node({ nonce: 41 }, reply({ mempoolTxs: [] }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(41n);
      // A mempool that can't be read: the chain's.
      globalThis.fetch = node({ nonce: 41 }, { ok: false, status: 500 });
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(41n);
    });

    it("uses next_nonce from account status even when mempoolTxs omits pending transactions past entry 100", async () => {
      const { accountNonceNow } = await import("./txLifecycle.js");
      // Pending transaction at nonce 42 sits past the 100-entry mempoolTxs page.
      globalThis.fetch = node({ nonce: 41, next_nonce: 43 }, reply({ mempoolTxs: full.map((tx) => ({ ...tx, json: json("someone", 1) })) }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(42n);
      // Even when mempoolTxs fails entirely, next_nonce preserves the pending nonce.
      globalThis.fetch = node({ nonce: 41, next_nonce: 44 }, { ok: false, status: 500 });
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(43n);
      // No pending transactions: next_nonce === nonce + 1 leaves nonce unchanged.
      globalThis.fetch = node({ nonce: 41, next_nonce: 42 }, reply({ mempoolTxs: [] }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(41n);
      // Edge cases: next_nonce 0 never underflows, u64::MAX never loses the chain nonce, higher mempoolTxs entry still wins.
      globalThis.fetch = node({ nonce: 0, next_nonce: 0 }, reply({ mempoolTxs: [] }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(0n);
      globalThis.fetch = node({ nonce: "18446744073709551615", next_nonce: "18446744073709551615" }, reply({ mempoolTxs: [] }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(18446744073709551615n);
      globalThis.fetch = node({ nonce: 41, next_nonce: 43 }, reply({ mempoolTxs: [{ id: "a", json: json("chen-account", 45) }] }));
      await expect(accountNonceNow("https://node.example", "chen-account")).resolves.toBe(45n);
    });

    it("can't be told where the node gives no nonce", async () => {
      const { accountNonceNow } = await import("./txLifecycle.js");
      globalThis.fetch = node({ balance: 1 }, reply({ mempoolTxs: [] }));
      await expect(accountNonceNow("https://node.example", "chen-account")).rejects.toThrow("The node gave no nonce");
    });
  });
});

// Marek's, Lena's, Chen's: a payment held as its account sent something else meanwhile said "something else" of the
// very same payment, sent from another device, and named nothing.
describe("what an account sent while a payment of its waited", () => {
  const ACCOUNT = "chen-account";
  const TO = "lucas-account";
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  // The node: its mempool, its tip, the account's history, and each transaction, by the query asked.
  function node({ mempool = [], history = [], txs = {} }) {
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = String(init?.body ?? "");
      const json = (value) => ({ ok: true, text: async () => JSON.stringify(value) });
      if (body.includes("mempoolTxs")) return json({ mempoolTxs: mempool });
      if (body.includes("lastBlockPair")) return json({ pair: { json: { last_block: [5000, "x"] } } });
      if (body.includes("moonlightHistory")) return json({ h: { json: history } });
      return json(Object.fromEntries(Object.keys(txs).map((hash, i) => [`t${i}`, body.includes(hash) ? txs[hash] : null])));
    });
  }
  const hex = (text) => Buffer.from(text, "utf8").toString("hex");

  it("names each one after the nonce known last, from the chain or the node's mempool, with its memo and when", async () => {
    const onChain = "a1".repeat(32);
    const waiting = "b2".repeat(32);
    node({
      mempool: [{ id: waiting, memo: hex("lunch"), json: JSON.stringify({ type: "moonlight", sender: ACCOUNT, receiver: TO, value: 500000000, nonce: 43 }) }],
      history: [{ block_height: 4999, origin: onChain, events: [{ target: "0100000000000000000000000000000000000000000000000000000000000000", topic: "moonlight", data: { sender: ACCOUNT, receiver: TO, value: "10000000", memo: hex("night shift 9"), refund_info: null } }] }],
      txs: { [onChain]: { blockTimestamp: 1794900000, tx: { json: JSON.stringify({ type: "moonlight", sender: ACCOUNT, receiver: TO, value: 10000000, nonce: 42 }) } } },
    });
    const { sentMeanwhileOf } = await import("./txLifecycle.js");
    await expect(sentMeanwhileOf("https://node.example", { account: ACCOUNT, after: 41n, upTo: 43n, at: Date.now() - 60_000 })).resolves.toEqual([
      { hash: onChain, to: TO, lux: "10000000", memo: "night shift 9", at: 1794900000000 },
      { hash: waiting, to: TO, lux: "500000000", memo: "lunch", at: null },
    ]);
  });

  it("names none where nothing came after the nonce known last, or the node can't say", async () => {
    const { sentMeanwhileOf } = await import("./txLifecycle.js");
    await expect(sentMeanwhileOf("https://node.example", { account: ACCOUNT, after: 42n, upTo: 42n })).resolves.toEqual([]);
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(sentMeanwhileOf("https://node.example", { account: ACCOUNT, after: 41n, upTo: 42n })).resolves.toEqual([]);
  });
});
