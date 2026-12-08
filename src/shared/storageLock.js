const queues = new Map();

export const WALLET_LIFECYCLE_LOCK = "wallet-lifecycle";

/**
 * Execute `fn` under an exclusive storage lock (cross-tab via Web Locks API when available,
 * with per-document fallback otherwise).
 *
 * When `timeoutMs > 0` and Web Locks are supported, aborts waiting for lock acquisition
 * after `timeoutMs` (without stealing the lock or interrupting an already-acquired callback).
 *
 * @template T
 * @param {string} key
 * @param {() => Promise<T> | T} fn
 * @param {{ timeoutMs?: number, timeoutMessage?: string }} [opts]
 * @returns {Promise<T>}
 */
export function withStorageLock(key, fn, { timeoutMs = 0, timeoutMessage = "Another tab is finishing a wallet action. Finish there and try again." } = {}) {
  if (globalThis.navigator?.locks?.request) {
    if (timeoutMs > 0 && typeof AbortController === "function") {
      const controller = new AbortController();
      let acquired = false;
      const timer = setTimeout(() => {
        if (!acquired) controller.abort();
      }, timeoutMs);
      return globalThis.navigator.locks
        .request(`dusk-wallet:${key}`, { signal: controller.signal }, () => {
          acquired = true;
          clearTimeout(timer);
          return fn();
        })
        .catch((err) => {
          clearTimeout(timer);
          if (!acquired && (controller.signal.aborted || err?.name === "AbortError")) {
            throw new Error(timeoutMessage);
          }
          throw err;
        });
    }
    return globalThis.navigator.locks.request(`dusk-wallet:${key}`, () => fn());
  }

  const result = (queues.get(key) ?? Promise.resolve()).then(() => fn(), () => fn());
  const tail = result.catch(() => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}
