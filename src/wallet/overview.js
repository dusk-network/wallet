// Shared by the extension worker and the in-process wallet. The host supplies
// transport, sync scheduling, site visibility and its live ownership check.
import { getAccountNames } from "../shared/accountNames.js";
import { withKeptBalances } from "../shared/keptBalances.js";
import { networkNameFromNodeUrl } from "../shared/network.js";
import { checkAllEndpoints, checkEveryMs, getNetworkStatus, isStatusStale, statusChainRefusal, statusWords } from "../shared/networkStatus.js";
import { getPermissions } from "../shared/permissions.js";
import { sendPasswordLimit } from "../shared/sendPassword.js";
import { getSettings } from "../shared/settings.js";
import { getSiteRecords } from "../shared/siteRecords.js";
import { stakedOf } from "../shared/staked.js";
import { listTxs } from "../shared/txStore.js";
import { countVaultWallets } from "../shared/vault.js";
import { followHandedOver, forgetWent, sendsReadBegins, waitingSendsOf } from "../shared/waitingSends.js";
import { walletsShown } from "./walletCommands.js";

async function connectedSites(walletId, wallets) {
  const owners = wallets.length > 1 ? wallets.map(w => w.walletId).filter(Boolean) : [walletId];
  let permissions = [];
  try {
    for (const owner of owners) {
      const sites = Object.entries((await getPermissions(owner)) ?? {})
        .map(([origin, p]) => ({
          origin, walletId: owner,
          accountIndex: Number(p?.accountIndex) || 0,
          connectedAt: Number(p?.connectedAt) || 0,
          lastsMs: Number(p?.lastsMs) || 0,
          expiresAt: Number(p?.expiresAt) || 0,
        }))
        .sort((a, b) => a.origin.localeCompare(b.origin));
      permissions.push(...sites);
    }
  } catch {
    permissions = null;
  }
  return { permissions, siteRecords: await getSiteRecords(owners.filter(Boolean)).catch(() => ({})) };
}

const emptyBalances = {
  balance: null, balanceError: null, staked: null, shieldedSync: null, shieldedBalance: null, shieldedError: null,
};

async function readBalances({ engineCall, configure, sync, fallbackSync = null }) {
  const data = { ...emptyBalances };
  try {
    await configure?.();
    const [balance, stake, sozu] = await Promise.all([
      engineCall("dusk_getPublicBalance"),
      engineCall("dusk_getStakeInfo").catch(() => undefined),
      engineCall("dusk_getSozuStatus").catch(() => undefined),
    ]);
    data.balance = { nonce: String(balance.nonce), value: String(balance.value) };
    data.staked = stakedOf(stake, sozu);
  } catch (error) {
    data.balanceError = error?.message ?? String(error);
  }
  try {
    await configure?.();
    data.shieldedSync = await engineCall("dusk_getShieldedStatus");
  } catch {
    data.shieldedSync = fallbackSync;
  }
  if (!data.balance) {
    data.shieldedError = data.balanceError;
    return data;
  }
  const synced = (await sync(data.shieldedSync).catch(() => null))?.status;
  // A follow-up scan that only just began doesn't take back what the last one came to: its own end is pushed.
  if (synced && !(synced.state === "syncing" && ["done", "error"].includes(data.shieldedSync?.state))) data.shieldedSync = synced;
  try {
    await configure?.();
    const balance = await engineCall("dusk_getShieldedBalance");
    data.shieldedBalance = { value: String(balance.value), spendable: String(balance.spendable) };
  } catch (error) {
    data.shieldedError = error?.message ?? String(error);
  }
  return data;
}

async function networkInfo({ nodeUrl, proverUrl, archiverUrl, chainId }, data, notify) {
  const networkStatus = await getNetworkStatus();
  const chainRefusal = statusChainRefusal(networkStatus, nodeUrl, chainId);
  const failing = Boolean(data.balanceError || chainRefusal) || networkStatus?.nodeStatus === "offline" || !Number.isInteger(chainId);
  const read = Boolean(data.balance) && !data.balanceError;
  if (isStatusStale(networkStatus, checkEveryMs(networkStatus, { failing, read }))) {
    checkAllEndpoints({ nodeUrl, proverUrl, archiverUrl }).then(async next => {
      const now = await getSettings();
      if (now.nodeUrl === nodeUrl && (now.chainId !== chainId || statusWords(next) !== statusWords(networkStatus))) {
        await notify({ type: "DUSK_UI_NETWORK_CHANGED" });
      }
    }).catch(() => {});
  }
  return { networkStatus, chainRefusal, chainId, networkName: networkNameFromNodeUrl(nodeUrl) };
}

export async function walletOverview({ vault, settings, status }, host) {
  const { nodeUrl, proverUrl, archiverUrl } = settings;
  const walletId = status.isUnlocked ? String(status.accounts?.[0] ?? "") : "";
  const current = () => status.isUnlocked && (!host.current || host.current(walletId));
  const selectedAccountIndex = status.selectedAccountIndex ?? settings.selectedAccountIndex ?? 0;
  const place = { walletId, nodeUrl };
  // Only forget a waiting entry after both the balance and the transaction
  // list have caught up with its promotion. A failed list read is not empty.
  const read = sendsReadBegins();
  const txs = current() ? await listTxs(place).catch(() => null) : [];
  host.recheck?.(txs ?? []).catch(() => {});
  const accountNames = walletId.trim() ? await getAccountNames(walletId.trim()).catch(() => ({})) : {};
  const data = current() ? await readBalances(host) : emptyBalances;
  const network = await networkInfo(settings, data, host.notify);
  if (!host.waitingHost.session || current()) {
    followHandedOver(host.waitingHost, { every: 10_000 }).catch(() => {});
  }
  const kept = current()
    ? await withKeptBalances(
        { nodeUrl, account: String(status.accounts?.[Number(selectedAccountIndex) || 0] ?? "") },
        { balance: data.balance, shieldedBalance: data.shieldedBalance, staked: data.staked },
        { stakeRead: data.staked !== null }
      ).catch(() => ({}))
    : {};
  if (current()) {
    await forgetWent(place, txs, { balanceRead: Boolean(data.balance) && !data.balanceError, read }).catch(() => {});
  }
  const limit = await sendPasswordLimit();
  const waitingSends = current() ? await waitingSendsOf(place).catch(() => []) : [];
  const wallets = current() || host.showLockedWallets ? await walletsShown(status).catch(() => []) : [];
  const walletsHere = await countVaultWallets().catch(() => null);
  const sites = host.siteWalletId
    ? await connectedSites(await host.siteWalletId(), wallets)
    : {};
  // Ownership can change during any read, including the final storage reads.
  const isUnlocked = current();
  return {
    hasVault: Boolean(vault), isUnlocked,
    accounts: isUnlocked ? status.accounts : [],
    addresses: isUnlocked ? status.addresses ?? [] : [],
    selectedAccountIndex: isUnlocked || host.showLockedWallets ? selectedAccountIndex : 0,
    accountCount: settings.accountCount ?? 1,
    ...(isUnlocked ? data : emptyBalances),
    ...(isUnlocked ? kept : {}),
    ...network, nodeUrl, proverUrl, archiverUrl,
    nftMetadataEnabled: settings.nftMetadataEnabled !== false,
    ipfsGateway: settings.ipfsGateway ?? "",
    hideBalances: settings.hideBalances === true,
    theme: settings.theme,
    autoLockTimeoutMinutes: settings.autoLockTimeoutMinutes ?? 15,
    sendPasswordLimit: limit?.toString() ?? null,
    customGas: settings.customGas ?? null,
    activeOrigin: null, activeConnected: null,
    txs: isUnlocked ? txs ?? [] : [],
    accountNames: isUnlocked ? accountNames : {},
    waitingSends: isUnlocked ? waitingSends : [],
    wallets: isUnlocked || host.showLockedWallets ? wallets : [],
    walletKey: isUnlocked ? status.walletKey ?? "" : "",
    walletsHere,
    ...(host.siteWalletId && { newSiteLastsMs: settings.newSiteLastsMs }),
    ...(!status.isUnlocked || isUnlocked ? sites : { permissions: null, siteRecords: {} }),
  };
}
