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
  // (Not perfect, but works in practice)
  try {
    const matchedClients = await clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    return matchedClients.some((c) => c.url === offscreenUrl);
  } catch {
    return false;
  }
}

// The offscreen document's engine, asked by none's tab, till it answers with its ID.
async function bindOffscreenEngine() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await withTimeout(runtimeSendMessage({ type: "DUSK_ENGINE_PING", tabId: null }), 1000);
      if (response?.ok && response.engineInstanceId && response.tabId == null) {
        engineInstanceId = String(response.engineInstanceId);
        return;
      }
    } catch {
      // The document may still be loading.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Offscreen engine did not start in time");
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
        await offscreenCreateDocument({
          url: OFFSCREEN_PATH,
          reasons: ["BLOBS"],
          justification:
            "Run Dusk wallet engine that requires Blob URLs (URL.createObjectURL) for sandbox worker.",
        });
        offscreenHostGeneration += 1;
        engineInstanceId = null;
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
