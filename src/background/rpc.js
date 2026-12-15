// RPC Handler (from dApps): the extension's host for the shared dApp RPC (shared/dappRpc.js).
// The engine runs in the offscreen document (or the engine page on Firefox),
// approvals open the notification window (pending.js), and connected sites
// hear chain changes (dappEvents.js).

import { createDappRpc } from "../shared/dappRpc.js";
import { dropUnclearTxMeta, patchTxMeta, putTxMeta } from "../shared/txStore.js";
import {
  engineCall,
  engineInstanceId,
  ensureEngineConfigured,
  getEngineStatus,
  getEngineStatusStrict,
  invalidateEngineConfig,
} from "./engineHost.js";
import { cancelPendingApprovals, requestUserApproval, sendOutcome } from "./pending.js";
import { siteWalletId } from "./siteWallet.js";
import { notifyTxSubmitted } from "./txNotify.js";
import { readCurrent, siteNames } from "./siteNames.js";
import { handOverRequestLink } from "./requestLinks.js";
import { broadcastChainChangedAll } from "./dappEvents.js";
import { getExtensionApi, runtimeGetURL, tabsCreate } from "../platform/extensionApi.js";

// A site's send is kept in Activity, with its transaction's ID and signed
// bytes, before the engine hands it to the node, as on the web (dappRpc.js
// `_onBeforePropagate`). The engine runs in another page, and a function
// doesn't cross extension messaging: what keeps it stays here, under a one-off
// ID the engine's call carries and the engine asks by
// (DUSK_ENGINE_PRE_PROPAGATE), good once and only while that call is under way.
const keepers = new Map();

async function callEngine(method, params, ...rest) {
  const keep = params?._onBeforePropagate;
  if (typeof keep !== "function") return engineCall(method, params, ...rest);
  const { _onBeforePropagate: _kept, ...wire } = params;
  const id = globalThis.crypto.randomUUID();
  let keeping = null;
  keepers.set(id, (signed) => (keeping = keep(signed)));
  try {
    return await engineCall(method, { ...wire, _prePropagateId: id }, ...rest);
  } finally {
    keepers.delete(id);
    // Kept, or not, before the send's outcome is read: one the engine never
    // handed over is dropped, one it may have stays.
    await keeping?.catch(() => {});
  }
}

/**
 * The engine's ask, as it's about to hand a site's send to the node: whether
 * it's kept. False for an ID no call under way here gave, or one asked by
 * before, or an ask from an engine page the calls aren't bound to (another
 * copy of it saw the call go by, and runs none); nothing's handed over then.
 * Throws where it couldn't be kept.
 * @param {{ id?: string, engineInstanceId?: string, hash?: string, hex?: string, nonce?: string, account?: string, profileIndex?: number }} message
 * @returns {Promise<boolean>}
 */
export async function keepBeforePropagate({ id, engineInstanceId: from, hash, hex, nonce, account, profileIndex } = {}) {
  const key = String(id ?? "");
  const keep = keepers.get(key);
  const bound = engineInstanceId();
  if (!keep || !bound || from !== bound) return false;
  keepers.delete(key);
  await keep({ hash: String(hash ?? ""), hex, nonce, account, profileIndex });
  return true;
}

export const handleRpc = createDappRpc({
  engineCall: (...args) => callEngine(...args),
  ensureEngineConfigured: (...args) => ensureEngineConfigured(...args),
  getEngineStatus: (...args) => getEngineStatus(...args),
  getEngineStatusStrict: (...args) => getEngineStatusStrict(...args),
  invalidateEngineConfig: (...args) => invalidateEngineConfig(...args),
  requestUserApproval: (...args) => requestUserApproval(...args),
  cancelPendingApprovals: (...args) => cancelPendingApprovals(...args),
  sendOutcome: (...args) => sendOutcome(...args),
  siteWalletId: (...args) => siteWalletId(...args),
  notifyTxSubmitted: (...args) => notifyTxSubmitted(...args),
  readCurrent: (...args) => readCurrent(...args),
  siteNames: (...args) => siteNames(...args),
  handOverRequestLink: (...args) => handOverRequestLink(...args),
  broadcastChainChangedAll: (...args) => broadcastChainChangedAll(...args),
  putTxMeta: (...args) => putTxMeta(...args),
  patchTxMeta: (...args) => patchTxMeta(...args),
  dropUnclearTxMeta: (...args) => dropUnclearTxMeta(...args),
  walletVersion: () => getExtensionApi()?.runtime?.getManifest?.()?.version ?? "",
  // No wallet yet: its setup opens in a tab of its own.
  openSetup: () => {
    tabsCreate({ url: runtimeGetURL("full.html") }).catch(() => {});
  },
});
