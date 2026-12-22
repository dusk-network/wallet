import { networks } from "@dusk-network/networks";
import { identifierKind } from "@dusk-network/primitives";
import { sha256Hex } from "../../shared/bytes.js";
import { utf8ToBytes } from "../../shared/crypto.js";
import { keyedStore } from "../../shared/keyedStore.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { readJson } from "./state.js";

const DB = "@dusk-network/kept-sends";
const KEY = "web-wallet-unsent-sends";

// No version argument, no upgrade, no writes. Abort even after databases()
// said it existed: it could have disappeared between listing and opening.
export async function readKeptSends(names, id) {
  if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === DB)) return [];
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB);
    let absent = false;
    req.onupgradeneeded = () => {
      absent = true;
      req.transaction.abort();
    };
    req.onerror = () => absent ? resolve([]) : reject(req.error);
    req.onblocked = () => reject(new Error("Previous payment storage is busy."));
    req.onsuccess = () => {
      const db = req.result;
      try {
        if (!db.objectStoreNames.contains("sends")) return resolve([]);
        const tx = db.transaction("sends", "readonly");
        const rows = [];
        tx.oncomplete = () => resolve(rows);
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore("sends");
        if (id !== undefined) {
          const get = store.get(id);
          get.onsuccess = () => { if (get.result) rows.push(get.result); };
          return;
        }
        const cursor = store.openCursor();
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
async function classify(send, profile, busy) {
  const { id, walletId, accounts } = profile;
  const { account, at, handedOver, lux, memo, network, to } = send;
  if (typeof send.id !== "string" || !send.id || typeof to !== "string" ||
      typeof lux !== "string" || !/^\d+$/.test(lux) || typeof memo !== "string") return null;
  const phraseLike = value => typeof value === "string" && /^(?:[a-z]+\s+){11,}[a-z]+$/i.test(value.trim());
  if (phraseLike(to)) return null;
  const redact = phraseLike(memo) || phraseLike(send.typed?.memo);
  const net = Object.values(networks).find(n => n.name === network);
  const nodeUrl = net?.urls.node;
  const profileIndex = accounts.indexOf(account);
  const type = to.length <= 140 && identifierKind(to);
  const privacy = type === "account" ? "public" : type === "address" ? "shielded" : null;
  const hash = typeof handedOver?.hash === "string" && /^[a-f0-9]{64}$/i.test(handedOver.hash) ? handedOver.hash.toLowerCase() : "";
  const sendId = "legacy-" + (await sha256Hex(utf8ToBytes(id + "\n" + send.id))).slice(0, 32);
  const uncertain = handedOver !== undefined &&
    (!hash || privacy !== "public" || handedOver.dismissed || typeof handedOver.nonce !== "string" || !/^\d+$/.test(handedOver.nonce));
  if (redact || uncertain || busy || send.sentElsewhere || !privacy || !nodeUrl || profileIndex < 0 || !Number.isFinite(at)) {
    return { summary: { id, walletId, sendId, hash, lux, to, nodeUrl, memo: "" } };
  }
  return { record: {
    sendId, walletId, nodeUrl, account, profileIndex, privacy, to, lux, feeLux: "0", memo, at,
    ...(hash ? { stopped: "closed", hash, nonce: handedOver.nonce } : { ended: "closed" }),
  } };
}

export async function importSends(profiles, guard = () => {}) {
  const names = new Set(profiles.map(p => KEY + p.suffix));
  const rows = await readKeptSends(names);
  const legacyPendingSends = [], legacyLandedSends = [], records = [];
  for (const profile of profiles) {
    const { id, walletId, suffix, sourceId = id } = profile;
    const name = KEY + suffix;
    const old = () => {
      const value = readJson(name);
      return Array.isArray(value) ? value : [];
    };
    const belongs = row => {
      const incarnation = localStorage.getItem("web-wallet-incarnation:" + sourceId);
      return row.wallet === name && (!row.owner || (incarnation && row.owner === sourceId + "\n" + incarnation));
    };
    const landedKey = "web-wallet-sent-after-dont-send" + suffix;
    const nodes = new Map();
    const sends = new Map();
    for (const send of old()) if (send) sends.set(send.id, send);
    for (const row of rows) {
      if (row.wallet !== name) continue;
      if (belongs(row)) sends.set(row.id, row);
      else sends.delete(row.id);
    }
    for (const [key, candidate] of sends) {
      if (typeof key !== "string" || !key) continue;
      const inspect = async lock => {
        let send = candidate;
        if (lock) {
          // A legacy tab may have handed it over or removed it since the scan.
          const [row] = await readKeptSends(names, key);
          const local = old().find(s => s?.id === key);
          if (row && !belongs(row)) return;
          send = row ?? (candidate.wallet === name ? null : local);
          if (!send) return;
        }
        const result = await classify(send, profile, !lock);
        const item = result?.summary ?? result?.record;
        if (item?.hash) {
          nodes.set(item.hash, item.nodeUrl);
          if (Number.isFinite(readJson(landedKey)?.[item.hash])) return;
        }
        if (result?.summary) legacyPendingSends.push(result.summary);
        if (result?.record) records.push(result.record);
      };
      if (globalThis.navigator?.locks?.request) {
        await navigator.locks.request("web-wallet-sending:" + key, { ifAvailable: true }, inspect);
      } else await inspect(null);
    }
    // A landed payment normally no longer has a row in IndexedDB.
    for (const [hash, landedAt] of Object.entries(readJson(landedKey) ?? {})) {
      if (/^[0-9a-f]{64}$/.test(hash) && Number.isFinite(landedAt)) {
        legacyLandedSends.push({ id, walletId, hash, landedAt, nodeUrl: nodes.get(hash) ?? null });
      }
    }
  }
  // Persistent history only. Never enter the engine's live retry queue.
  if (records.length) {
    guard();
    await keyedStore(K.WAITING_SENDS).edit((all, save) => {
      guard();
      for (const record of records) all[record.sendId] ??= record;
      return save(all);
    });
  }
  guard();
  return { legacyPendingSends, legacyLandedSends };
}
