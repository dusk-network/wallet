// Runs only in the engine page or the local wallet. The extension service
// worker reaches it by message. Only explicitly marked calls are available
// to the connect window or the local UI command dispatcher.
import * as engine from "../shared/walletEngine.js";
import { bytesToTransportHex, normalizeNullifiers } from "../shared/bytes.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { serializeStakeInfo } from "../shared/transport.js";
import { lookupPrimaryName, lookupRecipientName } from "../shared/duskNames.js";

export function unlockedNow() {
  return { accounts: engine.getAccounts(), walletKey: engine.getWalletKey(), wallets: engine.getWallets() };
}

export function engineStatus(ownsSession = true) {
  const isUnlocked = ownsSession && engine.isUnlocked();
  return {
    isUnlocked,
    ...(isUnlocked ? unlockedNow() : { accounts: [], walletKey: "", wallets: [] }),
    addresses: isUnlocked ? engine.getAddresses() : [],
    selectedAccountIndex: isUnlocked ? engine.getSelectedAccountIndex() : 0,
    ...(isUnlocked && typeof engine.getUnlockGeneration === "function" ? { unlockGeneration: engine.getUnlockGeneration() } : {}),
  };
}

async function checkNames({ accounts, nodeUrl }) {
  const own = engine.isUnlocked() ? engine.getAccounts() : [];
  await Promise.all((Array.isArray(accounts) ? accounts : [])
    .filter(account => own.includes(account))
    .map(account => lookupPrimaryName(account, { nodeUrl })));
  return true;
}

function sent({ hash, nonce, nullifiers }) {
  const pending = normalizeNullifiers(nullifiers);
  return { hash, ...(nonce != null && { nonce: String(nonce) }), ...(pending.length && { nullifiers: pending }) };
}

const methods = {
  engine_config: { run: p => { engine.configure(p); return true; } },
  engine_status: { run: () => engineStatus() },
  engine_unlock: { run: async ({ wallets, walletKey }) => {
    if (!Array.isArray(wallets) || !wallets.length) throw rpcError(ERROR_CODES.INVALID_PARAMS, "wallets are required");
    await engine.unlockWallets({ wallets, walletKey });
    return unlockedNow();
  } },
  engine_lock: { run: () => { engine.lock(); return true; } },
  engine_switchWallet: { local: true, run: async ({ walletKey }) => {
    await engine.switchWallet({ walletKey });
    return unlockedNow();
  } },
  engine_addWallet: { local: true, run: p => engine.addWallet(p) },
  engine_removeWallet: { local: true, run: p => engine.removeWallet(p) },
  engine_walletAccounts: { local: true, run: p => engine.walletAccountsOf(p) },
  engine_walletId: { local: true, run: p => engine.walletIdOf(p.mnemonic) },
  engine_selectAccount: { local: true, run: p => engine.selectAccountIndex(p) },
  engine_checkNames: { run: checkNames },
  engine_recipientName: { run: p => lookupRecipientName(p.recipient, { nodeUrl: p.nodeUrl }) },
  engine_contactsOpen: { local: true, run: p => engine.openContactsRecords(p.records) },
  engine_contactsSeal: { local: true, run: p => engine.sealContactsRecord(p.text) },
  dusk_getPublicBalance: { local: true, run: p => engine.getPublicBalance(p), wire: b => ({ nonce: String(b.nonce), value: String(b.value) }) },
  dusk_getMinimumStake: { local: true, run: () => engine.getMinimumStake(), wire: String },
  dusk_getStakeInfo: { local: true, run: p => engine.getStakeInfo(p), wire: serializeStakeInfo },
  dusk_getStakeOwnerStatus: { local: true, run: p => engine.getStakeOwnerStatus(p) },
  dusk_getSozuStatus: { local: true, run: p => engine.getSozuStatus(p) },
  dusk_encodeDrc20Input: { local: true, run: p => engine.encodeDrc20Input(p), wire: bytesToTransportHex },
  dusk_decodeDrc20Input: { local: true, run: p => engine.decodeDrc20Input(p) },
  dusk_encodeDrc721Input: { run: p => engine.encodeDrc721Input(p), wire: bytesToTransportHex },
  dusk_decodeDrc721Input: { local: true, run: p => engine.decodeDrc721Input(p) },
  dusk_getDrc20Metadata: { local: true, connect: true, run: p => engine.getDrc20Metadata(p) },
  dusk_getDrc20Balance: { local: true, run: p => engine.getDrc20Balance(p), wire: String },
  dusk_getDrc721Metadata: { local: true, connect: true, run: p => engine.getDrc721Metadata(p) },
  dusk_getDrc721OwnerOf: { local: true, connect: true, run: p => engine.getDrc721OwnerOf(p) },
  dusk_getDrc721TokenUri: { local: true, connect: true, run: p => engine.getDrc721TokenUri(p), wire: String },
  dusk_estimateGas: { run: p => engine.getGasPrice(p) },
  dusk_getCachedGasPrice: { local: true, connect: true, run: p => engine.getCachedGasPrice(p) },
  dusk_getShieldedStatus: { local: true, run: () => engine.getShieldedStatus() },
  dusk_getShieldedHistory: { local: true, run: () => engine.getShieldedHistory() },
  dusk_syncShielded: { run: p => engine.startShieldedSync(p) },
  dusk_setShieldedCheckpointNow: { local: true, run: p => engine.setShieldedCheckpointNow(p) },
  dusk_getShieldedBalance: { local: true, run: () => engine.getShieldedBalance(), wire: b => ({
    value: String(b?.value ?? 0n), spendable: String(b?.spendable ?? b?.value ?? 0n),
  }) },
  dusk_sendTransaction: { local: true, connect: true, watch: true, run: p => engine.sendTransaction(p), wire: sent },
  dusk_resendSend: { local: true, watch: true, run: p => engine.resendSend(p), wire: sent },
  dusk_rebroadcastTx: { local: true, watch: true, run: p => engine.rebroadcastTx(p) },
  dusk_cancelSend: { local: true, run: p => engine.cancelSend(p) },
  dusk_handedOverTx: { local: true, run: p => engine.handedOverTx(p) },
  dusk_forgetHandedOver: { local: true, run: p => engine.forgetHandedOver(p) },
  dusk_sendUnderWay: { local: true, run: p => engine.sendUnderWay(p) },
  dusk_lastOwnNonce: { local: true, run: p => engine.lastOwnNonce(p) },
  dusk_signMessage: { connect: true, run: p => engine.signMessage(p) },
  dusk_signAuth: { connect: true, run: p => engine.signAuth(p) },
  dusk_signTypedData: { connect: true, run: p => engine.signTypedData(p) },
};

export async function callEngine(host, method, params, watch) {
  const entry = typeof method === "string" && Object.hasOwn(methods, method) && methods[method];
  if (!entry || !(host === "extension" || (host === "local" && entry.local) || (host === "connect" && entry.connect))) {
    throw rpcError(ERROR_CODES.METHOD_NOT_FOUND, `Unknown engine method: ${method}`);
  }
  let args = params ?? {};
  if (entry.watch) {
    const { txEpoch, ...tx } = args;
    args = tx;
  }
  const result = await entry.run(args);
  if (entry.watch && watch) watch(result.hash, Number.isInteger(params?.txEpoch) ? params.txEpoch : undefined);
  return entry.wire && host !== "local" ? entry.wire(result) : result;
}
