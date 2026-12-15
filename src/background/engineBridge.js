import { runtimeSendMessage } from "../platform/extensionApi.js";
import { canAutoRetryEngineMethod } from "../shared/engineMethodPolicy.js";
import { getSettings } from "../shared/settings.js";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function withTimeout(promise, timeoutMs, label = "Engine call timed out") {
  if (!timeoutMs) return promise;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(label)), timeoutMs);
    }),
  ]);
}

function isTransientMessageError(error) {
  const message = error?.message ?? String(error);
  return (
    message.includes("Receiving end does not exist") ||
    message.includes("Could not establish connection") ||
    message.includes("The message port closed") ||
    message.includes("Promised response from onMessage listener went out of scope")
  );
}

/**
 * @param {{
 *   ensureHost: (method: string) => Promise<number | void>,
 *   engineInstanceId: () => string | null,
 *   noResponseMessage: string,
 * }} host - `engineInstanceId`: the engine `ensureHost` bound, the one engine
 *   page that runs each call (engine/runtime.js): any other copy ignores it
 */
export function createEngineBridge({ ensureHost, engineInstanceId, noResponseMessage }) {
  let lastConfig = null;
  let messageSequence = 0;

  async function ensureConfiguredHost(method) {
    const hostGeneration = await ensureHost(method);
    if (method !== "engine_config" && lastConfig && lastConfig.hostGeneration !== hostGeneration) {
      return configureReadyEngine(hostGeneration);
    }
    return hostGeneration;
  }

  async function callReadyEngine(method, params, options = {}, initialHostGeneration) {
    const id = `${Date.now()}_${++messageSequence}`;
    const timeoutMs = Number(options?.timeoutMs || 0);
    let lastError = null;
    let hostGeneration = initialHostGeneration;

    for (let attempt = 0; attempt < 5; attempt++) {
      const payload = {
        type: "DUSK_ENGINE_CALL",
        id,
        engineInstanceId: engineInstanceId(),
        method,
        params,
      };
      try {
        const response = await withTimeout(runtimeSendMessage(payload), timeoutMs);
        if (!response) throw new Error(noResponseMessage);
        if (response.error) throw response.error;
        return { result: response.result, hostGeneration };
      } catch (error) {
        lastError = error;
        const canRetry =
          isTransientMessageError(error) &&
          attempt < 4 &&
          canAutoRetryEngineMethod(method);
        if (!canRetry) throw error;
        await delay(50 * (attempt + 1));
        hostGeneration = await ensureConfiguredHost(method);
      }
    }

    throw lastError ?? new Error("Engine call failed");
  }

  function invalidateEngineConfig() {
    lastConfig = null;
  }

  async function configureReadyEngine(hostGeneration) {
    const settings = await getSettings();
    if (!settings?.nodeUrl) return hostGeneration;

    const next = {
      nodeUrl: settings.nodeUrl,
      proverUrl: settings.proverUrl,
      archiverUrl: settings.archiverUrl,
      // The node's network, as its settings keep it (settings.js).
      chainId: settings.chainId ?? null,
      accountCount: settings.accountCount,
      selectedAccountIndex: settings.selectedAccountIndex,
    };
    const changed =
      !lastConfig ||
      lastConfig.hostGeneration !== hostGeneration ||
      Object.keys(next).some((key) => lastConfig.settings[key] !== next[key]);
    if (!changed) return hostGeneration;

    const { hostGeneration: actualGeneration } = await callReadyEngine("engine_config", next, {}, hostGeneration);
    const configuredGeneration = actualGeneration ?? hostGeneration;
    lastConfig = { hostGeneration: configuredGeneration, settings: next };
    return configuredGeneration;
  }

  async function engineCall(method, params, options = {}) {
    const hostGeneration = await ensureConfiguredHost(method);
    const { result } = await callReadyEngine(method, params, options, hostGeneration);
    return result;
  }

  async function ensureEngineConfigured() {
    const hostGeneration = await ensureHost("engine_config");
    await configureReadyEngine(hostGeneration);
  }

  async function getEngineStatusStrict() {
    const initialGeneration = await ensureConfiguredHost("engine_status");
    const { result: status, hostGeneration } = await callReadyEngine("engine_status", undefined, {}, initialGeneration);
    return {
      isUnlocked: Boolean(status?.isUnlocked),
      accounts: Array.isArray(status?.accounts) ? status.accounts : [],
      addresses: Array.isArray(status?.addresses) ? status.addresses : [],
      selectedAccountIndex: Number(status?.selectedAccountIndex ?? 0) || 0,
      // The wallet unlocked, by its vault ID, and every wallet held: { key, n }.
      walletKey: String(status?.walletKey ?? ""),
      wallets: Array.isArray(status?.wallets) ? status.wallets : [],
      ...(Number.isInteger(status?.unlockGeneration) ? { unlockGeneration: status.unlockGeneration } : {}),
      ...(Number.isInteger(hostGeneration) ? { hostGeneration } : {}),
    };
  }

  async function getEngineStatus() {
    try {
      return await getEngineStatusStrict();
    } catch {
      return { isUnlocked: false, accounts: [], addresses: [], selectedAccountIndex: 0, walletKey: "", wallets: [] };
    }
  }

  return {
    engineCall,
    ensureEngineConfigured,
    getEngineStatus,
    getEngineStatusStrict,
    invalidateEngineConfig,
  };
}
