// RPC Handler (from dApps): the extension's host for the shared dApp RPC (shared/dappRpc.js).
// The engine runs in the offscreen document (or the engine page on Firefox),
// approvals open the notification window (pending.js), and connected sites
// hear chain changes (dappEvents.js).

import { createDappRpc } from "../shared/dappRpc.js";
import { putTxMeta } from "../shared/txStore.js";
import {
  engineCall,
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

export const handleRpc = createDappRpc({
  engineCall: (...args) => engineCall(...args),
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
  walletVersion: () => getExtensionApi()?.runtime?.getManifest?.()?.version ?? "",
  // No wallet yet: its setup opens in a tab of its own.
  openSetup: () => {
    tabsCreate({ url: runtimeGetURL("full.html") }).catch(() => {});
  },
});
