import { base64ToBytes, decryptMnemonicWithKey, deserializeEncryptInfo, utf8ToBytes } from "../../shared/crypto.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { addVaultWallet, initializeVault, samePhrase, unlockVault, v1WalletId } from "../../shared/vault.js";
import { nextWalletNumber } from "../../shared/wallets.js";
import { finishImport, mergeProfiles, verifiedProfiles } from "./dataImport.js";
import { hasNativeVault, inspectLegacyWalletState, legacyRecords, LOGIN, LOGIN_V2, readJson } from "./state.js";

// These weaker keys are decrypt-only. Never pass a legacy work factor to the
// native vault, even to move an already encrypted phrase.
async function openLegacy(password, remaining) {
  const { wallets, v1, invalidCount } = legacyRecords();
  const material = await crypto.subtle.importKey("raw", utf8ToBytes(password), "PBKDF2", false, ["deriveKey"]);
  const keys = new Map();
  const opened = [];
  if (v1) {
    const id = await v1WalletId(v1);
    const copy = readJson(LOGIN_V2)?.wallets;
    const n = Array.isArray(copy) && copy.find(w => w?.id === id)?.n;
    wallets.push({ ...v1, id, n: Number.isSafeInteger(n) && n > 0 ? n : nextWalletNumber(wallets) });
  }
  const present = new Set(wallets.map(w => w.id));
  const unopened = new Set((remaining ?? [...present]).filter(id => present.has(id)));
  for (const entry of wallets) {
    const { id, n, salt, version } = entry;
    if (remaining && !remaining.includes(id)) continue;
    const iterations = version === undefined ? 10_000 : version === 1 ? 600_000 : 0;
    if (!iterations) continue;
    const tag = iterations + ":" + salt;
    if (!keys.has(tag)) keys.set(tag, await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: base64ToBytes(salt), iterations },
      material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]
    ));
    const mnemonic = await decryptMnemonicWithKey(deserializeEncryptInfo(entry), keys.get(tag)).catch(() => null);
    if (mnemonic === null) continue;
    unopened.delete(id);
    if (opened.some(w => samePhrase(w.mnemonic, mnemonic))) continue;
    if (opened.some(w => w.id === id)) throw new Error("Duplicate wallet ID. Restore from your recovery phrase.");
    opened.push({ id, n, mnemonic });
  }
  return { opened: opened.sort((a, b) => a.n - b.n), unopenedIds: [...unopened], invalidCount };
}

const source = () => [LOGIN, LOGIN_V2, "web-wallet-wallets", "web-wallet-preferences"].map(k => localStorage.getItem(k));

function checkSource(before) {
  if (source().some((raw, i) => raw !== before[i])) throw new Error("Your wallet changed. Refresh and try again.");
}

// Called by the web unlock command INSIDE WALLET_LIFECYCLE_LOCK. Web Locks
// aren't re-entrant. A second tab takes the ordinary unlock path here.
export async function importLegacyVault(password) {
  if (hasNativeVault()) {
    const result = await unlockVault(password);
    await finishImport(result.wallets);
    return result;
  }
  if (!inspectLegacyWalletState().hasLegacyVault) throw new Error("Restore your wallet with its recovery phrase.");
  const before = source();
  let profiles, result, recovery, journal;
  try {
    result = await initializeVault(password, async () => {
      const { opened, unopenedIds, invalidCount } = await openLegacy(password);
      const verified = await verifiedProfiles(opened);
      profiles = verified.profiles;
      recovery = { unopenedIds, invalidCount, mismatchedIds: verified.mismatchedIds };
      return opened.filter(w => !verified.mismatchedIds.includes(w.id));
    }, wallets => {
      checkSource(before);
      if (!inspectLegacyWalletState().hasLegacyVault) {
        throw new Error("Your wallet changed. Refresh and try again.");
      }
      // Write ahead: a crash with a vault but no journal must be impossible.
      // Without a native vault the marker alone grants nothing and is retried.
      journal = JSON.stringify({ version: 1, stage: "vault_migrated", ...recovery, migratedIds: wallets.map(w => w.id), at: Date.now() });
      localStorage.setItem(K.WEB_LEGACY_MIGRATION, journal);
      if (localStorage.getItem(K.WEB_LEGACY_MIGRATION) !== journal) throw new Error("Could not save the wallet upgrade.");
    });
  } catch (error) {
    if (journal && !hasNativeVault() && localStorage.getItem(K.WEB_LEGACY_MIGRATION) === journal) {
      localStorage.removeItem(K.WEB_LEGACY_MIGRATION);
    }
    throw error;
  }
  await finishImport(result.wallets, profiles);
  return result;
}

// The owner holds the lifecycle lock. Leave the old IDs pending until the
// native wallets AND their directory are durable. A retry after a partial
// write finds the already sealed phrases and finishes their data import.
export async function importRemaining({ password, previousPassword }, { held, mutate, assertOwner, add }) {
  const journal = readJson(K.WEB_LEGACY_MIGRATION);
  if (journal?.stage !== "complete" || !journal.unopenedIds?.length) throw new Error("No wallets left to import.");
  if (!password || !previousPassword) throw new Error("Enter both passwords.");
  const before = source();
  let legacy;
  const { wallets } = await unlockVault(password, {
    held,
    async verify() {
      legacy = await openLegacy(previousPassword, journal.unopenedIds);
      return legacy.opened.length > 0;
    },
  });
  const { profiles, mismatchedIds } = await verifiedProfiles(legacy.opened, journal);
  const added = [];
  for (const profile of profiles) {
    const { mnemonic } = legacy.opened.find(w => w.id === profile.id);
    assertOwner();
    checkSource(before);
    let native = wallets.find(w => samePhrase(w.mnemonic, mnemonic));
    if (native && journal.migratedIds.includes(native.id)) continue;
    native ??= await mutate(hooks => addVaultWallet(mnemonic, password, {
      held, ...hooks, beforeCommit() {
        checkSource(before);
        hooks.beforeCommit?.();
      },
    }));
    assertOwner();
    if (!held.includes(native.id)) await add({ walletKey: native.id, n: native.n, mnemonic });
    added.push({ ...profile, sourceId: profile.id, id: native.id });
  }
  assertOwner();
  checkSource(before);
  await mergeProfiles({
    ...journal, unopenedIds: legacy.unopenedIds,
    mismatchedIds: [...(journal.mismatchedIds ?? []), ...mismatchedIds],
  }, added, () => {
    assertOwner();
    checkSource(before);
  });
}
