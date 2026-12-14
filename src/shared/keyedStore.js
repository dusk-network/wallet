import { storage } from "./storage.js";
import { withStorageLock } from "./storageLock.js";

export const isObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function normalizeWalletId(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) throw new Error("walletId is required");
  return id;
}

export function normalizeProfileIndex(profileIndex) {
  const index = Number(profileIndex);
  if (!Number.isFinite(index) || index < 0) throw new Error("profileIndex must be a non-negative number");
  return Math.floor(index);
}

// One storage key is the unit of replacement, even when two edits concern
// different wallets. Keep the write capability inside the locked callback.
export function keyedStore(key) {
  async function read() {
    const value = (await storage.get(key))?.[key];
    return isObject(value) ? value : {};
  }
  const save = next => next === null ? storage.remove(key) : storage.set({ [key]: next });
  const locked = fn => withStorageLock(key, () => fn(save));
  const edit = fn => locked(async save => fn(await read(), save));
  const clear = () => locked(save => save(null));

  function forgetWhere(matches) {
    return edit((all, save) => {
      let changed = false;
      for (const place of Object.keys(all)) {
        if (!matches(place)) continue;
        delete all[place];
        changed = true;
      }
      if (changed) return save(all);
    });
  }

  function forget(walletId) {
    const id = String(walletId ?? "").trim();
    return edit((all, save) => {
      if (!id || !Object.hasOwn(all, id)) return;
      delete all[id];
      return save(all);
    });
  }

  function keepOnly(walletId, valid = Boolean) {
    const id = String(walletId ?? "").trim();
    if (!id) return clear();
    return edit((all, save) => save(Object.hasOwn(all, id) && valid(all[id]) ? { [id]: all[id] } : null));
  }

  return { read, locked, edit, clear, forget, forgetWhere, keepOnly };
}
