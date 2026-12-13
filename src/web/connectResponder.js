// Standalone web `/connect.html` responder for `dusk.connect.popup` v1.
//
// Trust model: the window is opened by a cross-origin dApp (`window.opener`). Only the
// opener, at an allowed origin, holding this boot's token, may talk to it; the first
// valid REQ freezes its origin and session, and anything else ends the session. Every
// string the window shows is the wallet's own: never the URL, `window.name`, or a
// site's CLOSE reason. Requests run through the shared dApp RPC (shared/dappRpc.js)
// with the extension's validation, approval-context freeze and re-check; this module
// adds what a cross-origin window needs on top:
// - a uniform, user-mediated neutral screen for no-vault and unconnected sites (no
//   timing oracle, no password prompt for a site that isn't connected);
// - one approval per site at a time across windows (per-origin Web Lock, -32002);
// - REQ.expected (chain/account) pinned before the approval and again under the lock;
// - post-auth receipts (web/connectReceipts.js) and a PING/PONG liveness check of
//   the opener right before anything is signed or sent (4900 when it's gone);
// - key material wiped on terminal completion, CLOSE, opener loss, and pagehide.

import { chainIdFromNodeUrl } from "../shared/chain.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import {
  POPUP_KNOWN_CHAIN_IDS,
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  encodePopupEnvelope,
  isAllowedPopupOrigin,
  parsePopupEnvelope,
  popupOriginPolicy,
  randomHex16,
  toPlainJson,
} from "./connectProtocol.js";
import {
  RECEIPT_METHODS,
  attachConnectReceiptHash,
  markConnectReceiptUnknown,
  putConnectReceipt,
  receiptParamsHash,
  releaseConnectReceipt,
  replayConnectReceipt,
  reserveConnectReceipt,
} from "./connectReceipts.js";

export const DISCONNECTED = 4900;
export const LIVENESS_TIMEOUT_MS = 2_000;
export const OPENER_POLL_MS = 250;
export const IDLE_LOCK_MS = 60_000;
export const MAX_REQUESTS_PER_POPUP = 4;

/** Methods after whose answer the window wipes its keys and closes. */
export const TERMINAL_METHODS = /*#__PURE__*/ new Set(["dusk_sendTransaction", "dusk_signMessage", "dusk_signTypedData", "dusk_signAuth", "dusk_disconnect"]);
/** Methods REQ.expected pins, checked before the approval and again under the lock. */
export const PINNABLE_METHODS = /*#__PURE__*/ new Set(["dusk_sendTransaction", "dusk_signMessage", "dusk_signTypedData", "dusk_signAuth"]);
// Every method but these needs a connected site; a site that isn't gets the neutral screen.
// The first two connect one (dappRpc.js asks the person), the others need no connection.
const UNGATED_METHODS = /*#__PURE__*/ new Set(["dusk_requestProfiles", "dusk_requestShieldedAddress", "dusk_disconnect", "dusk_openPaymentLink"]);
// Chain reads the popup transport doesn't carry: answered 4200, as the SDK answers them.
const UNSUPPORTED_READS = /*#__PURE__*/ new Set(["dusk_getPublicBalance", "dusk_estimateGas"]);

/** The window's own words, the only ones it shows. */
export const CONNECT_TEXT = /*#__PURE__*/ Object.freeze({
  framed: "Dusk Wallet can't run inside a frame.",
  unavailable: "Dusk Wallet needs browser storage and tab locking to connect. Allow site storage or use an up-to-date browser, then try again.",
  noOpener: "Could not connect to the requesting app — you can close this window",
  framedOpener: "Dusk Wallet cannot connect to a framed page.",
  neutralTitle: "This site isn't connected to Dusk Wallet",
  neutralSub: "Connect this site from the app first, or open Dusk Wallet to set up your wallet.",
  connected: "Connected — returning to app…",
  continuing: "Returning to app…",
  done: "Done — returning to app (you can close this window)",
  outcomeUnknown: "It may not have gone through. Check Activity in Dusk Wallet before asking the site again.",
  ended: "This request ended. You can close this window.",
  closed: "The app closed this request. You can close this window.",
  idle: "This window closed after being idle. You can close this window.",
  openerGone: "The requesting app went away. You can close this window.",
  mismatch: "The requesting app changed unexpectedly, so this request ended. You can close this window.",
  limit: "This window has handled its requests. You can close this window.",
});

const HEADER = Object.freeze({ protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION });

const userRejected = () => rpcError(ERROR_CODES.USER_REJECTED, "User rejected the request");
const changedError = (what) => rpcError(DISCONNECTED, what, { reason: "context_changed", sent: false });
const outcomeUnknownError = (requestId, hash = "") =>
  rpcError(DISCONNECTED, "This transaction may already have been sent. Check Activity in Dusk Wallet before trying again.", {
    reason: "outcome_unknown",
    requestId,
    ...(hash ? { hash } : {}),
  });

/** dusk_switchNetwork on web: `{ chainId }` (or `[{ chainId }]`) of a known Dusk network, never a node URL. */
export function normalizeSwitchParams(params) {
  const raw = Array.isArray(params) ? (params.length === 1 ? params[0] : null) : params;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_switchNetwork requires { chainId }");
  }
  if (raw.nodeUrl !== undefined && raw.nodeUrl !== null && raw.nodeUrl !== "") {
    throw rpcError(ERROR_CODES.INVALID_PARAMS, "The web wallet switches to known Dusk networks only; a custom nodeUrl isn't supported");
  }
  const chainId = typeof raw.chainId === "string" ? raw.chainId.trim() : "";
  if (!POPUP_KNOWN_CHAIN_IDS.has(chainId)) {
    throw rpcError(ERROR_CODES.INVALID_PARAMS, `Unknown or unsupported chainId "${chainId}"`);
  }
  return { chainId };
}

function errorBody(err) {
  const code = Number.isInteger(err?.code) ? err.code : ERROR_CODES.INTERNAL;
  const message = typeof err?.message === "string" && err.message ? err.message : "Request failed";
  let data;
  if (err?.data !== undefined) {
    try {
      data = JSON.parse(JSON.stringify(err.data));
    } catch {
      data = undefined;
    }
  }
  return { code, message, ...(data !== undefined ? { data } : {}) };
}

/**
 * @param {{
 *   win: Window,
 *   ui: { blocked(text: string): void, status(text: string): void, neutral(screen: { origin: string, title: string, sub: string }): Promise<void>, cancelNeutral(): void },
 *   rpc: (origin: string, request: { method: string, params?: unknown }, opts: object) => Promise<unknown>,
 *   gate: {
 *     checkCapabilities(): void,
 *     hasVault(): boolean,
 *     connection(origin: string): Promise<{ connected: boolean, account: string }>,
 *     chainId(): Promise<string>,
 *     walletId(): Promise<string>,
 *     vaultRevision(): string,
 *     state(origin: string): Promise<object>,
 *     changed(): void,
 *   },
 *   approvals: { begin(ctx: object): void, cancel(code: number, message: string): void },
 *   lifecycleLock: <T>(fn: () => Promise<T> | T) => Promise<T>,
 *   originLock: <T>(origin: string, fn: () => Promise<T>) => Promise<{ acquired: boolean, value?: T }>,
 *   wipe: () => Promise<void>,
 *   wipeSync: () => void,
 *   livenessTimeoutMs?: number,
 *   openerPollMs?: number,
 *   idleLockMs?: number,
 *   maxRequests?: number,
 * }} deps
 */
export function startConnectResponder({
  win,
  ui,
  rpc,
  gate,
  approvals,
  lifecycleLock,
  originLock,
  wipe,
  wipeSync,
  livenessTimeoutMs = LIVENESS_TIMEOUT_MS,
  openerPollMs = OPENER_POLL_MS,
  idleLockMs = IDLE_LOCK_MS,
  maxRequests = MAX_REQUESTS_PER_POPUP,
}) {
  const stopped = { stop() {}, boot: "" };

  // 1. Never inside a frame.
  let isTop = false;
  try {
    isTop = win.top === win.self;
  } catch {
    isTop = false;
  }
  if (!isTop) {
    ui.blocked(CONNECT_TEXT.framed);
    return stopped;
  }
  // 2. Storage and Web Locks, or nothing.
  try {
    gate.checkCapabilities();
  } catch {
    ui.blocked(CONNECT_TEXT.unavailable);
    return stopped;
  }
  // 3. Opened by an app that can still hear it (COOP `same-origin` on the app severs this).
  const openerWin = win.opener;
  if (!openerWin) {
    ui.blocked(CONNECT_TEXT.noOpener);
    return stopped;
  }
  // 4. That app's top window: a framed page could be anyone's.
  let openerIsTop = false;
  try {
    openerIsTop = openerWin.top === openerWin;
  } catch {
    openerIsTop = false;
  }
  if (!openerIsTop) {
    ui.blocked(CONNECT_TEXT.framedOpener);
    return stopped;
  }

  let selfOrigin = "";
  try {
    selfOrigin = String(win.location?.origin ?? "");
  } catch {
    selfOrigin = "";
  }
  const policy = popupOriginPolicy(selfOrigin);
  const boot = randomHex16();
  let boundOrigin = null;
  let boundSessionId = null;
  let terminated = false;
  let terminalDone = false;
  let busy = false;
  let requestCount = 0;
  let pendingPong = null;
  let pollTimer = null;
  let idleTimer = null;

  const openerGone = () => {
    try {
      return !win.opener || win.opener !== openerWin || openerWin.closed;
    } catch {
      return true;
    }
  };

  function post(envelope, targetOrigin) {
    if (openerGone()) return false;
    try {
      openerWin.postMessage(encodePopupEnvelope(envelope), targetOrigin);
      return true;
    } catch {
      return false;
    }
  }

  const sessionHeader = () => ({ ...HEADER, boot, sessionId: boundSessionId });

  function respondOk(requestId, result, state) {
    if (terminated) return false;
    return post({ ...sessionHeader(), type: "RES", requestId, ok: true, result: result === undefined ? null : result, ...(state ? { state } : {}) }, boundOrigin);
  }

  function respondError(requestId, err, { origin = boundOrigin, sessionId = boundSessionId } = {}) {
    if (terminated) return false;
    return post({ ...HEADER, boot, sessionId, type: "RES", requestId, ok: false, error: errorBody(err) }, origin);
  }

  function clearIdleTimer() {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (terminated || busy || !(idleLockMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!terminated && !busy) terminate(CONNECT_TEXT.idle, { notify: "idle_timeout", close: true });
    }, idleLockMs);
  }

  function settlePendingPong(value = false) {
    if (!pendingPong) return;
    clearTimeout(pendingPong.timer);
    const { resolve } = pendingPong;
    pendingPong = null;
    resolve(value);
  }

  function stopListening() {
    clearIdleTimer();
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
    win.removeEventListener("message", onMessage);
    win.removeEventListener("pagehide", onPageHide);
    win.removeEventListener("beforeunload", onPageHide);
  }

  // The session is over: nothing waits, nothing stays unlocked, and the window says
  // why in its own words. `notify`: tell the app with a CLOSE token. `close`: close after wiping.
  function terminate(text, { notify = "", close = false } = {}) {
    if (terminated) return;
    terminated = true;
    settlePendingPong(false);
    if (typeof approvals.terminate === "function") approvals.terminate();
    else approvals.cancel(DISCONNECTED, "The requesting app's session ended");
    ui.cancelNeutral();
    if (notify && boundOrigin && boundSessionId) post({ ...sessionHeader(), type: "CLOSE", reason: notify }, boundOrigin);
    stopListening();
    ui.status(text);
    const wiping = Promise.resolve()
      .then(() => wipe())
      .catch(() => {});
    if (close) {
      wiping.finally(() => {
        try {
          win.close();
        } catch {
          // the status stays
        }
      });
    }
  }

  async function finishTerminal(text) {
    terminalDone = true;
    terminated = true;
    settlePendingPong(false);
    stopListening();
    if (typeof approvals.terminate === "function") approvals.terminate();
    else approvals.cancel(DISCONNECTED, "The request finished");
    await wipe().catch(() => {});
    ui.status(text);
    try {
      win.close();
    } catch {
      // the status stays
    }
  }

  // An unclear send outcome: keys are wiped immediately, the dApp got 4900 outcome_unknown,
  // and the window stays open with an honest warning so the person knows to check Activity.
  async function finishOutcomeUnknown(text) {
    terminalDone = true;
    terminated = true;
    settlePendingPong(false);
    stopListening();
    if (typeof approvals.terminate === "function") approvals.terminate();
    else approvals.cancel(DISCONNECTED, "The request ended with an unclear outcome");
    await wipe().catch(() => {});
    if (typeof ui.unclear === "function") ui.unclear(text);
    else ui.status(text);
  }

  function verifyOpenerLive(requestId) {
    if (terminated || openerGone() || !boundOrigin) return Promise.resolve(false);
    const nonce = randomHex16();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingPong?.nonce === nonce) pendingPong = null;
        resolve(false);
      }, livenessTimeoutMs);
      pendingPong = { requestId, nonce, timer, resolve };
      if (!post({ ...sessionHeader(), type: "PING", requestId, nonce }, boundOrigin)) {
        clearTimeout(timer);
        pendingPong = null;
        resolve(false);
      }
    });
  }

  function assertLive() {
    if (terminated || openerGone()) {
      throw rpcError(DISCONNECTED, "The requesting app is no longer available. Nothing was signed.", {
        reason: "opener_unreachable",
        sent: false,
      });
    }
  }

  function checkExpected(expected, { chainId, account }) {
    if (!expected) return;
    if (expected.chainId !== undefined && expected.chainId !== chainId) {
      throw changedError("The wallet's network isn't the one the app expected");
    }
    if (expected.account !== undefined && expected.account !== account) {
      throw changedError("The connected profile isn't the one the app expected");
    }
  }

  async function processRequest(msg, tracker) {
    const { method, requestId } = msg;
    const origin = boundOrigin;
    let params = msg.params === undefined ? undefined : toPlainJson(msg.params);
    const expected = msg.expected === undefined ? undefined : toPlainJson(msg.expected);
    if (method === "dusk_switchNetwork") params = normalizeSwitchParams(params);

    // A site disconnects itself from every wallet here: nothing to unlock or approve,
    // the same answer whether or not it was connected (or a vault exists).
    if (method === "dusk_disconnect") {
      const result = await rpc(origin, { method, params: [] }, {});
      gate.changed();
      respondOk(requestId, result, { authorized: false, profiles: [] });
      return { terminal: true };
    }

    // The same for every site whatever this browser holds: readable links 4200, others -32602.
    if (method === "dusk_openPaymentLink") {
      const result = await rpc(origin, { method, params }, {});
      respondOk(requestId, result);
      return { terminal: false };
    }

    let paramsHash = "";
    const receiptKey = (walletId, vaultRevision) => ({ walletId, vaultRevision, origin, method, requestId });

    // Check vault, connection, expected context, and any existing receipt atomically under
    // WALLET_LIFECYCLE_LOCK so a concurrent Settings revocation can never leak a cached receipt,
    // and cheap rejections happen before any hashing or approval work.
    const preflight = await lifecycleLock(async () => {
      const hasVault = gate.hasVault();
      const connection = hasVault ? await gate.connection(origin) : { connected: false, account: "" };
      if (!hasVault || (!UNGATED_METHODS.has(method) && !connection.connected)) {
        return { kind: "neutral" };
      }
      if (PINNABLE_METHODS.has(method) && expected) {
        checkExpected(expected, { chainId: await gate.chainId(), account: connection.account });
      }
      if (RECEIPT_METHODS.has(method)) {
        paramsHash = await receiptParamsHash({ method, params, expected });
        const prior = replayConnectReceipt(receiptKey(await gate.walletId(), gate.vaultRevision()), paramsHash);
        if (prior.status === "hit") {
          return { kind: "replay", result: prior.result, state: await gate.state(origin) };
        }
        if (prior.status === "unknown") {
          return { kind: "unknown", hash: prior.hash };
        }
      }
      return { kind: "proceed" };
    });

    assertLive();

    if (preflight.kind === "neutral") {
      await ui.neutral({ origin, title: CONNECT_TEXT.neutralTitle, sub: CONNECT_TEXT.neutralSub });
      throw userRejected();
    }
    if (preflight.kind === "replay") {
      respondOk(requestId, preflight.result, preflight.state);
      return { terminal: TERMINAL_METHODS.has(method) };
    }
    if (preflight.kind === "unknown") {
      throw outcomeUnknownError(requestId, preflight.hash);
    }

    const ctx = { origin, requestId, method, approvedRevision: "", reservedKey: null, broadcastHash: "" };
    approvals.begin(ctx);
    const result = await rpc(
      origin,
      { method, params },
      {
        // Inside WALLET_LIFECYCLE_LOCK, after dappRpc re-checked the frozen approval context.
        beforeExecute: async ({ executionContext }) => {
          assertLive();
          if (!ctx.approvedRevision || gate.vaultRevision() !== ctx.approvedRevision) {
            throw changedError("Wallet changed while awaiting approval");
          }
          const execChainId = executionContext?.nodeUrl ? chainIdFromNodeUrl(executionContext.nodeUrl) : await gate.chainId();
          checkExpected(expected, { chainId: execChainId, account: String(executionContext?.account ?? "") });
          let key = null;
          if (RECEIPT_METHODS.has(method)) {
            key = receiptKey(String(executionContext?.walletId ?? ""), ctx.approvedRevision);
            const prior = replayConnectReceipt(key, paramsHash);
            if (prior.status === "hit") return { replayed: true, result: prior.result };
            if (prior.status === "unknown") throw outcomeUnknownError(requestId, prior.hash);
          }
          if (!(await verifyOpenerLive(requestId))) {
            throw rpcError(DISCONNECTED, "The requesting app is no longer reachable. Nothing was signed.", {
              reason: "opener_unreachable",
              sent: false,
            });
          }
          assertLive();
          // Reserve a durable "pending" receipt BEFORE handing a transaction to the engine:
          // fail-closed if storage cannot persist it, so an ambiguous broadcast can never double-pay.
          if (method === "dusk_sendTransaction") {
            if (!key || !reserveConnectReceipt(key, paramsHash)) {
              throw rpcError(ERROR_CODES.INTERNAL, "Could not save request state before sending. Nothing was sent.", { sent: false });
            }
            ctx.reservedKey = key;
            tracker.sendHandedOff = true;
          }
          return null;
        },
        onBeforeBroadcast: async ({ hash }) => {
          if (method !== "dusk_sendTransaction" || !ctx.reservedKey || !hash) return;
          ctx.broadcastHash = String(hash);
          tracker.broadcastHash = ctx.broadcastHash;
          attachConnectReceiptHash(ctx.reservedKey, paramsHash, ctx.broadcastHash);
        },
        onExecuteError: async ({ error }) => {
          if (method !== "dusk_sendTransaction" || !ctx.reservedKey) return;
          // Release ONLY when the engine explicitly proved nothing left the device; never trust
          // message-text heuristics on an untagged error after broadcast handoff.
          if (error?.data?.sent === false) {
            releaseConnectReceipt(ctx.reservedKey, paramsHash);
          } else {
            const hash = (typeof error?.data?.hash === "string" && error.data.hash) || ctx.broadcastHash || "";
            markConnectReceiptUnknown(ctx.reservedKey, paramsHash, { hash });
          }
        },
        afterExecute: async ({ executionContext, result: done }) => {
          if (RECEIPT_METHODS.has(method)) {
            const key = ctx.reservedKey ?? receiptKey(String(executionContext?.walletId ?? ""), ctx.approvedRevision);
            putConnectReceipt(key, paramsHash, done);
          }
        },
        txMetaExtras: { connectRequestId: requestId, siteOrigin: origin },
      }
    );
    if (method === "dusk_requestProfiles" || method === "dusk_requestShieldedAddress" || method === "dusk_switchNetwork") gate.changed();
    respondOk(requestId, result, await gate.state(origin));
    return { terminal: TERMINAL_METHODS.has(method) };
  }

  async function handleRequest(msg) {
    const { requestId, method } = msg;
    clearIdleTimer();
    if (busy) {
      respondError(requestId, rpcError(ERROR_CODES.REQUEST_PENDING, "Another request is already open in this window"));
      return;
    }
    if (terminalDone || requestCount >= maxRequests) {
      respondError(requestId, rpcError(ERROR_CODES.UNAUTHORIZED, "This wallet window already finished its requests"));
      terminate(CONNECT_TEXT.limit, { notify: "request_limit" });
      return;
    }
    requestCount += 1;
    busy = true;
    const tracker = { sendHandedOff: false, broadcastHash: "" };
    let outcome = { terminal: TERMINAL_METHODS.has(method) };
    let failed = false;
    let unclearOutcome = false;
    try {
      const locked = await originLock(boundOrigin, () => processRequest(msg, tracker));
      if (!locked.acquired) {
        respondError(requestId, rpcError(ERROR_CODES.REQUEST_PENDING, "Another Dusk Wallet window is already handling a request from this site"));
        outcome = { terminal: false };
        failed = true;
      } else {
        outcome = locked.value;
      }
    } catch (err) {
      if (terminated) return;
      const isUnclearSend =
        method === "dusk_sendTransaction" && (err?.data?.reason === "outcome_unknown" || (tracker.sendHandedOff && err?.data?.sent !== false));
      if (isUnclearSend) {
        unclearOutcome = true;
        const hash = (typeof err?.data?.hash === "string" && err.data.hash) || tracker.broadcastHash || "";
        const replyErr = err?.data?.reason === "outcome_unknown" ? err : outcomeUnknownError(requestId, hash);
        respondError(requestId, replyErr);
      } else {
        respondError(requestId, err);
      }
      failed = true;
    } finally {
      busy = false;
      // Ensure keys never stay unlocked if terminate() raced with an in-flight async step.
      if (terminated) await wipe().catch(() => {});
    }
    if (terminated) return;
    if (unclearOutcome) {
      await finishOutcomeUnknown(CONNECT_TEXT.outcomeUnknown);
      return;
    }
    if (outcome.terminal) {
      await finishTerminal(failed ? CONNECT_TEXT.ended : CONNECT_TEXT.done);
      return;
    }
    ui.status(
      failed ? CONNECT_TEXT.ended : method === "dusk_requestProfiles" ? CONNECT_TEXT.connected : CONNECT_TEXT.continuing,
      failed ? undefined : { busy: true }
    );
    armIdleTimer();
  }

  // A chain read the popup doesn't carry, otherwise a valid REQ of this session: 4200.
  function unsupportedRead(raw, origin) {
    if (busy || terminalDone || requestCount >= maxRequests) return false;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!obj || typeof obj !== "object" || obj.type !== "REQ" || !UNSUPPORTED_READS.has(obj.method)) return false;
    const checked = parsePopupEnvelope(JSON.stringify({ ...obj, method: "dusk_disconnect", params: undefined }));
    if (!checked.ok || checked.msg.boot !== boot) return false;
    if (boundOrigin && (origin !== boundOrigin || checked.msg.sessionId !== boundSessionId)) return false;
    requestCount += 1;
    respondError(checked.msg.requestId, rpcError(ERROR_CODES.UNSUPPORTED, `${obj.method} is not supported over the web-wallet popup transport; query the Dusk node directly`), {
      origin,
      sessionId: checked.msg.sessionId,
    });
    return true;
  }

  function onMessage(event) {
    if (terminated || event.source !== openerWin) return;
    if (event.ports && event.ports.length > 0) return;
    if (!isAllowedPopupOrigin(event.origin, policy)) return;
    const parsed = parsePopupEnvelope(event.data);
    if (!parsed.ok) {
      if (typeof event.data === "string" && /^Disallowed or unknown REQ\.method/.test(parsed.reason)) unsupportedRead(event.data, event.origin);
      return;
    }
    const msg = parsed.msg;
    if (msg.type === "READY" || msg.boot !== boot) return;
    if (boundOrigin && (event.origin !== boundOrigin || msg.sessionId !== boundSessionId)) {
      terminate(CONNECT_TEXT.mismatch, { notify: "session_mismatch" });
      return;
    }
    if (msg.type === "PONG") {
      if (pendingPong && msg.requestId === pendingPong.requestId && msg.nonce === pendingPong.nonce) {
        settlePendingPong(true);
      }
      return;
    }
    if (msg.type === "CLOSE") {
      // Its reason is a token for logs, never words for this window.
      // Authenticated by opener source, origin policy, and boot token even before the first REQ.
      terminate(CONNECT_TEXT.closed, { close: true });
      return;
    }
    if (msg.type !== "REQ") return;
    if (!boundOrigin) {
      boundOrigin = event.origin;
      boundSessionId = msg.sessionId;
    }
    handleRequest(msg).catch(() => {});
  }

  function onPageHide() {
    // The window goes: nothing it unlocked outlives it (zero storage writes).
    clearIdleTimer();
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
    settlePendingPong(false);
    try {
      wipeSync();
    } catch {
      // ignore
    }
  }

  win.addEventListener("message", onMessage);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("beforeunload", onPageHide);
  pollTimer = setInterval(() => {
    if (!terminated && openerGone()) terminate(CONNECT_TEXT.openerGone);
  }, openerPollMs);

  // 5. Only now: READY, with this boot's fresh token and nothing else.
  try {
    openerWin.postMessage(encodePopupEnvelope({ ...HEADER, type: "READY", boot }), "*");
    armIdleTimer();
  } catch {
    terminate(CONNECT_TEXT.noOpener);
  }

  return {
    boot,
    stop: () => terminate(CONNECT_TEXT.ended),
    get boundOrigin() {
      return boundOrigin;
    },
    get terminated() {
      return terminated;
    },
  };
}
