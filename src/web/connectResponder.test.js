import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ERROR_CODES } from "../shared/errors.js";
import { POPUP_PROTOCOL_ID, POPUP_PROTOCOL_VERSION, randomHex16 } from "./connectProtocol.js";
import { CONNECT_TEXT, DISCONNECTED, startConnectResponder } from "./connectResponder.js";

const APP = "https://app.example";
const SID = randomHex16();
const HEADER = { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION };

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

// A popup window, its opener and the wallet seams, with an RPC that behaves like
// dappRpc's execution path: approval (here: granted at once), then the hooks around one
// counted signature.
function setup({
  framed = false,
  capabilities = true,
  opener = true,
  openerFramed = false,
  connected = true,
  hasVault = true,
  pong = true,
  lockFree = true,
  idleLockMs = 60_000,
  lifecycleLock = async (fn) => fn(),
  signerImpl,
  stateValue,
} = {}) {
  const listeners = new Map();
  const openerWin = {
    closed: false,
    sent: [],
    postMessage: vi.fn((data, target) => {
      openerWin.sent.push({ msg: JSON.parse(data), target });
      const msg = JSON.parse(data);
      if (msg.type === "PING" && pong) {
        queueMicrotask(() => dispatch({ ...HEADER, type: "PONG", boot: msg.boot, sessionId: msg.sessionId, requestId: msg.requestId, nonce: msg.nonce }));
      }
    }),
  };
  openerWin.top = openerFramed ? {} : openerWin;
  const win = {
    location: { origin: "https://wallet.example" },
    opener: opener ? openerWin : null,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    close: vi.fn(),
  };
  win.self = win;
  win.top = framed ? {} : win;

  const ui = { blocked: vi.fn(), status: vi.fn(), unclear: vi.fn(), neutral: vi.fn(async () => {}), cancelNeutral: vi.fn() };
  const state =
    stateValue !== undefined
      ? stateValue
      : { authorized: true, walletVersion: "1.0.0", chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network", networkName: "Testnet", profiles: [] };
  const gate = {
    checkCapabilities: vi.fn(() => {
      if (!capabilities) throw new Error("no locks");
    }),
    hasVault: () => hasVault,
    connection: vi.fn(async () => ({ connected, account: "acct-1" })),
    chainId: vi.fn(async () => "dusk:2"),
    walletId: vi.fn(async () => "W1"),
    vaultRevision: vi.fn(() => "rev-1"),
    state: vi.fn(async () => state),
    changed: vi.fn(),
  };
  let current = null;
  let aborted = false;
  const approvals = {
    begin: vi.fn((ctx) => {
      current = ctx;
      ctx.approvedRevision = gate.vaultRevision();
    }),
    cancel: vi.fn(),
    terminate: vi.fn(() => {
      aborted = true;
      approvals.cancel(DISCONNECTED, "The requesting app's session ended");
    }),
    get aborted() {
      return aborted;
    },
  };
  const signer = vi.fn(signerImpl ?? (async (method, params) => ({ signed: method, params })));
  const rpc = vi.fn(async (origin, { method, params }, opts) => {
    if (method === "dusk_disconnect") return true;
    if (method === "dusk_requestProfiles") return [{ profileId: "acct-1" }];
    const executionContext = { walletId: "W1", account: "acct-1" };
    const replay = await opts.beforeExecute?.({ method, executionContext });
    if (replay?.replayed) return replay.result;
    let result;
    try {
      result = await signer(method, params, current, opts);
    } catch (error) {
      await opts.onExecuteError?.({ method, executionContext, error });
      throw error;
    }
    await opts.afterExecute?.({ method, executionContext, result });
    return result;
  });
  const wipe = vi.fn(async () => {});
  const wipeSync = vi.fn();
  const originLock = vi.fn(async (origin, fn) => (lockFree ? { acquired: true, value: await fn() } : { acquired: false }));

  const responder = startConnectResponder({
    win,
    ui,
    rpc,
    gate,
    approvals,
    lifecycleLock,
    originLock,
    wipe,
    wipeSync,
    livenessTimeoutMs: 30,
    openerPollMs: 5,
    idleLockMs,
  });

  function dispatch(msg, { origin = APP, source = openerWin, ports = [] } = {}) {
    listeners.get("message")?.({ data: typeof msg === "string" ? msg : JSON.stringify(msg), origin, source, ports });
  }
  const req = (requestId, method, params, extra = {}) =>
    dispatch({ ...HEADER, type: "REQ", boot: responder.boot, sessionId: SID, requestId, method, ...(params !== undefined ? { params } : {}), ...extra.fields }, extra);
  const replies = () => openerWin.sent.filter((s) => s.msg.type === "RES");
  const replyTo = (id) => replies().find((s) => s.msg.requestId === id);

  return { win, openerWin, ui, gate, approvals, rpc, signer, wipe, wipeSync, originLock, responder, dispatch, req, replies, replyTo, listeners };
}

const SIGN = { message: "0x01" };

beforeEach(() => {
  globalThis.localStorage = memoryStorage();
});

afterEach(() => {
  delete globalThis.localStorage;
});

describe("connect responder startup", () => {
  it("dead-ends before READY when framed, without storage/locks, without an opener, or with a framed opener", () => {
    for (const [opts, text] of [
      [{ framed: true }, CONNECT_TEXT.framed],
      [{ capabilities: false }, CONNECT_TEXT.unavailable],
      [{ opener: false }, CONNECT_TEXT.noOpener],
      [{ openerFramed: true }, CONNECT_TEXT.framedOpener],
    ]) {
      const t = setup(opts);
      expect(t.ui.blocked).toHaveBeenCalledWith(text);
      expect(t.openerWin.postMessage).not.toHaveBeenCalled();
      expect(t.listeners.size).toBe(0);
    }
  });

  it("announces READY to '*' with only its fresh boot token", () => {
    const t = setup();
    expect(t.openerWin.sent).toEqual([{ msg: { ...HEADER, type: "READY", boot: t.responder.boot }, target: "*" }]);
    expect(t.responder.boot).toMatch(/^[0-9a-f]{32}$/);
    t.responder.stop();
  });
});

describe("connect responder session", () => {
  it("ignores other windows, disallowed origins, ports and other boots; binds the first REQ; ends on a mismatch", async () => {
    const t = setup();
    const msg = { ...HEADER, type: "REQ", boot: t.responder.boot, sessionId: SID, requestId: "r0", method: "dusk_requestProfiles" };
    t.dispatch(msg, { source: {} });
    t.dispatch(msg, { origin: "http://app.example" });
    t.dispatch(msg, { origin: "https://wallet.example" });
    t.dispatch(msg, { ports: [{}] });
    t.dispatch({ ...msg, boot: randomHex16() });
    await flush();
    expect(t.rpc).not.toHaveBeenCalled();
    expect(t.responder.boundOrigin).toBeNull();

    t.req("r1", "dusk_requestProfiles");
    await flush();
    expect(t.responder.boundOrigin).toBe(APP);
    const res = t.replyTo("r1");
    expect(res.target).toBe(APP);
    expect(res.msg).toMatchObject({ ok: true, sessionId: SID, boot: t.responder.boot, result: [{ profileId: "acct-1" }], state: { authorized: true } });
    expect(t.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.connected, { busy: true });

    t.dispatch({ ...msg, requestId: "r2", origin: undefined }, { origin: "https://other.example" });
    await flush();
    expect(t.openerWin.sent.at(-1).msg).toMatchObject({ type: "CLOSE", reason: "session_mismatch" });
    expect(t.openerWin.sent.at(-1).target).toBe(APP);
    expect(t.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.mismatch);
    expect(t.wipe).toHaveBeenCalled();
    expect(t.listeners.has("message")).toBe(false);
  });

  it("shows the neutral screen to a site that isn't connected (or with no vault) and answers 4001 only after it closes", async () => {
    for (const opts of [{ connected: false }, { hasVault: false }]) {
      const t = setup(opts);
      t.req("s1", "dusk_signMessage", SIGN);
      await flush();
      expect(t.ui.neutral).toHaveBeenCalledWith({ origin: APP, title: CONNECT_TEXT.neutralTitle, sub: CONNECT_TEXT.neutralSub });
      expect(t.replyTo("s1").msg.error.code).toBe(ERROR_CODES.USER_REJECTED);
      expect(t.approvals.begin).not.toHaveBeenCalled();
      expect(t.signer).not.toHaveBeenCalled();
      expect(t.win.close).toHaveBeenCalled();
    }
  });

  it("lets a site that isn't connected ask to connect (requestProfiles, requestShieldedAddress) without the neutral screen", async () => {
    for (const method of ["dusk_requestProfiles", "dusk_requestShieldedAddress"]) {
      const t = setup({ connected: false });
      t.req("c1", method);
      await vi.waitFor(() => expect(t.replyTo("c1")).toBeTruthy());
      expect(t.ui.neutral).not.toHaveBeenCalled();
      expect(t.rpc).toHaveBeenCalledWith(APP, { method, params: undefined }, expect.any(Object));
      t.responder.stop();
    }
  });

  it("rejects REQ.expected that doesn't match before asking the person (4900 context_changed)", async () => {
    const t = setup();
    t.req("e1", "dusk_signMessage", SIGN, { fields: { expected: { chainId: "dusk:1" } } });
    await flush();
    expect(t.replyTo("e1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "context_changed", sent: false },
    });
    expect(t.approvals.begin).not.toHaveBeenCalled();

    const u = setup();
    u.req("e2", "dusk_signMessage", SIGN, { fields: { expected: { chainId: "dusk:2", account: "other" } } });
    await flush();
    expect(u.replyTo("e2").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "context_changed", sent: false },
    });
  });

  it("signs only after a PONG for this request; terminal success wipes and closes", async () => {
    const t = setup();
    t.req("p1", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(t.replyTo("p1")).toBeTruthy());
    const ping = t.openerWin.sent.find((s) => s.msg.type === "PING");
    expect(ping.msg).toMatchObject({ requestId: "p1", sessionId: SID });
    expect(ping.target).toBe(APP);
    expect(t.signer).toHaveBeenCalledTimes(1);
    expect(t.replyTo("p1").msg).toMatchObject({ ok: true, result: { signed: "dusk_signMessage" } });
    expect(t.wipe).toHaveBeenCalled();
    expect(t.win.close).toHaveBeenCalled();
    expect(t.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.done);
  });

  it("refuses to sign when the opener doesn't answer PING (4900), and nothing is signed", async () => {
    const t = setup({ pong: false });
    t.req("p2", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(t.replyTo("p2")).toBeTruthy());
    expect(t.replyTo("p2").msg.error).toMatchObject({ code: DISCONNECTED, data: { reason: "opener_unreachable" } });
    expect(t.signer).not.toHaveBeenCalled();
    expect(t.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.ended);
  });

  it("replays a finished request ID with the same params and refuses different params (-32602)", async () => {
    const a = setup();
    a.req("same-id", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(a.replyTo("same-id")).toBeTruthy());
    const first = a.replyTo("same-id").msg.result;
    expect(a.signer).toHaveBeenCalledTimes(1);

    const b = setup();
    b.req("same-id", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(b.replyTo("same-id")).toBeTruthy());
    expect(b.replyTo("same-id").msg).toMatchObject({ ok: true, result: first });
    expect(b.signer).not.toHaveBeenCalled();
    expect(b.approvals.begin).not.toHaveBeenCalled();

    const c = setup();
    c.req("same-id", "dusk_signMessage", { message: "0x02" });
    await vi.waitFor(() => expect(c.replyTo("same-id")).toBeTruthy());
    expect(c.replyTo("same-id").msg.error.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(c.signer).not.toHaveBeenCalled();
  });

  it("answers -32002 when another window holds this site's approval lock, or a request is already open here", async () => {
    const t = setup({ lockFree: false });
    t.req("l1", "dusk_requestProfiles");
    await flush();
    expect(t.replyTo("l1").msg.error.code).toBe(ERROR_CODES.REQUEST_PENDING);

    const u = setup({ pong: false });
    u.req("b1", "dusk_signMessage", SIGN);
    u.req("b2", "dusk_signMessage", SIGN);
    await flush();
    expect(u.replyTo("b2").msg.error.code).toBe(ERROR_CODES.REQUEST_PENDING);
    await vi.waitFor(() => expect(u.replyTo("b1")).toBeTruthy());
  });

  it("refuses a dusk_switchNetwork with a nodeUrl or an unknown chain (-32602) and 4200s unsupported reads", async () => {
    const t = setup();
    t.req("n1", "dusk_switchNetwork", { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:8080" });
    await flush();
    expect(t.replyTo("n1").msg.error.code).toBe(ERROR_CODES.INVALID_PARAMS);
    t.req("n2", "dusk_switchNetwork", { chainId: "dusk:9" });
    await flush();
    expect(t.replyTo("n2").msg.error.code).toBe(ERROR_CODES.INVALID_PARAMS);
    t.req("u1", "dusk_getPublicBalance", []);
    await flush();
    expect(t.replyTo("u1").msg.error.code).toBe(ERROR_CODES.UNSUPPORTED);
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it("dusk_disconnect answers authorized:false and closes", async () => {
    const t = setup();
    t.req("d1", "dusk_disconnect");
    await flush();
    expect(t.replyTo("d1").msg).toMatchObject({ ok: true, result: true, state: { authorized: false, profiles: [] } });
    expect(t.gate.changed).toHaveBeenCalled();
    expect(t.win.close).toHaveBeenCalled();
  });

  it("CLOSE from the bound app cancels the approval, wipes and closes; its reason is never shown", async () => {
    const t = setup({ pong: false });
    t.req("c1", "dusk_signMessage", SIGN);
    await flush();
    const close = { ...HEADER, type: "CLOSE", boot: t.responder.boot, sessionId: SID };
    t.dispatch({ ...close, reason: "<b>pwned</b>" });
    await flush();
    expect(t.approvals.cancel).not.toHaveBeenCalled();
    t.dispatch({ ...close, reason: "pwned_reason" });
    await flush();
    expect(t.approvals.cancel).toHaveBeenCalledWith(DISCONNECTED, expect.any(String));
    expect(t.wipe).toHaveBeenCalled();
    expect(t.win.close).toHaveBeenCalled();
    expect(t.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.closed);
    expect(JSON.stringify(t.ui.status.mock.calls)).not.toContain("pwned");
  });

  it("ends the session when the opener goes away, and wipes synchronously on pagehide", async () => {
    const t = setup();
    t.req("g1", "dusk_requestProfiles");
    await flush();
    t.openerWin.closed = true;
    await vi.waitFor(() => expect(t.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.openerGone));
    expect(t.wipe).toHaveBeenCalled();

    const u = setup();
    u.listeners.get("pagehide")();
    expect(u.wipeSync).toHaveBeenCalled();
    u.responder.stop();
  });

  it("caps requests per window (4100) and refuses anything after a terminal request", async () => {
    const t = setup();
    for (let i = 0; i < 4; i++) {
      t.req(`q${i}`, "dusk_requestProfiles");
      await flush();
    }
    t.req("q4", "dusk_requestProfiles");
    await flush();
    expect(t.replyTo("q4").msg.error.code).toBe(ERROR_CODES.UNAUTHORIZED);
    expect(t.openerWin.sent.at(-1).msg).toMatchObject({ type: "CLOSE", reason: "request_limit" });
  });

  it("prevents double-send when a broadcast fails ambiguously: returns 4900 outcome_unknown, keeps warning open, and blocks retry in a fresh popup", async () => {
    const SEND = { kind: "transfer", privacy: "public", to: "acct-dest", amount: "1000000000" };
    const txHash = "cd".repeat(32);
    const first = setup({
      signerImpl: async () => {
        throw Object.assign(new Error("Node dropped connection after submit"), { data: { sent: "unknown", hash: txHash } });
      },
    });
    first.req("tx-ambig-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(first.replyTo("tx-ambig-1")).toBeTruthy());
    expect(first.signer).toHaveBeenCalledTimes(1);
    expect(first.replyTo("tx-ambig-1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-ambig-1", hash: txHash },
    });
    expect(first.wipe).toHaveBeenCalled();
    expect(first.ui.unclear).toHaveBeenCalledWith(CONNECT_TEXT.outcomeUnknown);
    expect(first.win.close).not.toHaveBeenCalled();

    // Retry the same requestId in a brand-new popup: never prompts or invokes the engine a second time.
    const second = setup();
    second.req("tx-ambig-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(second.replyTo("tx-ambig-1")).toBeTruthy());
    expect(second.signer).not.toHaveBeenCalled();
    expect(second.approvals.begin).not.toHaveBeenCalled();
    expect(second.replyTo("tx-ambig-1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-ambig-1", hash: txHash },
    });
    expect(second.ui.unclear).toHaveBeenCalledWith(CONNECT_TEXT.outcomeUnknown);
  });

  it("releases a pending send reservation when the engine proves nothing was sent (sent: false) and fails closed if receipt storage refuses writes", async () => {
    const SEND = { kind: "transfer", privacy: "public", to: "acct-dest", amount: "1000000000" };
    const refused = setup({
      signerImpl: async () => {
        throw Object.assign(new Error("Insufficient balance"), { data: { sent: false } });
      },
    });
    refused.req("tx-refused-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(refused.replyTo("tx-refused-1")).toBeTruthy());
    expect(refused.ui.unclear).not.toHaveBeenCalled();
    expect(refused.win.close).toHaveBeenCalled();

    // Safe retry succeeds cleanly because nothing left the device.
    const retried = setup();
    retried.req("tx-refused-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(retried.replyTo("tx-refused-1")).toBeTruthy());
    expect(retried.replyTo("tx-refused-1").msg.ok).toBe(true);
    expect(retried.signer).toHaveBeenCalledTimes(1);

    // Storage refusal blocks broadcast before engine handoff.
    globalThis.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    const blocked = setup();
    blocked.req("tx-quota-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(blocked.replyTo("tx-quota-1")).toBeTruthy());
    expect(blocked.signer).not.toHaveBeenCalled();
    expect(blocked.replyTo("tx-quota-1").msg.error.code).toBe(ERROR_CODES.INTERNAL);
    expect(blocked.ui.unclear).not.toHaveBeenCalled();
  });

  it("preserves pending protection if finalizing the done receipt fails after a successful send", async () => {
    const SEND = { kind: "transfer", privacy: "public", to: "acct-dest", amount: "1000000000" };
    let writes = 0;
    const base = memoryStorage();
    globalThis.localStorage = {
      getItem: (k) => base.getItem(k),
      removeItem: (k) => base.removeItem(k),
      setItem: (k, v) => {
        writes += 1;
        if (writes >= 2) throw new Error("storage full on finalize");
        base.setItem(k, v);
      },
    };
    const first = setup();
    first.req("tx-finalize-fail", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(first.replyTo("tx-finalize-fail")).toBeTruthy());
    expect(first.replyTo("tx-finalize-fail").msg.ok).toBe(true);
    expect(first.signer).toHaveBeenCalledTimes(1);

    // Re-enable reads and retry in a fresh popup: pending receipt blocks a second send.
    globalThis.localStorage = base;
    const second = setup();
    second.req("tx-finalize-fail", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(second.replyTo("tx-finalize-fail")).toBeTruthy());
    expect(second.signer).not.toHaveBeenCalled();
    expect(second.replyTo("tx-finalize-fail").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-finalize-fail" },
    });
  });

  it("does not replay a cached signature when Settings revokes the site before lifecycleLock runs, and omits state when locked", async () => {
    const a = setup();
    a.req("sig-revoke-1", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(a.replyTo("sig-revoke-1")).toBeTruthy());

    // Queue replay behind an in-flight revocation holding lifecycleLock.
    let releaseLock;
    const gateHold = new Promise((r) => {
      releaseLock = r;
    });
    let connected = true;
    const b = setup({
      lifecycleLock: async (fn) => {
        await gateHold;
        return fn();
      },
    });
    b.gate.connection.mockImplementation(async () => ({ connected, account: connected ? "acct-1" : "" }));
    b.req("sig-revoke-1", "dusk_signMessage", SIGN);
    await flush(5);
    // Settings commits revocation while replay waits on lifecycleLock.
    connected = false;
    releaseLock();
    await vi.waitFor(() => expect(b.replyTo("sig-revoke-1")).toBeTruthy());
    expect(b.replyTo("sig-revoke-1").msg.ok).toBe(false);
    expect(b.replyTo("sig-revoke-1").msg.error.code).toBe(ERROR_CODES.USER_REJECTED);
    expect(b.ui.neutral).toHaveBeenCalled();

    // Connected locked replay omits RES.state instead of sending authorized: false.
    const c = setup({ stateValue: null });
    c.gate.state.mockResolvedValue(undefined);
    c.req("sig-revoke-1", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(c.replyTo("sig-revoke-1")).toBeTruthy());
    expect(c.replyTo("sig-revoke-1").msg.ok).toBe(true);
    expect(c.replyTo("sig-revoke-1").msg).not.toHaveProperty("state");
  });

  it("wipes keys when terminated during an async pre-approval step, settles PING on CLOSE immediately, and closes idle non-terminal windows", async () => {
    // 1. Terminate mid-async RPC step: approvals.terminate fires and handleRequest wipes in finally.
    let finishRpc;
    const a = setup();
    a.rpc.mockImplementationOnce(() => new Promise((r) => { finishRpc = r; }));
    a.req("race-1", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(typeof finishRpc).toBe("function"));
    a.openerWin.closed = true;
    await vi.waitFor(() => expect(a.approvals.terminate).toHaveBeenCalled());
    const wipesBefore = a.wipe.mock.calls.length;
    finishRpc({ late: true });
    await flush();
    expect(a.wipe.mock.calls.length).toBeGreaterThan(wipesBefore);
    expect(a.replyTo("race-1")).toBeUndefined();

    // 2. CLOSE arriving during PING resolves liveness immediately (well under 5s timeout).
    const b = setup({ pong: false });
    const start = Date.now();
    b.req("ping-close", "dusk_signMessage", SIGN);
    await vi.waitFor(() => expect(b.openerWin.sent.some((s) => s.msg.type === "PING")).toBe(true));
    b.dispatch({ ...HEADER, type: "CLOSE", boot: b.responder.boot, sessionId: SID, reason: "dapp_closed" });
    await vi.waitFor(() => expect(b.win.close).toHaveBeenCalled());
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(b.signer).not.toHaveBeenCalled();

    // 3. Idle non-terminal popup wipes keys and closes after idleLockMs.
    const c = setup({ idleLockMs: 25 });
    c.req("idle-1", "dusk_requestProfiles");
    await vi.waitFor(() => expect(c.replyTo("idle-1")).toBeTruthy());
    await vi.waitFor(() => expect(c.win.close).toHaveBeenCalled(), { timeout: 1_000 });
    expect(c.wipe).toHaveBeenCalled();
    expect(c.openerWin.sent.at(-1).msg).toMatchObject({ type: "CLOSE", reason: "idle_timeout" });

    // 4. Prepared popup that never receives a REQ also closes after idleLockMs, and accepts pre-REQ CLOSE.
    const d = setup({ idleLockMs: 25 });
    await vi.waitFor(() => expect(d.win.close).toHaveBeenCalled(), { timeout: 1_000 });
    expect(d.responder.terminated).toBe(true);

    const e = setup({ idleLockMs: 60_000 });
    e.dispatch({ ...HEADER, type: "CLOSE", boot: e.responder.boot, sessionId: SID, reason: "dapp_closed" });
    await vi.waitFor(() => expect(e.win.close).toHaveBeenCalled(), { timeout: 1_000 });
    expect(e.responder.terminated).toBe(true);
  });

  it("fails closed when REQ.expected.account is set and execution account is empty", async () => {
    const t = setup();
    t.gate.connection.mockResolvedValue({ connected: true, account: "" });
    t.req("empty-acct", "dusk_signMessage", SIGN, { fields: { expected: { account: "acct-1" } } });
    await vi.waitFor(() => expect(t.replyTo("empty-acct")).toBeTruthy());
    expect(t.replyTo("empty-acct").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "context_changed", sent: false },
    });
    expect(t.signer).not.toHaveBeenCalled();
  });

  it("never releases a reserved send receipt on an untagged 'Failed to fetch' error and flips terminated synchronously on CLOSE mid-send", async () => {
    const SEND = { kind: "transfer", privacy: "public", to: "acct-dest", amount: "1000000000" };
    // 1. Untagged 'Failed to fetch' after engine handoff must stay outcome_unknown (never trust text heuristics).
    const first = setup({
      signerImpl: async () => {
        throw new Error("Failed to fetch");
      },
    });
    first.req("tx-untagged-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(first.replyTo("tx-untagged-1")).toBeTruthy());
    expect(first.replyTo("tx-untagged-1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-untagged-1" },
    });
    expect(first.ui.unclear).toHaveBeenCalledWith(CONNECT_TEXT.outcomeUnknown);

    const retry = setup();
    retry.req("tx-untagged-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(retry.replyTo("tx-untagged-1")).toBeTruthy());
    expect(retry.signer).not.toHaveBeenCalled();
    expect(retry.replyTo("tx-untagged-1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-untagged-1" },
    });

    // 2. CLOSE arriving while engine execution is in flight synchronously sets responder.terminated
    //    so connect.js's pre-propagate fence blocks broadcast before /propagate runs.
    let finishProve;
    const mid = setup({
      signerImpl: () =>
        new Promise((_, reject) => {
          finishProve = () => reject(Object.assign(new Error("Wallet locked"), { data: { sent: false } }));
        }),
    });
    mid.req("tx-close-mid", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(typeof finishProve).toBe("function"));
    expect(mid.responder.terminated).toBe(false);
    mid.dispatch({ ...HEADER, type: "CLOSE", boot: mid.responder.boot, sessionId: SID, reason: "dapp_closed" });
    expect(mid.responder.terminated).toBe(true);
    finishProve();
    await flush();
  });

  it("shows continuing status (without 'you can close this window') on non-terminal switchNetwork and records pre-broadcast receipt hash", async () => {
    const sw = setup();
    sw.req("sw-1", "dusk_switchNetwork", [{ chainId: "dusk:2" }]);
    await vi.waitFor(() => expect(sw.replyTo("sw-1")).toBeTruthy());
    expect(sw.ui.status).toHaveBeenLastCalledWith(CONNECT_TEXT.continuing, { busy: true });
    expect(sw.ui.status.mock.lastCall[0]).not.toMatch(/close this window/i);
    sw.responder.stop();

    const SEND = { kind: "transfer", privacy: "public", to: "acct-dest", amount: "1000000000" };
    const preHash = "cd".repeat(32);
    const first = setup({
      signerImpl: async (_method, _params, _cur, opts) => {
        await opts.onBeforeBroadcast?.({ hash: preHash });
        // Simulate untagged network drop (no error.data.hash) after broadcast handoff
        throw new Error("Failed to fetch");
      },
    });
    first.req("tx-prehash-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(first.replyTo("tx-prehash-1")).toBeTruthy());
    expect(first.replyTo("tx-prehash-1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-prehash-1", hash: preHash },
    });

    // Replay of the same requestId recovers the pre-broadcast hash even though propagate threw untagged
    const retry = setup();
    retry.req("tx-prehash-1", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(retry.replyTo("tx-prehash-1")).toBeTruthy());
    expect(retry.replyTo("tx-prehash-1").msg.error).toMatchObject({
      code: DISCONNECTED,
      data: { reason: "outcome_unknown", requestId: "tx-prehash-1", hash: preHash },
    });

    // Clean sent:false refusal AFTER onBeforeBroadcast STILL releases the pending receipt so a retry runs cleanly
    const refFirst = setup({
      signerImpl: async (_method, _params, _cur, opts) => {
        await opts.onBeforeBroadcast?.({ hash: "ef".repeat(32) });
        throw Object.assign(new Error("Insufficient balance"), { data: { sent: false } });
      },
    });
    refFirst.req("tx-prehash-refused", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(refFirst.replyTo("tx-prehash-refused")).toBeTruthy());
    expect(refFirst.replyTo("tx-prehash-refused").msg.error.data?.reason).not.toBe("outcome_unknown");

    const refRetry = setup();
    refRetry.req("tx-prehash-refused", "dusk_sendTransaction", SEND);
    await vi.waitFor(() => expect(refRetry.replyTo("tx-prehash-refused")).toBeTruthy());
    expect(refRetry.replyTo("tx-prehash-refused").msg.ok).toBe(true);
  });
});
