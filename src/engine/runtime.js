import { preloadProtocolDriver, setHandOverHook, startShieldedSync } from "../shared/walletEngine.js";
import { callEngine } from "./methods.js";
import { serializeError } from "../shared/transport.js";
import { keepPrimaryNamesWith } from "../shared/duskNames.js";
import { followTransaction } from "./txFollower.js";
import { getExtensionApi, runtimeSendMessage, tabsGetCurrent } from "../platform/extensionApi.js";

// ---------------------------------------------------------------------------
// Tx tracking (MetaMask-style)
// ---------------------------------------------------------------------------

const activeTxWatches = new Set();
const ext = getExtensionApi();
let enginePreloadError = null;
let enginePreloadDone = false;

// This engine's own ID, new each time its page loads. The background binds its
// calls to one engine by it (engineBridge.js), so another copy of the page (a
// second engine tab on Firefox, offscreen.html opened in a tab) never runs a
// call, a site's send among them, nor answers for the one that does.
const engineInstanceId = globalThis.crypto.randomUUID();
// The tab it runs in: none for Chrome's offscreen document, which has no tabs API.
const ownTabId = tabsGetCurrent().then((tab) => tab?.id ?? null, () => null);

// `epoch`: the wallet's transaction-store reset count when the send began,
// passed back with each event so the background keeps nothing of it after a
// reset (txStore.js).
async function watchTxExecuted(hash, epoch) {
  if (!hash || typeof hash !== "string") return;
  if (activeTxWatches.has(hash)) return;
  activeTxWatches.add(hash);

  try {
    if (await followTransaction(hash, epoch, runtimeSendMessage)) {
      startShieldedSync({ force: false }).catch(() => {});
    }
  } finally {
    activeTxWatches.delete(hash);
  }
}

// A payment from Send is kept with its transaction's ID and nonce in the
// background before it's handed to the node, on every try (waitingSends.js):
// nothing is handed over without the background's word that it's kept.
setHandOverHook(async ({ sendId, hash, nonce }) => {
  const kept = await runtimeSendMessage({ type: "DUSK_ENGINE_HANDING_OVER", sendId, hash, ...(nonce ? { nonce } : {}) });
  if (kept?.ok !== true) throw new Error("Not kept");
});

// A site's send is kept in the background before it's handed to the node, as
// on the web (dappRpc.js): a function can't cross extension messaging, so the
// background's call carries a one-off ID for what keeps it there instead, and
// nothing's handed over without the background's word, by that ID, that it's
// kept (walletEngine.js submit: anything else and it isn't sent).
function keptBeforePropagate(params) {
  if (!params || typeof params !== "object" || !Object.hasOwn(params, "_prePropagateId")) return params;
  const { _prePropagateId: id, ...tx } = params;
  return {
    ...tx,
    _onBeforePropagate: async ({ hash, hex, nonce, account, profileIndex } = {}) => {
      const kept = await runtimeSendMessage({ type: "DUSK_ENGINE_PRE_PROPAGATE", id: String(id ?? ""), engineInstanceId, hash, hex, nonce, account, profileIndex });
      if (kept?.ok !== true) throw new Error("Not kept");
    },
  };
}

// Chrome's offscreen document has no storage, so the background keeps the
// engine's .dusk name checks, from Firefox's engine page too.
keepPrimaryNamesWith((nodeUrl, account, name) =>
  runtimeSendMessage({ type: "DUSK_NAME_CHECKED", nodeUrl, account, name }).catch(() => {})
);

ext?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (!message) return;

  // Asked of the engine in one tab (Firefox's engine page), or of the one in
  // none (Chrome's offscreen document): any other copy stays silent, so the
  // answer, and the ID in it, is that engine's.
  if (message.type === "DUSK_ENGINE_PING") {
    ownTabId.then((tabId) => {
      if ((message.tabId ?? null) !== tabId) return;
      sendResponse({
        ok: true,
        ready: enginePreloadDone && !enginePreloadError,
        error: enginePreloadError?.message ?? "",
        engineInstanceId,
        tabId,
      });
    });
    return true;
  }

  if (message.type !== "DUSK_ENGINE_CALL") return;
  // The background alone: what it checks, the password on big sends among it,
  // no page in a tab goes round.
  if (sender?.tab) return;
  // Bound to another engine: that one runs it and answers. Lock is the one
  // exception: every surviving engine page locks itself so a duplicate tab can
  // never remain unlocked after a background restart, while staying silent so
  // only the bound engine replies to the background's call.
  if (message.engineInstanceId !== engineInstanceId) {
    if (message.method === "engine_lock") {
      Promise.resolve(callEngine("extension", "engine_lock", {})).catch(() => {});
    }
    return;
  }

  (async () => {
    try {
      const { id, method, params } = message;

      const result = await callEngine("extension", method, keptBeforePropagate(params), watchTxExecuted);
      sendResponse({ id, result });
      if (method === "engine_unlock" || method === "engine_switchWallet") startShieldedSync().catch(() => {});
    } catch (err) {
      sendResponse({ id: message?.id, error: serializeError(err) });
    }
  })();

  return true;
});

// Notify background that the engine page is ready to accept calls.
(async () => {
  try {
    await preloadProtocolDriver();
  } catch (err) {
    enginePreloadError = err;
  } finally {
    enginePreloadDone = true;
  }

  runtimeSendMessage(
    {
      type: "DUSK_ENGINE_READY",
      ok: !enginePreloadError,
      error: enginePreloadError?.message ?? "",
      engineInstanceId,
    },
    { allowLastError: true }
  ).catch(() => {});
})();
