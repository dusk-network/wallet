// Engine page bridge for Firefox.
//
// Firefox MV3 does not support chrome.offscreen. We host the wallet engine
// inside a hidden extension page (engine.html) and communicate via runtime
// messages (same protocol as offscreen).

import { ERROR_CODES, rpcError } from "../shared/errors.js";
import {
  getExtensionApi,
  runtimeGetURL,
  runtimeSendMessage,
  tabsCreate,
  tabsGet,
  tabsHide,
  tabsQuery,
} from "../platform/extensionApi.js";
import { createEngineBridge, withTimeout } from "./engineBridge.js";

const ENGINE_PAGE_PATH = "engine.html";
const ENGINE_TAB_SESSION_KEY = "dusk_engine_tab_id";

async function readStoredEngineTabId() {
  try {
    const store = ext?.storage?.session;
    if (!store?.get) return null;
    const res = await store.get(ENGINE_TAB_SESSION_KEY);
    const id = res?.[ENGINE_TAB_SESSION_KEY];
    return typeof id === "number" ? id : null;
  } catch {
    return null;
  }
}

function writeStoredEngineTabId(tabId) {
  try {
    const store = ext?.storage?.session;
    if (!store?.set) return;
    if (tabId == null) store.remove?.(ENGINE_TAB_SESSION_KEY)?.catch?.(() => {});
    else store.set({ [ENGINE_TAB_SESSION_KEY]: tabId })?.catch?.(() => {});
  } catch {
    // Best-effort session persistence; in-memory binding remains authoritative.
  }
}

/**
 * Prevent multiple concurrent engine page creations.
 * @type {Promise<void> | null}
 */
let engineCreating = null;

let engineTabId = null;
let engineHostGeneration = 0;
const ext = getExtensionApi();
let engineReady = false;
let engineReadyPromise = null;
let engineReadyResolve = null;
let engineReadyError = null;
// The engine calls go to: the one in the engine tab, by the ID it gave
// (engine/runtime.js). Another engine.html tab, as one restored or opened by
// hand, never answers for it. Learned again whenever the tab is.
let engineInstanceId = null;

async function hideEngineTab(tabId) {
  if (tabId == null) return;
  try {
    if (ext?.tabs?.hide) {
      await tabsHide([tabId]);
    }
  } catch {
    // ignore
  }
}

async function findExistingEngineTab() {
  const url = runtimeGetURL(ENGINE_PAGE_PATH);
  if (!url) return null;
  try {
    const tabs = await tabsQuery({ url: [url] });
    if (Array.isArray(tabs) && tabs.length) {
      const remembered = await readStoredEngineTabId();
      if (remembered != null) {
        const match = tabs.find((tab) => tab?.id === remembered);
        if (match) return match;
      }
      return tabs[0];
    }
  } catch {
    // ignore
  }
  return null;
}

async function ensureEnginePage(transportOnly = false) {
  if (engineTabId != null) {
    try {
      await tabsGet(engineTabId);
    } catch {
      engineTabId = null;
      engineInstanceId = null;
    }
  }

  if (engineTabId == null && !engineCreating) {
    engineCreating = (async () => {
      const existing = await findExistingEngineTab();
      if (existing?.id != null) {
        engineTabId = existing.id;
      } else {
        const url = runtimeGetURL(ENGINE_PAGE_PATH);
        if (!url) {
          throw rpcError(ERROR_CODES.INTERNAL, "Engine page URL not available");
        }
        const tab = await tabsCreate({ url, active: false });
        engineTabId = tab?.id ?? null;
      }
      writeStoredEngineTabId(engineTabId);

      engineInstanceId = null;
      engineReady = false;
      engineReadyError = null;
      engineReadyPromise = null;
      await hideEngineTab(engineTabId);
      engineHostGeneration += 1;
    })();
  }

  if (engineCreating) {
    try {
      await engineCreating;
    } finally {
      engineCreating = null;
    }
  }

  if (transportOnly || !engineInstanceId) await waitForEngineTransport();
  if (!transportOnly) await waitForEngineReady();
  return engineHostGeneration;
}

// What's told as the engine's tab closes, and the wallet open in it with it.
const closedListeners = new Set();

/**
 * Hears the engine's tab closing, which ends the wallet open in it, as a lock does.
 * @param {() => void} listener
 */
export function onEngineClosed(listener) {
  closedListeners.add(listener);
}

if (ext?.tabs?.onRemoved) {
  try {
    ext.tabs.onRemoved.addListener((tabId) => {
      if (tabId === engineTabId) {
        engineTabId = null;
        writeStoredEngineTabId(null);
        engineInstanceId = null;
        engineReady = false;
        engineReadyError = null;
        engineReadyPromise = null;
        // The wallet went with its tab: pages say it's locked, and an
        // approval open asks for the unlock before its answer.
        runtimeSendMessage({ type: "DUSK_UI_LOCK_STATE", isUnlocked: false, reason: "engine_closed" }).catch(() => {});
        for (const listener of closedListeners) {
          try {
            listener();
          } catch {
            // One that fails doesn't stop the others.
          }
        }
      }
    });
  } catch {
    // ignore
  }
}

// The engine in the engine tab, asked by that tab: whichever answered, bound.
// One that isn't the engine bound before is a new engine.
function pingEngineTab(timeoutMs) {
  const tabId = engineTabId;
  return withTimeout(runtimeSendMessage({ type: "DUSK_ENGINE_PING", tabId }), timeoutMs).then((response) => {
    if (!response?.ok || !response.engineInstanceId || tabId == null || response.tabId !== tabId || tabId !== engineTabId) return null;
    if (engineInstanceId && engineInstanceId !== response.engineInstanceId) engineHostGeneration += 1;
    engineInstanceId = String(response.engineInstanceId);
    return response;
  });
}

async function waitForEngineTransport() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      if (await pingEngineTab(1000)) return;
    } catch {
      // The tab may still be loading.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Engine page did not start in time");
}

function waitForEngineReady(timeoutMs = 120_000) {
  if (engineReady) return Promise.resolve();

  if (!engineReadyPromise) {
    engineReadyPromise = new Promise((resolve) => {
      engineReadyResolve = resolve;
    });
  }

  if (engineTabId != null) {
    pingEngineTab(2000).then(
      (resp) => {
        if (resp?.ready || resp?.error) {
          markEngineReady({
            type: "DUSK_ENGINE_READY",
            ok: Boolean(resp.ready) && !resp.error,
            error: resp.error ?? "",
          });
        }
      },
      () => {}
    );
  }

  if (!timeoutMs) return engineReadyPromise;

  return Promise.race([
    engineReadyPromise,
    new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error("Engine page did not become ready in time"));
      }, timeoutMs);
    }),
  ]);
}

/**
 * The engine's word that its page loaded: the engine tab's alone (another
 * engine.html tab's is a copy's), a new engine, bound from here on.
 * @param {{ type?: string, ok?: boolean, error?: string, engineInstanceId?: string }} message
 * @param {{ tab?: { id?: number } }} [sender]
 */
export function handleEngineReady(message, sender) {
  if (engineTabId == null || sender?.tab?.id !== engineTabId) return;
  markEngineReady(message);
  engineInstanceId = message?.engineInstanceId ? String(message.engineInstanceId) : null;
}

function markEngineReady(message) {
  if (message?.type === "DUSK_ENGINE_READY" && engineReady) {
    engineHostGeneration += 1;
  }
  engineReady = true;
  if (message?.ok === false) {
    engineReadyError = new Error(
      message.error || "Engine preload failed"
    );
  }
  if (engineReadyResolve) {
    engineReadyResolve();
    engineReadyResolve = null;
  }
}

const bridge = createEngineBridge({
  ensureHost: async (method) => {
    const transportOnly = method === "engine_status" || method === "engine_lock";
    const hostGeneration = await ensureEnginePage(transportOnly);
    if (engineReadyError && !transportOnly) throw engineReadyError;
    return hostGeneration;
  },
  engineInstanceId: () => engineInstanceId,
  noResponseMessage: "No response from engine page",
});

export const currentEngineInstanceId = () => engineInstanceId;

export const {
  engineCall,
  ensureEngineConfigured,
  getEngineStatus,
  getEngineStatusStrict,
  invalidateEngineConfig,
} = bridge;
