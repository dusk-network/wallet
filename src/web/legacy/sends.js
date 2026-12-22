import { networks } from "@dusk-network/networks";
import { identifierKind } from "@dusk-network/primitives";
import { keyedStore } from "../../shared/keyedStore.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { readJson } from "./state.js";

const DB = "@dusk-network/kept-sends";
const KEY = "web-wallet-unsent-sends";

// No version argument, no upgrade, no writes. Abort even after databases()
// said it existed: it could have disappeared between listing and opening.
export async function readKeptSends(names) {
  if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === DB)) return [];
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB);
    let absent = false;
    req.onupgradeneeded = () => {
      absent = true;
      req.transaction.abort();
    };
    req.onerror = () => absent ? resolve([]) : reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction("sends", "readonly");
        const rows = [];
        tx.oncomplete = () => resolve(rows);
        tx.onabort = () => reject(tx.error);
        const cursor = tx.objectStore("sends").openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          if (names.has(row.value?.wallet)) rows.push(row.value);
          row.continue();
        };
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

// Never copy signed bytes, form contents or a memo resembling a recovery
// phrase. A live, dismissed or ambiguous payment cannot be called "not sent".
function classify(send, profile, busy) {
  const { id, walletId, accounts } = profile;
  const { account, at, handedOver, lux, memo, network, to } = send;
  if (typeof send.id !== "string" || !send.id || typeof to !== "string" ||
      typeof lux !== "string" || !/^\d+$/.test(lux) || typeof memo !== "string") return null;
  const phraseLike = value => typeof value === "string" && /^(?:[a-z]+\s+){11,}[a-z]+$/i.test(value.trim());
  if ([memo, send.typed?.memo, to].some(phraseLike)) return null;
  const net = Object.values(networks).find(n => n.name === network);
  const nodeUrl = net?.urls.node;
  const profileIndex = accounts.indexOf(account);
  const type = to.length <= 140 && identifierKind(to);
  const privacy = type === "account" ? "public" : type === "address" ? "shielded" : null;
  const hash = typeof handedOver?.hash === "string" && /^[a-f0-9]{64}$/i.test(handedOver.hash) ? handedOver.hash.toLowerCase() : "";
  const sendId = "legacy:" + id + ":" + send.id;
  const uncertain = handedOver !== undefined &&
    (!hash || privacy !== "public" || handedOver.dismissed || typeof handedOver.nonce !== "string" || !/^\d+$/.test(handedOver.nonce));
  if (uncertain || busy || send.sentElsewhere || !privacy || !nodeUrl || profileIndex < 0 || !Number.isFinite(at)) {
    return { summary: { id, sendId, hash, lux, to, nodeUrl } };
  }
  return { record: {
    sendId, walletId, nodeUrl, account, profileIndex, privacy, to, lux, feeLux: "0", memo, at,
    ...(hash ? { stopped: "closed", hash, nonce: handedOver.nonce } : { ended: "closed" }),
  } };
}

export async function importSends(profiles) {
  const names = new Set(profiles.map(p => KEY + p.suffix));
  const live = await globalThis.navigator?.locks?.query?.();
  const busy = new Set(live?.held?.map(lock => lock.name));
  const rows = await readKeptSends(names);
  const pending = [], records = [];
  for (const profile of profiles) {
    const { id, suffix } = profile;
    const name = KEY + suffix;
    const old = readJson(name);
    const landed = readJson("web-wallet-sent-after-dont-send" + suffix);
    const incarnation = localStorage.getItem("web-wallet-incarnation:" + id);
    const sends = new Map();
    for (const send of Array.isArray(old) ? old : []) if (send) sends.set(send.id, send);
    // IndexedDB is authoritative for a send also found in localStorage.
    for (const row of rows) {
      if (row.wallet !== name) continue;
      if (row.owner && (!incarnation || row.owner !== id + "\n" + incarnation)) continue;
      sends.set(row.id, row);
    }
    for (const send of sends.values()) {
      const result = classify(send, profile, busy.has("web-wallet-sending:" + send.id));
      const hash = result?.summary?.hash || result?.record?.hash;
      if (hash && Number.isFinite(landed?.[hash])) continue;
      if (result?.summary) pending.push(result.summary);
      if (result?.record) records.push(result.record);
    }
  }
  // Persistent history only. Never enter the engine's live retry queue.
  if (records.length) await keyedStore(K.WAITING_SENDS).edit((all, save) => {
    for (const record of records) all[record.sendId] ??= record;
    return save(all);
  });
  return pending;
}
