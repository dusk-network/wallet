// One lazy connection per database. Failed opens never poison future reads.
export function database(name, version, schema) {
  let opening;
  return function open() {
    return opening ??= new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") throw new Error("IndexedDB is not available in this environment");
      const req = indexedDB.open(name, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const [name, [keyPath, indexes]] of Object.entries(schema)) {
          if (db.objectStoreNames.contains(name)) continue;
          const store = db.createObjectStore(name, { keyPath });
          for (const [index, path] of Object.entries(indexes ?? {})) store.createIndex(index, path);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
    }).catch(error => {
      opening = null;
      throw error;
    });
  };
}

export const result = req => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error || new Error("IndexedDB read failed"));
});

export const done = (tx, message = "IndexedDB transaction failed") => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error || new Error(message));
});

// Read all reset counters and issue writes in the same live transaction.
// Never await between the last check and enqueuing the first write.
export async function epochWrite(db, stores, { meta, checks, stale: StaleError, signal, errorMessage }, write) {
  signal?.throwIfAborted();
  const tx = db.transaction([...new Set(checks.length ? [meta, ...stores] : stores)], "readwrite");
  let refused;
  const refuse = error => {
    refused ??= error;
    try { tx.abort(); } catch {}
  };
  const cancel = () => refuse(signal.reason);
  const completed = done(tx, errorMessage);
  signal?.addEventListener("abort", cancel, { once: true });
  const start = () => {
    try { write(tx, refuse); } catch (error) { refuse(error); }
  };
  try {
    let remaining = checks.length;
    if (!remaining) start();
    for (const [key, epoch] of checks) {
      const req = tx.objectStore(meta).get(key);
      req.onsuccess = () => {
        if ((Number(req.result?.epoch) || 0) !== epoch) refuse(new StaleError());
        else if (--remaining === 0) start();
      };
    }
    await completed;
  } catch (error) {
    throw refused ?? error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
