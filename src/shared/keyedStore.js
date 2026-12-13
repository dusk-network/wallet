import { storage } from "./storage.js";
import { withStorageLock } from "./storageLock.js";

// One storage key is the unit of replacement, even when two edits concern
// different wallets. Keep the write capability inside the locked callback.
export function keyedStore(key) {
  async function read() {
    const value = (await storage.get(key))?.[key];
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }
  const save = next => next === null ? storage.remove(key) : storage.set({ [key]: next });
  const locked = fn => withStorageLock(key, () => fn(save));
  const edit = fn => locked(async save => fn(await read(), save));
  const clear = () => locked(save => save(null));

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

  return { read, locked, edit, clear, forget, keepOnly };
}
