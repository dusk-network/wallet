import { moveLegacyContacts } from "../shared/contactsStore.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { chainIdForChoice } from "../shared/networkStatus.js";
import { clearAllPermissions } from "../shared/permissions.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../shared/storageLock.js";
import { recheckTx } from "../shared/txReconcile.js";
import { checkResetPassword, loadVault, unlockVault as unlockNativeVault } from "../shared/vault.js";
import { beginReset, finishReset } from "../shared/walletReset.js";
import { getWalletDirectory } from "../shared/wallets.js";
import { walletOverview } from "./overview.js";
import { engineContactsVault, networkChoice, saveNetwork } from "./uiCommands.js";
import { handleWalletCommand, installWallet, keepWalletShown, WALLET_COMMANDS } from "./walletCommands.js";

const directory = { scope: "directory", lock: true, needsUnlocked: true, run: handleWalletCommand };
const lifecycle = { scope: "lifecycle", lock: true };
const commands = new Map([
  ...WALLET_COMMANDS.map(type => [type, directory]),
  ["DUSK_UI_UNLOCK", { ...lifecycle, run: unlock }],
  ["DUSK_UI_LOCK", { ...lifecycle, run: lock, timeout: false }],
  ["DUSK_UI_RESET_WALLET", { ...lifecycle, run: reset }],
  ["DUSK_UI_CREATE_WALLET", { ...lifecycle, run: install }],
  ["DUSK_UI_RESTORE_WALLET", { ...lifecycle, run: install }],
  ["DUSK_UI_SET_NODE_URL", { scope: "network", lock: false, run: setNode }],
  ["DUSK_UI_OVERVIEW", { scope: "read", lock: false, run: overview }],
  ["DUSK_UI_RECHECK_TX", { scope: "read", lock: false, run: recheck }],
]);

export const lifecycleLock = run => withStorageLock(WALLET_LIFECYCLE_LOCK, run);
export const isHostCommand = type => commands.has(type);

export function handleHostCommand(message, host) {
  const command = commands.get(message?.type);
  if (!command) return null;
  const port = host[command.scope];
  const execute = async () => {
    if (command.needsUnlocked) {
      const status = await port.getEngineStatus();
      if (!status?.isUnlocked) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
      return command.run(message, port, status);
    }
    return command.run(message, port);
  };
  return command.lock === false ? execute() : port.lifecycle(execute, { timeout: command.timeout });
}

async function unlock(message, host) {
  const current = await host.getEngineStatusStrict();
  if (current?.isUnlocked) return { ok: true, accounts: await host.alreadyOpen(current) };
  const snapshot = host.beforeUnlock?.();
  const unlockVault = host.unlockVault ?? unlockNativeVault;
  const opened = await unlockVault(message.password);
  const claim = host.verified?.(snapshot, opened);
  await host.ensureEngineConfigured();
  const { active } = await getWalletDirectory().catch(() => ({}));
  const result = await host.unlockEngine(opened.wallets, active, claim);
  await keepWalletShown(result);
  await moveLegacyContacts(engineContactsVault(host.engineCall)).catch(() => {});
  return { ok: true, accounts: await host.opened(result, "unlock") };
}

async function lock(message, host) {
  await host.lockWallet("manual_lock");
  return { ok: true };
}

async function reset(message, host) {
  const vault = await loadVault();
  const snapshot = host.beforeReset?.(vault);
  const check = vault ? await checkResetPassword(message.password) : null;
  const keys = host.authorizeReset?.(vault, snapshot, check);
  await host.lockWallet("reset");
  await beginReset();
  await clearAllPermissions();
  await host.clearVault(keys);
  await finishReset();
  await host.resetNetwork();
  return { ok: true };
}

async function install(message, host) {
  const reason = message.type === "DUSK_UI_RESTORE_WALLET" ? "restore" : "create";
  const result = await installWallet(message, host.install(reason));
  return { ok: true, accounts: await host.opened(result, reason) };
}

async function setNode(message, host) {
  const { nodeUrl, accept, ...endpoints } = networkChoice(message);
  const commit = host.ownerWrite();
  const chainId = await chainIdForChoice(nodeUrl, { accept });
  return commit(async () => {
    const saved = await saveNetwork({ ...endpoints, nodeUrl, chainId });
    await host.changed(saved);
    return saved.response;
  });
}

async function overview(message, host) {
  host.beforeOverview?.();
  const vault = await loadVault();
  const settings = await host.settings();
  const { options, extra, status } = await host.overview(message);
  const result = await walletOverview({ vault, settings, status }, options);
  return { ...result, ...extra(settings) };
}

async function recheck(message, host) {
  const fence = host.fence?.();
  const hash = String(message.hash ?? "").trim();
  if (!hash) throw rpcError(ERROR_CODES.INVALID_PARAMS, "hash is required");
  const { reconciled, event } = await recheckTx(hash, { fence });
  if (!fence || fence()) host.publish(event);
  return { ok: true, result: reconciled };
}
