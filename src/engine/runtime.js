import { preloadProtocolDriver, setHandOverHook, startShieldedSync } from "../shared/walletEngine.js";
import { callEngine } from "./methods.js";
import { serializeError } from "../shared/transport.js";
import { keepPrimaryNamesWith } from "../shared/duskNames.js";
import { followTransaction } from "./txFollower.js";
import { getExtensionApi, runtimeSendMessage } from "../platform/extensionApi.js";

// ---------------------------------------------------------------------------
// Tx tracking (MetaMask-style)
// ---------------------------------------------------------------------------

const activeTxWatches = new Set();
const ext = getExtensionApi();
let enginePreloadError = null;
let enginePreloadDone = false;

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

// Chrome's offscreen document has no storage, so the background keeps the
// engine's .dusk name checks, from Firefox's engine page too.
keepPrimaryNamesWith((nodeUrl, account, name) =>
  runtimeSendMessage({ type: "DUSK_NAME_CHECKED", nodeUrl, account, name }).catch(() => {})
);

ext?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (!message) return;

  if (message.type === "DUSK_ENGINE_PING") {
    sendResponse({
      ok: true,
      ready: enginePreloadDone && !enginePreloadError,
      error: enginePreloadError?.message ?? "",
    });
    return true;
  }

  if (message.type !== "DUSK_ENGINE_CALL") return;
  // The background alone: what it checks, the password on big sends among it,
  // no page in a tab goes round.
  if (sender?.tab) return;

  (async () => {
    try {
      const { id, method, params } = message;

      const result = await callEngine("extension", method, params, watchTxExecuted);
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
    },
    { allowLastError: true }
  ).catch(() => {});
})();
