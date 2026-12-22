import { MAX_ACCOUNT_COUNT } from "../../shared/constants.js";
import { isObject, keyedStore } from "../../shared/keyedStore.js";
import { isRequest, MAX_REQUESTS, sameRequest, trimmed } from "../../shared/paymentRequests.js";
import { STORAGE_KEYS as K, storage } from "../../shared/storage.js";
import { v1WalletId } from "../../shared/vault.js";
import { addressesOfMnemonic } from "../../shared/walletEngine.js";
import { normalizeWalletName } from "../../shared/wallets.js";
import { importSends } from "./sends.js";
import { legacyRecords, readJson } from "./state.js";

export const suffixOf = (id, legacy) => !id || id === legacy ? "" : ":" + id;

export async function verifiedProfiles(wallets, journal = {}) {
  const dir = readJson("web-wallet-wallets");
  const userId = readJson("web-wallet-preferences")?.userId;
  const profiles = [], mismatchedIds = [];
  for (const { id, mnemonic } of wallets) {
    const old = dir?.wallets?.[id];
    const { accounts, firstAddress } = await addressesOfMnemonic(mnemonic, MAX_ACCOUNT_COUNT, Boolean(userId));
    const walletId = accounts[0];
    if (old?.walletId && old.walletId !== walletId) {
      mismatchedIds.push(id);
      continue;
    }
    const name = typeof old?.name === "string" ? normalizeWalletName(old.name) : "";
    const names = {};
    if (Array.isArray(old?.profileNames)) {
      old.profileNames.slice(0, MAX_ACCOUNT_COUNT).forEach((value, i) => {
        const label = typeof value === "string" && normalizeWalletName(value);
        if (label) names[i] = label;
      });
    }
    profiles.push({ id, walletId, accounts, firstAddress, names, name, active: dir?.active === id });
  }
  if (!profiles.length && mismatchedIds.length && !journal.migratedIds) {
    throw new Error("Wallet account mismatch. Check your recovery phrase before restoring.");
  }
  // The old directory takes precedence. Reserve its declared owner across
  // multi-password batches so an opened v1 wallet cannot steal an unopened
  // v2 wallet's unsuffixed data. Only fall back to preferences/v1 when the
  // directory has no valid legacy owner.
  const { wallets: allLegacy, v1 } = legacyRecords();
  const validLegacyIds = new Set(allLegacy.map(w => w.id));
  if (v1) validLegacyIds.add(await v1WalletId(v1));
  const declared = typeof dir?.legacy === "string" && dir.legacy && validLegacyIds.has(dir.legacy) ? dir.legacy : null;
  const legacy = Object.values(journal.suffixes ?? {}).includes("") ? null :
    declared ? profiles.find(p => p.id === declared) :
    (profiles.find(p => userId && p.firstAddress === userId) ??
     profiles.find(p => p.id.startsWith("v1-")));
  for (const profile of profiles) profile.suffix = suffixOf(profile.id, legacy?.id);
  return { profiles, mismatchedIds };
}

async function directory(profiles, guard = () => {}) {
  const active = profiles.find(p => p.active) ?? profiles[0];
  await keyedStore(K.WALLETS).edit((current, save) => {
    guard();
    const wallets = { ...current.wallets };
    for (const { id, walletId, accounts, name } of profiles) {
      wallets[id] ??= { walletId, accounts, ...(name && { name }) };
    }
    return save({ active: current.active || active.id, wallets });
  });
  await keyedStore(K.ACCOUNT_NAMES).edit((all, save) => {
    guard();
    for (const { walletId, names } of profiles) {
      if (Object.keys(names).length) all[walletId] = { ...names, ...all[walletId] };
    }
    if (Object.keys(all).length) return save(all);
  });
}

async function contacts(guard = () => {}) {
  const encrypted = Object.entries(readJson("web-wallet-encrypted-contacts") ?? {}).filter(([key, r]) =>
    /^[0-9a-f]{64}$/.test(key) && r?.v === 1 && typeof r.iv === "string" && typeof r.data === "string");
  if (encrypted.length) {
    await keyedStore(K.CONTACTS).edit((current, save) => {
      guard();
      return save({ ...Object.fromEntries(encrypted), ...current });
    });
  }
  if (localStorage.getItem(K.ADDRESS_BOOK) !== null) return;
  const plain = Object.entries(readJson("web-wallet-contacts") ?? {}).filter(([, c]) =>
    isObject(c) && ["id", "name", "address"].every(k => typeof c[k] === "string"));
  if (plain.length) {
    guard();
    await storage.set({ [K.ADDRESS_BOOK]: Object.fromEntries(plain) });
  }
}

async function requests({ walletId, suffix }, guard = () => {}) {
  const old = readJson("web-wallet-payment-requests" + suffix);
  if (!Array.isArray(old) || !old.length) return;
  await keyedStore(K.PAYMENT_REQUESTS).edit((all, save) => {
    guard();
    const list = Array.isArray(all[walletId]) ? all[walletId].filter(isRequest) : [];
    for (const item of old.slice(0, MAX_REQUESTS).filter(isRequest)) {
      const match = sameRequest(list, item);
      if (match) match.paid ??= item.paid;
      else if (!list.some(r => r.id === item.id)) list.push(item);
    }
    return save({ ...all, [walletId]: trimmed(list.sort((a, b) => b.at - a.at)) });
  });
}

// Only the matching native vault can resume a pending policy or directory write.
export async function finishImport(wallets, profiles) {
  const journal = readJson(K.WEB_LEGACY_MIGRATION);
  if (journal?.version !== 1 || journal.stage !== "vault_migrated") return;
  const ids = journal.migratedIds;
  if (!Array.isArray(ids) || ids.length !== wallets.length || !wallets.every(w => ids.includes(w.id))) {
    throw new Error("Could not verify the wallet upgrade.");
  }
  profiles ??= (await verifiedProfiles(wallets)).profiles;
  if (profiles.length !== wallets.length) throw new Error("Could not verify the wallet upgrade.");
  const limit = localStorage.getItem("web-wallet-send-password");
  if (limit !== null && localStorage.getItem(K.SEND_PASSWORD) === null) {
    await storage.set({ [K.SEND_PASSWORD]: /^\d+$/.test(limit) ? limit : "0" });
  }
  await mergeProfiles(journal, profiles);
}

export async function mergeProfiles(journal, profiles, guard = () => {}) {
  const abort = Symbol("abort");
  const fencedGuard = () => {
    try {
      guard();
    } catch (error) {
      if (error && typeof error === "object") error[abort] = true;
      throw error;
    }
  };
  fencedGuard();
  if (profiles.length) await directory(profiles, fencedGuard);
  const skipped = new Set(journal.skippedImports);
  async function optional(name, work) {
    fencedGuard();
    try {
      return await work();
    } catch (error) {
      if (error?.[abort]) throw error;
      fencedGuard();
      skipped.add(name);
    }
  }
  const suffixes = { ...journal.suffixes };
  const walletIds = { ...journal.walletIds };
  const migratedIds = new Set(journal.migratedIds);
  for (const { id, walletId, suffix } of profiles) {
    suffixes[id] = suffix;
    walletIds[id] = walletId;
    migratedIds.add(id);
  }
  const complete = { ...journal, stage: "complete", migratedIds: [...migratedIds], suffixes, walletIds };
  // Reserve the core journal before optional writes can fill the origin's
  // quota. If interrupted here, Home can still explain what may be missing.
  const save = (data, names) => {
    fencedGuard();
    return storage.set({ [K.WEB_LEGACY_MIGRATION]: { ...data, skippedImports: [...names] } });
  };
  if (!profiles.length) return save(complete, skipped);
  const fallback = new Set([...skipped, "contacts", "requests", "sends"]);
  await save(complete, fallback);
  await optional("contacts", () => contacts(fencedGuard));
  for (const profile of profiles) await optional("requests", () => requests(profile, fencedGuard));
  const sends = await optional("sends", () => importSends(profiles, fencedGuard));
  if (sends) {
    const next = { ...complete };
    for (const key of ["legacyPendingSends", "legacyLandedSends"]) {
      next[key] = [...(journal[key] ?? []), ...sends[key]];
    }
    try {
      await save(next, skipped);
      return;
    } catch (error) {
      if (error?.[abort]) throw error;
      skipped.add("sends");
    }
  }
  fencedGuard();
  await save(complete, skipped).catch(() => {}); // The reserved notice still stands.
}
