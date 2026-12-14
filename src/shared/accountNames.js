import { keyedStore } from "./keyedStore.js";
import { MAX_ACCOUNT_COUNT } from "./constants.js";
import { STORAGE_KEYS } from "./storage.js";

function normalizeWalletId(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) throw new Error("walletId is required");
  return id;
}

function normalizeProfileIndex(profileIndex) {
  const n = Number(profileIndex);
  if (!Number.isFinite(n) || n < 0) throw new Error("profileIndex must be a non-negative number");
  return Math.floor(n);
}

function normalizeName(name) {
  const s = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!s) return "";
  // Keep names compact and predictable for UI layouts.
  return s.length > 32 ? s.slice(0, 32) : s;
}

const names = keyedStore(STORAGE_KEYS.ACCOUNT_NAMES);

/**
 * Get the stored name mapping for a wallet.
 *
 * @param {string} walletId Typically the first public account (profile 0).
 * @returns {Promise<Record<string, string>>} Map of profileIndex -> name
 */
export async function getAccountNames(walletId) {
  const id = normalizeWalletId(walletId);
  const all = await names.read();
  const m = all?.[id];
  return m && typeof m === "object" ? m : {};
}

/**
 * Set or clear a profile name.
 *
 * - Empty/whitespace name => clears the name for that profile.
 * - Names are truncated to 32 chars.
 *
 * @param {string} walletId
 * @param {number} profileIndex
 * @param {string} name
 * @returns {Promise<Record<string, string>>} Updated map for this walletId.
 */
export async function setAccountName(walletId, profileIndex, name) {
  const id = normalizeWalletId(walletId);
  const idx = normalizeProfileIndex(profileIndex);
  if (idx >= MAX_ACCOUNT_COUNT) throw new Error(`Only ${MAX_ACCOUNT_COUNT} accounts are supported right now`);
  const nextName = normalizeName(name);
  return names.edit(async (all, save) => {
    const prevMap = all?.[id];
    const map = prevMap && typeof prevMap === "object" ? { ...prevMap } : {};

    if (nextName) map[idx] = nextName;
    else delete map[idx];
    if (Object.keys(map).length) await save({ ...all, [id]: map });
    else {
      delete all[id];
      await save(all);
    }
    return map;
  });
}

export const forgetAccountNames = names.forget;
export const keepOnlyAccountNamesOf = names.keepOnly;
