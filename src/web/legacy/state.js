import { STORAGE_KEYS as K } from "../../shared/storage.js";

export const LOGIN = "web-wallet-login";
export const LOGIN_V2 = "web-wallet-login-v2";

export function readJson(key) {
  const raw = localStorage.getItem(key);
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Raw presence matters even for invalid JSON or a future format.
export const hasNativeVault = () => localStorage.getItem(K.VAULT) !== null || localStorage.getItem(K.VAULT_V2) !== null;

function sealed(entry) {
  if (entry?.version !== undefined && entry.version !== 1) return false;
  try {
    return typeof entry?.salt === "string" && atob(entry.salt).length === 32 &&
      typeof entry.iv === "string" && atob(entry.iv).length === 12 &&
      typeof entry.data === "string" && atob(entry.data).length > 16;
  } catch {
    return false;
  }
}

export function legacyRecords() {
  const v2 = readJson(LOGIN_V2);
  const v1 = readJson(LOGIN);
  const wallets = v2?.version === 2 && Array.isArray(v2.wallets) ? v2.wallets : [];
  const valid = wallets.filter(w => sealed(w) && typeof w.id === "string" &&
    /^[a-zA-Z0-9_-]+$/.test(w.id) && !(w.id in Object.prototype) && Number.isSafeInteger(w.n) && w.n > 0);
  const single = sealed(v1) ? v1 : null;
  const invalidCount = wallets.length - valid.length +
    Number(!single && localStorage.getItem(LOGIN) !== null) +
    Number(localStorage.getItem(LOGIN_V2) !== null && (v2?.version !== 2 || !Array.isArray(v2.wallets)));
  return { wallets: valid, v1: single, invalidCount };
}

export function inspectLegacyWalletState() {
  // A reset must leave the old site's keys intact without offering them again.
  if (!globalThis.localStorage || hasNativeVault() || localStorage.getItem(K.RESET_PENDING) !== null ||
      readJson(K.WEB_SESSION)?.resetEpoch > 0 || Number(readJson(K.TXS_EPOCH)) > 0) return {};
  const hasPasskey = localStorage.getItem("web-wallet-login-passkey") !== null;
  const { wallets, v1 } = legacyRecords();
  const hasLegacyVault = Boolean(wallets.length || v1);
  const unreadable = !hasLegacyVault && (localStorage.getItem(LOGIN) !== null || localStorage.getItem(LOGIN_V2) !== null);
  let passwordlessDetected = false;
  if (!hasLegacyVault && !unreadable) {
    for (let i = 0; i < localStorage.length; i++) {
      if (/^web-wallet-(wallets|incarnation|encrypted-contacts|contacts|payment-requests|preferences|unsent-sends)(:|$)/.test(localStorage.key(i))) {
        passwordlessDetected = true;
        break;
      }
    }
  }
  return { hasLegacyVault, hasPasskey, passwordlessDetected, unreadable };
}

export function legacyOverview() {
  const state = inspectLegacyWalletState();
  if (state.hasLegacyVault) return {
    hasVault: true,
    upgradeNotice: state.hasPasskey
      ? "Passkey unlock isn’t available yet. Enter your wallet password once to unlock and upgrade this wallet."
      : "Enter your wallet password to unlock and upgrade this wallet. Your previous wallet data will stay on this device.",
  };
  if (state.unreadable) return { restoreNotice: "The previous wallet can’t be read. Import it with your recovery phrase and set a new password." };
  if (state.passwordlessDetected) return { restoreNotice: "To restore your previous passwordless wallet, import your recovery phrase and set a new password." };
  return {};
}

export function previousWalletResetNotice() {
  if (localStorage.getItem(LOGIN) === null && localStorage.getItem(LOGIN_V2) === null) return "";
  const remaining = readJson(K.WEB_LEGACY_MIGRATION)?.unopenedIds?.length;
  return " Data from the previous web wallet stays on this device and won’t reopen automatically after reset." +
    (remaining ? " Wallets you haven’t upgraded won’t be offered again after reset." : "") +
    " To erase the previous data completely, clear this site’s data in your browser.";
}

export function forgetMigration(walletId) {
  const journal = readJson(K.WEB_LEGACY_MIGRATION);
  if (!journal?.walletIds) return;
  const { walletIds, suffixes } = journal;
  for (const [id, account] of Object.entries(walletIds)) {
    if (account !== walletId) continue;
    delete walletIds[id];
    delete suffixes[id];
    journal.migratedIds = journal.migratedIds.filter(key => key !== id);
    const pending = new Set(journal.legacyPendingSends?.filter(s => s.id === id).map(s => s.sendId));
    for (const list of ["legacyPendingSends", "legacyLandedSends"]) {
      if (journal[list]) journal[list] = journal[list].filter(send => send.id !== id);
    }
    journal.dismissed = journal.dismissed?.filter(key => !pending.has(key) && !key.startsWith(id + ":") && !key.startsWith("landed:" + id + ":"));
    localStorage.setItem(K.WEB_LEGACY_MIGRATION, JSON.stringify(journal));
  }
}
