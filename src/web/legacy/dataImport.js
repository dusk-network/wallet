import { MAX_ACCOUNT_COUNT } from "../../shared/constants.js";
import { isObject, keyedStore } from "../../shared/keyedStore.js";
import { isRequest, MAX_REQUESTS, sameRequest, trimmed } from "../../shared/paymentRequests.js";
import { setSettings } from "../../shared/settings.js";
import { STORAGE_KEYS as K, storage } from "../../shared/storage.js";
import { accountsOfMnemonic } from "../../shared/walletEngine.js";
import { normalizeWalletName } from "../../shared/wallets.js";
import { importSends } from "./sends.js";
import { readJson } from "./state.js";

// A v1-only wallet predates the directory and always used unsuffixed keys.
export const suffixOf = (id, legacy) => !id || id === legacy ? "" : ":" + id;

export async function verifiedProfiles(wallets) {
  const dir = readJson("web-wallet-wallets");
  const profiles = [];
  for (const { id, mnemonic } of wallets) {
    const old = dir?.wallets?.[id];
    const count = Array.isArray(old?.accounts) ? old.accounts.length : 0;
    const accounts = await accountsOfMnemonic(mnemonic, Math.min(MAX_ACCOUNT_COUNT, Math.max(2, count)));
    const walletId = accounts[0];
    if (old?.walletId && old.walletId !== walletId) {
      throw new Error("Wallet account mismatch. Check your recovery phrase before restoring.");
    }
    const name = typeof old?.name === "string" ? normalizeWalletName(old.name) : "";
    const names = {};
    if (Array.isArray(old?.profileNames)) {
      old.profileNames.slice(0, MAX_ACCOUNT_COUNT).forEach((value, i) => {
        const label = typeof value === "string" && normalizeWalletName(value);
        if (label) names[i] = label;
      });
    }
    profiles.push({
      id, walletId, accounts, count, names, name, active: dir?.active === id,
      suffix: suffixOf(id, dir?.legacy ?? (id.startsWith("v1-") ? id : "")),
    });
  }
  return profiles;
}

async function directory(profiles) {
  const active = profiles.find(p => p.active) ?? profiles[0];
  await keyedStore(K.WALLETS).edit((current, save) => {
    const wallets = { ...current.wallets };
    for (const { id, walletId, accounts, name } of profiles) {
      wallets[id] ??= { walletId, accounts, ...(name && { name }) };
    }
    return save({ active: current.active || active.id, wallets });
  });
  await keyedStore(K.ACCOUNT_NAMES).edit((all, save) => {
    for (const { walletId, names } of profiles) {
      if (Object.keys(names).length) all[walletId] = { ...names, ...all[walletId] };
    }
    if (Object.keys(all).length) return save(all);
  });
  if (active.count > 2) await setSettings({ accountCount: Math.min(active.count, MAX_ACCOUNT_COUNT) });
}

async function contacts() {
  const encrypted = Object.entries(readJson("web-wallet-encrypted-contacts") ?? {}).filter(([key, r]) =>
    /^[0-9a-f]{64}$/.test(key) && r?.v === 1 && typeof r.iv === "string" && typeof r.data === "string");
  if (encrypted.length) {
    await keyedStore(K.CONTACTS).edit((current, save) => save({ ...Object.fromEntries(encrypted), ...current }));
  }
  if (localStorage.getItem(K.ADDRESS_BOOK) !== null) return;
  const plain = Object.entries(readJson("web-wallet-contacts") ?? {}).filter(([, c]) =>
    isObject(c) && ["id", "name", "address"].every(k => typeof c[k] === "string"));
  if (plain.length) await storage.set({ [K.ADDRESS_BOOK]: Object.fromEntries(plain) });
}

async function requests({ walletId, suffix }) {
  const old = readJson("web-wallet-payment-requests" + suffix);
  if (!Array.isArray(old) || !old.length) return;
  await keyedStore(K.PAYMENT_REQUESTS).edit((all, save) => {
    const list = Array.isArray(all[walletId]) ? all[walletId].filter(isRequest) : [];
    for (const item of old.slice(0, MAX_REQUESTS).filter(isRequest)) {
      const match = sameRequest(list, item);
      if (match) match.paid ??= item.paid;
      else if (!list.some(r => r.id === item.id)) list.push(item);
    }
    return save({ ...all, [walletId]: trimmed(list.sort((a, b) => b.at - a.at)) });
  });
}

// Every merge is restartable. Only unlock the matching native vault, and
// leave the journal pending on any error (especially a send-limit write).
export async function finishImport(wallets, profiles) {
  const journal = readJson(K.WEB_LEGACY_MIGRATION);
  if (journal?.version !== 1 || journal.stage !== "vault_migrated") return;
  const ids = journal.migratedIds;
  if (!Array.isArray(ids) || ids.length !== wallets.length || !wallets.every(w => ids.includes(w.id))) {
    throw new Error("Could not verify the wallet upgrade.");
  }
  profiles ??= await verifiedProfiles(wallets);
  const limit = localStorage.getItem("web-wallet-send-password");
  if (limit !== null && localStorage.getItem(K.SEND_PASSWORD) === null) {
    await storage.set({ [K.SEND_PASSWORD]: /^\d+$/.test(limit) ? limit : "0" });
  }
  await directory(profiles);
  await contacts();
  for (const profile of profiles) await requests(profile);
  const legacyPendingSends = await importSends(profiles);
  const suffixes = Object.fromEntries(profiles.map(p => [p.id, p.suffix]));
  await storage.set({ [K.WEB_LEGACY_MIGRATION]: { ...journal, stage: "complete", suffixes, legacyPendingSends } });
}
