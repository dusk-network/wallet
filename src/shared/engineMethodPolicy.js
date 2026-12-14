// Dependency-free retry policy for MV3 engine bridge calls.
// Kept free of imports so the extension service worker never pulls engine code.
// Fail-closed: only explicitly allowlisted idempotent reads/config/lock calls
// may auto-retry on a transient port drop.

export const IDEMPOTENT_ENGINE_METHODS = Object.freeze([
  "engine_config",
  "engine_status",
  "engine_lock",
  "engine_walletAccounts",
  "engine_checkNames",
  "engine_recipientName",
  "engine_contactsOpen",
  "dusk_getPublicBalance",
  "dusk_getMinimumStake",
  "dusk_getStakeInfo",
  "dusk_getStakeOwnerStatus",
  "dusk_getSozuStatus",
  "dusk_encodeDrc20Input",
  "dusk_decodeDrc20Input",
  "dusk_encodeDrc721Input",
  "dusk_decodeDrc721Input",
  "dusk_getDrc20Metadata",
  "dusk_getDrc20Balance",
  "dusk_getDrc721Metadata",
  "dusk_getDrc721OwnerOf",
  "dusk_getDrc721TokenUri",
  "dusk_estimateGas",
  "dusk_getCachedGasPrice",
  "dusk_getShieldedStatus",
  "dusk_getShieldedHistory",
  "dusk_syncShielded",
  "dusk_getShieldedBalance",
  "dusk_handedOverTx",
  "dusk_sendUnderWay",
  "dusk_lastOwnNonce",
]);

export const NON_RETRYABLE_ENGINE_METHODS = Object.freeze([
  "engine_unlock",
  "engine_switchWallet",
  "engine_addWallet",
  "engine_removeWallet",
  "engine_walletId",
  "engine_selectAccount",
  "engine_contactsSeal",
  "dusk_setShieldedCheckpointNow",
  "dusk_sendTransaction",
  "dusk_resendSend",
  "dusk_rebroadcastTx",
  "dusk_cancelSend",
  "dusk_forgetHandedOver",
  "dusk_signMessage",
  "dusk_signAuth",
  "dusk_signTypedData",
]);

const IDEMPOTENT_SET = new Set(IDEMPOTENT_ENGINE_METHODS);

export function canAutoRetryEngineMethod(method) {
  return typeof method === "string" && IDEMPOTENT_SET.has(method);
}
