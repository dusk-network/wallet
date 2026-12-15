// Offscreen engine bridge.
// Splits out the offscreen-document lifecycle + message retries from background/index.

import { ERROR_CODES, rpcError } from "../shared/errors.js";
import {
  getExtensionApi,
  offscreenCreateDocument,
  runtimeGetContexts,
  runtimeGetURL,
  runtimeSendMessage,
} from "../platform/extensionApi.js";
import { createEngineBridge, withTimeout } from "./engineBridge.js";

const OFFSCREEN_PATH = "offscreen.html";

/**
 * Prevent multiple concurrent createDocument() calls.
 * @type {Promise<void> | null}
 */
let offscreenCreating = null;
let offscreenHostGeneration = 0;
// The engine calls go to: the offscreen document's, by the ID it gave
// (engine/runtime.js). A copy of offscreen.html opened in a tab has a tab, and
// never answers for it. Learned again whenever the document is.
let engineInstanceId = null;
let binding = null;
let notifyBindingReady = null;

const BIND_TOTAL_TIMEOUT_MS = 3_000;
const BIND_PING_TIMEOUT_MS = 500;
const BIND_RETRY_DELAY_MS = 50;

const ext = getExtensionApi();

async function hasOffscreenDocument() {
  const offscreenUrl = runtimeGetURL(OFFSCREEN_PATH);

  // Chrome 114+ has runtime.getContexts() which can detect OFFSCREEN_DOCUMENT.
  try {
    const contexts = await runtimeGetContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    return Array.isArray(contexts) && contexts.length > 0;
  } catch {
    // ignore and fall back
  }

  // Fallback for older Chrome versions: use Service Worker Clients API.
  // An offscreen document has frameType "none", whereas a copy of offscreen.html
  // opened in a browser tab has frameType "top-level".
  try {
    const matchedClients = await clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    return matchedClients.some(
      (c) => c.url === offscreenUrl && c.frameType === "none"
    );
  } catch {
    return false;
  }
}

// The offscreen document's engine, asked by none's tab, till it answers with its ID
// or announces itself via handleEngineReady(). Bounded by BIND_TOTAL_TIMEOUT_MS.
async function bindOffscreenEngine() {
  if (engineInstanceId) return;
  const deadline = Date.now() + BIND_TOTAL_TIMEOUT_MS;
  const readySignal = new Promise((resolve) => {
    notifyBindingReady = resolve;
  });
  try {
    while (!engineInstanceId) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const response = await Promise.race([
          readySignal.then(() => ({ readyViaEvent: true })),
          withTimeout(
            runtimeSendMessage({ type: "DUSK_ENGINE_PING", tabId: null }),
            Math.min(BIND_PING_TIMEOUT_MS, remaining)
          ),
        ]);
        if (engineInstanceId) return;
        if (response?.ok && response.engineInstanceId && response.tabId == null) {
          engineInstanceId = String(response.engineInstanceId);
          return;
        }
      } catch {
        if (engineInstanceId) return;
        // The document may still be loading.
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await Promise.race([
        readySignal,
        new Promise((resolve) => setTimeout(resolve, Math.min(BIND_RETRY_DELAY_MS, left))),
      ]);
    }
    if (!engineInstanceId) {
      throw new Error("Offscreen engine did not start in time");
    }
  } finally {
    notifyBindingReady = null;
  }
}

async function ensureOffscreenDocument() {
  if (!ext?.offscreen?.createDocument) {
    throw rpcError(
      ERROR_CODES.UNSUPPORTED,
      "chrome.offscreen API is not available. Use Chrome/Chromium 109+ (MV3)."
    );
  }

  if (!(await hasOffscreenDocument())) {
    if (!offscreenCreating) {
      offscreenCreating = (async () => {
        engineInstanceId = null;
        await offscreenCreateDocument({
          url: OFFSCREEN_PATH,
          reasons: ["BLOBS"],
          justification:
            "Run Dusk wallet engine that requires Blob URLs (URL.createObjectURL) for sandbox worker.",
        });
        offscreenHostGeneration += 1;
      })();
    }
    try {
      await offscreenCreating;
    } finally {
      offscreenCreating = null;
    }
  }

  if (!engineInstanceId) {
    binding ??= bindOffscreenEngine().finally(() => {
      binding = null;
    });
    await binding;
  }
  return offscreenHostGeneration;
}

/**
 * The engine's word that its page loaded: the offscreen document's alone (one
 * with a tab is a copy of its page), a new engine, bound from here on.
 * @param {{ type?: string, engineInstanceId?: string }} message
 * @param {{ tab?: object }} [sender]
 */
export function handleEngineReady(message, sender) {
  if (message?.type !== "DUSK_ENGINE_READY" || sender?.tab) return;
  offscreenHostGeneration += 1;
  engineInstanceId = message.engineInstanceId ? String(message.engineInstanceId) : null;
  if (engineInstanceId && notifyBindingReady) notifyBindingReady();
}

const bridge = createEngineBridge({
  ensureHost: ensureOffscreenDocument,
  engineInstanceId: () => engineInstanceId,
  noResponseMessage: "No response from offscreen engine",
});

export const currentEngineInstanceId = () => engineInstanceId;

export const {
  engineCall,
  ensureEngineConfigured,
  getEngineStatus,
  getEngineStatusStrict,
  invalidateEngineConfig,
} = bridge;
