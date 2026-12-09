// Standalone web's host for the shared dApp RPC (shared/dappRpc.js), run inside the
// isolated `/connect.html` window: the engine is this window's own (wallet/localBus.js
// holds its tab lease), approvals render in this window (web/connect.js), and the
// extension's side effects (system notices, sites' event channels) have no web twin.

import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { normalizeNullifiers } from "../shared/bytes.js";
import { dropUnclearTxMeta, patchTxMeta, putTxMeta } from "../shared/txStore.js";
import {
  getCachedGasPrice,
  getDrc20Metadata,
  getDrc721Metadata,
  getDrc721OwnerOf,
  getDrc721TokenUri,
  handedOverTx,
  sendTransaction,
  signAuth,
  signMessage,
  signTypedData,
} from "../shared/walletEngine.js";
import { readPaymentLink } from "@dusk-network/app-core/payment-links";

// The engine methods a site's request reaches through dappRpc.js, and nothing else.
const ENGINE_METHODS = /*#__PURE__*/ Object.freeze({
  dusk_getCachedGasPrice: (params) => getCachedGasPrice(params),
  dusk_getDrc20Metadata: (params) => getDrc20Metadata(params),
  dusk_getDrc721Metadata: (params) => getDrc721Metadata(params),
  dusk_getDrc721OwnerOf: (params) => getDrc721OwnerOf(params),
  dusk_getDrc721TokenUri: async (params) => String(await getDrc721TokenUri(params)),
  dusk_signMessage: (params) => signMessage(params),
  dusk_signAuth: (params) => signAuth(params),
  dusk_signTypedData: (params) => signTypedData(params),
  // As the extension's engine answers it (engine/runtime.js): the hash, a public
  // send's nonce, and a shielded one's nullifiers for its record.
  dusk_sendTransaction: async ({ txEpoch: _txEpoch, ...params }) => {
    const result = await sendTransaction(params);
    const resp = { hash: result.hash };
    const nullifiers = normalizeNullifiers(result?.nullifiers);
    if (nullifiers.length) resp.nullifiers = nullifiers;
    if (result.nonce !== undefined && result.nonce !== null) resp.nonce = result.nonce?.toString?.() ?? String(result.nonce);
    return resp;
  },
});

/**
 * @param {{
 *   backend: NonNullable<typeof import("../wallet/localBus.js").webConnectBackend>,
 *   requestUserApproval: (kind: string, origin: string, params: object, shown: object, opts?: object) => Promise<any>,
 *   cancelApprovals?: (reason: string) => void,
 *   walletVersion?: string,
 * }} deps
 */
export function createWebConnectHost({ backend, requestUserApproval, cancelApprovals = () => {}, walletVersion = "" }) {
  const status = async () => backend.status();
  return {
    engineCall: async (method, params) => {
      const run = Object.hasOwn(ENGINE_METHODS, method) ? ENGINE_METHODS[method] : null;
      if (!run) throw rpcError(ERROR_CODES.METHOD_NOT_FOUND, `Unknown engine method: ${method}`);
      return run(params ?? {});
    },
    ensureEngineConfigured: () => backend.ensureEngineConfigured(),
    getEngineStatus: status,
    getEngineStatusStrict: status,
    // This window configures its engine from the settings on every call.
    invalidateEngineConfig: () => {},
    requestUserApproval,
    cancelPendingApprovals: (_origin, reason) => cancelApprovals(String(reason ?? "")),
    // Its outcome goes back to the site in the RES itself.
    sendOutcome: () => {},
    siteWalletId: (s) => backend.siteWalletId(s),
    notifyTxSubmitted: async () => {},
    readCurrent: (fn) => fn(),
    // No .dusk lookups from this window: profiles go without names.
    siteNames: async () => new Map(),
    // dusk_openPaymentLink hands a web wallet's link to the extension's Send. This
    // window is that web wallet: a readable link gets 4200 (open it in the wallet
    // itself), an unreadable one -32602, the same whether or not a vault exists here.
    handOverRequestLink: async (_origin, link) => {
      const read = typeof link === "string" ? readPaymentLink(link) : null;
      if (!read?.link) throw rpcError(ERROR_CODES.INVALID_PARAMS, read?.problem || "params.link must be a Dusk payment request link");
      throw rpcError(ERROR_CODES.UNSUPPORTED, "Open payment links in Dusk Wallet directly; the web wallet's connect window doesn't take them");
    },
    // Other tabs re-read the network (session.js); the site hears it in the RES's state.
    broadcastChainChangedAll: async () => backend.notifyOtherTabs(),
    // Inside WALLET_LIFECYCLE_LOCK already (Web Locks aren't re-entrant), and only
    // while this window still holds the tab lease.
    putTxMeta: (hash, meta, opts = {}) => putTxMeta(hash, meta, { ...opts, lock: false, useDefaultFence: false, fence: () => backend.isCurrentOwner() }),
    patchTxMeta: (hash, patch, opts = {}) => patchTxMeta(hash, patch, { ...opts, lock: false, useDefaultFence: false, fence: () => backend.isCurrentOwner() }),
    dropUnclearTxMeta: (hash, opts = {}) => dropUnclearTxMeta(hash, { ...opts, lock: false, useDefaultFence: false, fence: () => backend.isCurrentOwner() }),
    handedOverTx,
    walletVersion: () => walletVersion,
    openSetup: () => {},
  };
}
