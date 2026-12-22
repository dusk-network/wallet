import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryStorage } from "../../shared/fixtures/memoryStorage.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { followHandedOver, waitingSendsOf } from "../../shared/waitingSends.js";
import { beginReset, finishReset } from "../../shared/walletReset.js";
import { readJson } from "./state.js";
import { importSends, readKeptSends } from "./sends.js";

const dbName = "@dusk-network/kept-sends";
const wallet = "web-wallet-unsent-sends:b";
const account = "sender";
const to = "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";
const profile = { id: "b", walletId: account, accounts: [account], suffix: ":b" };
const send = { id: "one", account, at: 1, label: "Alice", to, lux: "42", network: "mainnet", memo: "test", typed: {} };
const hash = "a".repeat(64);
const handedOver = { hash, nonce: "1", tx: "abcd" };

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("doesn't create a phantom database (listing available: %s)", async listing => {
  const list = indexedDB.databases.bind(indexedDB);
  if (!listing) indexedDB.databases = undefined;
  const open = vi.spyOn(indexedDB, "open");
  expect(await importSends([profile])).toEqual([]);
  expect(open).toHaveBeenCalledTimes(listing ? 0 : 1);
  expect(await list()).toEqual([]);
});

it("imports only inactive sends, checks public handovers, and never alters legacy storage even on reset", async () => {
  const source = {
    [wallet]: JSON.stringify([send, { ...send, id: "two" }, { ...send, id: "unknown", account: "other" }]),
    "web-wallet-sent-after-dont-send:b": JSON.stringify({ ["b".repeat(64)]: 3 }),
    "web-wallet-incarnation:b": "here",
    "dusk-evm:last-withdrawal-tx-hash:b": "0x" + hash,
    "web-wallet-login": "original",
  };
  for (const [k, v] of Object.entries(source)) localStorage.setItem(k, v);
  const rows = [
    { id: "two", handedOver },
    { id: "dismissed", handedOver: { ...handedOver, dismissed: true } },
    { id: "shielded", handedOver: { hash, nonce: "" } },
    { id: "landed", handedOver: { hash: "b".repeat(64), nonce: "9" } },
    { id: "memo", memo: "abandon ".repeat(11) + "about" },
    { id: "stale", owner: "b\nold" },
    { id: "unrelated", wallet: "web-wallet-unsent-sends" },
  ].map(row => ({ ...send, wallet, owner: "b\nhere", ...row }));
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 10);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore("sends", { keyPath: "id" });
      store.createIndex("wallet", "wallet");
      for (const row of rows) store.add(row);
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  const readAll = () => readKeptSends(new Set([wallet, "web-wallet-unsent-sends"]));
  const before = await readAll();
  const summaries = await importSends([profile]);
  expect(summaries.map(s => s.sendId).sort()).toEqual(["legacy:b:dismissed", "legacy:b:shielded", "legacy:b:unknown"]);
  expect(JSON.stringify(summaries)).not.toContain("abcd");
  await importSends([profile]);
  expect(Object.keys(readJson(K.WAITING_SENDS))).toHaveLength(2);
  const place = { walletId: account, nodeUrl: "https://nodes.dusk.network" };
  expect(await waitingSendsOf(place)).toMatchObject([
    { waiting: false, ended: "closed" },
    { waiting: true, stopped: "closed", hash, nonce: "1", checks: true },
  ]);
  const check = vi.fn(async () => ({ state: "absent" }));
  const follow = vi.fn();
  await followHandedOver({ check, follow, tell: vi.fn() });
  expect(check).toHaveBeenCalledOnce();
  expect(follow).not.toHaveBeenCalled();
  expect((await waitingSendsOf(place)).map(s => s.ended)).toEqual(["closed", "closed"]);
  localStorage.setItem(K.WEB_LEGACY_MIGRATION, JSON.stringify({ legacyPendingSends: summaries }));
  await beginReset();
  await finishReset();
  expect(readJson(K.WEB_LEGACY_MIGRATION)).toBeNull();
  expect(readJson(K.WAITING_SENDS)).toBeNull();
  for (const [k, v] of Object.entries(source)) expect(localStorage.getItem(k)).toBe(v);
  expect(await readAll()).toEqual(before);
});
