import { base64ToBytes, decryptMnemonicWithKey, deserializeEncryptInfo, utf8ToBytes } from "../../shared/crypto.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { initializeVault, samePhrase, unlockVault, v1WalletId } from "../../shared/vault.js";
import { walletIdOf } from "../../shared/walletEngine.js";
import { nextWalletNumber } from "../../shared/wallets.js";
import { hasNativeVault, inspectLegacyWalletState, legacyRecords, LOGIN, LOGIN_V2, readJson } from "./state.js";

// These weaker keys are decrypt-only. Never pass a legacy work factor to the
// native vault, even to move an already encrypted phrase.
async function openLegacy(password) {
  const { wallets, v1 } = legacyRecords();
  const material = await crypto.subtle.importKey("raw", utf8ToBytes(password), "PBKDF2", false, ["deriveKey"]);
  const keys = new Map();
  const opened = [];
  if (v1) wallets.push({ ...v1, id: await v1WalletId(v1), n: nextWalletNumber(wallets) });
  for (const entry of wallets) {
    const { id, n, salt, version } = entry;
    const iterations = version === undefined ? 10_000 : version === 1 ? 600_000 : 0;
    if (!iterations) continue;
    const tag = iterations + ":" + salt;
    if (!keys.has(tag)) keys.set(tag, await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: base64ToBytes(salt), iterations },
      material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]
    ));
    const mnemonic = await decryptMnemonicWithKey(deserializeEncryptInfo(entry), keys.get(tag)).catch(() => null);
    if (mnemonic === null || opened.some(w => samePhrase(w.mnemonic, mnemonic))) continue;
    if (opened.some(w => w.id === id)) throw new Error("Duplicate wallet ID. Restore from your recovery phrase.");
    opened.push({ id, n, mnemonic });
  }
  return opened.sort((a, b) => a.n - b.n);
}

// Called by the web unlock command INSIDE WALLET_LIFECYCLE_LOCK. Web Locks
// aren't re-entrant. A second tab takes the ordinary unlock path here.
export async function importLegacyVault(password) {
  if (hasNativeVault()) return unlockVault(password);
  if (!inspectLegacyWalletState().hasLegacyVault) throw new Error("Restore your wallet with its recovery phrase.");
  const source = () => [LOGIN, LOGIN_V2, "web-wallet-wallets"].map(k => localStorage.getItem(k));
  const before = source();
  const directory = readJson("web-wallet-wallets");
  let journal;
  try {
    return await initializeVault(password, async () => {
      const wallets = await openLegacy(password);
      for (const { id, mnemonic } of wallets) {
        const account = await walletIdOf(mnemonic);
        const expected = directory?.wallets?.[id]?.walletId;
        if (expected && expected !== account) throw new Error("Wallet account mismatch. Check your recovery phrase before restoring.");
      }
      return wallets;
    }, wallets => {
      if (hasNativeVault() || source().some((raw, i) => raw !== before[i]) || !inspectLegacyWalletState().hasLegacyVault) {
        throw new Error("Your wallet changed. Refresh and try again.");
      }
      // Write ahead: a crash with a vault but no journal must be impossible.
      // Without a native vault the marker alone grants nothing and is retried.
      journal = JSON.stringify({ version: 1, stage: "vault_migrated", migratedIds: wallets.map(w => w.id), at: Date.now() });
      localStorage.setItem(K.WEB_LEGACY_MIGRATION, journal);
      if (localStorage.getItem(K.WEB_LEGACY_MIGRATION) !== journal) throw new Error("Could not save the wallet upgrade.");
    });
  } catch (error) {
    if (journal && !hasNativeVault() && localStorage.getItem(K.WEB_LEGACY_MIGRATION) === journal) {
      localStorage.removeItem(K.WEB_LEGACY_MIGRATION);
    }
    throw error;
  }
}
