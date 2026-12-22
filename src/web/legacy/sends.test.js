import { createHash } from "node:crypto";
import { handleSendCommand } from "../../wallet/sendCommands.js";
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
const shielded = "62b5giMnKSpczFSdeLAouS76DZRB6Ny755WTUbJ7sp9dXMJptfe3gknP3XRubWkT1apSZ4YPanSVFjBJBP2SV6wU";
const sendId = key => "legacy-" + createHash("sha256").update("b\n" + key).digest("hex").slice(0, 32);
const profile = { id: "b", walletId: account, accounts: [account], suffix: ":b" };
const send = { id: "one", account, at: 1, label: "Alice", to, lux: "42", network: "mainnet", memo: "test", typed: {} };
const hash = "a".repeat(64);
const handedOver = { hash, nonce: "1", tx: "abcd" };

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", { locks: { request: async (name, ...args) => args.at(-1)({ name }) } });
});
afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("doesn't create a phantom database (listing available: %s)", async listing => {
  const list = indexedDB.databases.bind(indexedDB);
  if (!listing) indexedDB.databases = undefined;
  const open = vi.spyOn(indexedDB, "open");
  expect(await importSends([profile])).toEqual({ legacyPendingSends: [], legacyLandedSends: [] });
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
    { id: "shielded", to: shielded, handedOver },
    { id: "landed", handedOver: { hash: "b".repeat(64), nonce: "9" } },
    { id: "memo", handedOver, memo: "abandon ".repeat(11) + "about" },
    { id: "stale", owner: "b\nold" },
    { id: "unrelated", wallet: "web-wallet-unsent-sends" },
  ].map(row => ({ ...send, wallet, owner: "b\nhere", ...row }));
  await seed(rows);
  const readAll = () => readKeptSends(new Set([wallet, "web-wallet-unsent-sends"]));
  const before = await readAll();
  const { legacyPendingSends: summaries } = await importSends([profile]);
  expect(summaries.map(s => s.sendId).sort()).toEqual(["dismissed", "shielded", "unknown", "memo"].map(sendId).sort());
  expect(summaries.find(s => s.sendId === sendId("memo"))).toMatchObject({ hash, lux: "42", to, memo: "" });
  expect(JSON.stringify(summaries)).not.toContain("abandon");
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

function seed(rows) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 10);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore("sends", { keyPath: "id" });
      store.createIndex("wallet", "wallet");
      for (const row of rows) store.add(row);
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
}

it("replaces a migrated not-sent payment when Send it now submits successfully", async () => {
  localStorage.setItem(wallet, JSON.stringify([send]));
  await importSends([profile]);
  const [record] = Object.values(readJson(K.WAITING_SENDS));
  expect(record.sendId).toBe(sendId("one"));
  const result = await handleSendCommand({
    type: "DUSK_UI_SEND_TX", walletId: account, sendId: "manual-retry", replaces: record.sendId,
    params: { kind: "transfer", privacy: "public", to, amount: send.lux, memo: send.memo, _approvalContext: { account, nodeUrl: record.nodeUrl, profileIndex: 0 } },
  }, {
    assertOwner: vi.fn(), lifecycle: fn => fn(), waitingHost: {}, ensureEngineConfigured: vi.fn(),
    getEngineStatusStrict: async () => ({ accounts: [account], isUnlocked: true }),
    engineCall: async method => method === "dusk_sendTransaction" ? { hash, nonce: "1" } : null,
    submitted: vi.fn(),
  });
  expect(result).toEqual({ ok: true, result: { hash, nonce: "1" } });
  expect(readJson(K.TXS)[hash].status).toBe("submitted");
  expect(readJson(K.WAITING_SENDS) ?? {}).toEqual({});
});

it.each(["held", "unsupported"])("keeps a send read-only with a %s lock", async state => {
  await seed([{ ...send, wallet }]);
  navigator.locks.request = state === "held" ? async (name, opts, fn) => {
    expect(name).toBe("web-wallet-sending:one");
    expect(opts).toEqual({ ifAvailable: true });
    return fn(null);
  } : undefined;
  expect((await importSends([profile])).legacyPendingSends).toMatchObject([{ sendId: sendId("one") }]);
  expect(readJson(K.WAITING_SENDS)).toBeNull();
});

it("reads the handover committed between the scan and lock acquisition", async () => {
  await seed([{ ...send, wallet }]);
  const request = navigator.locks.request;
  navigator.locks.request = async (name, ...args) => {
    if (name === "web-wallet-sending:one") {
      await new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName);
        open.onsuccess = () => {
          const tx = open.result.transaction("sends", "readwrite");
          tx.objectStore("sends").put({ ...send, wallet, handedOver });
          tx.oncomplete = resolve;
          tx.onabort = reject;
          open.result.close();
        };
      });
    }
    return request(name, ...args);
  };
  await importSends([profile]);
  expect(readJson(K.WAITING_SENDS)[sendId("one")]).toMatchObject({ hash, nonce: "1", stopped: "closed" });
  expect(readJson(K.WAITING_SENDS)[sendId("one")].ended).toBeUndefined();
});

it("preserves unread landing marks with no kept rows or even a sends store", async () => {
  await new Promise(resolve => {
    const req = indexedDB.open(dbName);
    req.onsuccess = () => { req.result.close(); resolve(); };
  });
  localStorage.setItem("web-wallet-sent-after-dont-send:b", JSON.stringify({ [hash]: 123, bad: 456 }));
  expect(await importSends([profile])).toEqual({
    legacyPendingSends: [], legacyLandedSends: [{ id: "b", walletId: account, hash, landedAt: 123, nodeUrl: null }],
  });
  expect(readJson(K.WAITING_SENDS)).toBeNull();
});
