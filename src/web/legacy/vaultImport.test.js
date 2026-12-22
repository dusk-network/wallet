import "fake-indexeddb/auto";
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPopupDom } from "../../ui/testing/fakeDom.js";
import { memoryStorage } from "../../shared/fixtures/memoryStorage.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../../shared/storageLock.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { inspectLegacyWalletState, legacyOverview, LOGIN, LOGIN_V2, readJson } from "./state.js";

vi.mock("../../shared/walletEngine.js", () => ({
  addressesOfMnemonic: async phrase => ({
    accounts: ["account-" + phrase.trim().split(" ")[0]], firstAddress: "address-" + phrase.trim().split(" ")[0],
  }),
}));

const password = "test password";
const first = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const second = "plastic trap symbol wealth random raven lamp health planet idea lounge direct";
const put = (k, value) => localStorage.setItem(k, JSON.stringify(value));

function seal(phrase, version, pass = password) {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(pass, salt, version ? 600000 : 10000, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(phrase), cipher.final(), cipher.getAuthTag()]);
  return { version, salt: salt.toString("base64"), iv: iv.toString("base64"), data: data.toString("base64") };
}

let migrate;
beforeEach(async () => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("__DUSK_TARGET__", "web");
  const { importLegacyVault } = await import("./vaultImport.js");
  migrate = (pw = password) => withStorageLock(WALLET_LIFECYCLE_LOCK, () => importLegacyVault(pw));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("distinguishes passwordless, unreadable and passkey-enabled wallets", async () => {
  put("web-wallet-incarnation:", "id");
  expect(inspectLegacyWalletState().passwordlessDetected).toBe(true);
  put(LOGIN, { ...seal(first), version: 2 });
  expect(legacyOverview().restoreNotice).toMatch(/can’t be read/);
  await expect(migrate()).rejects.toThrow(/recovery phrase/);
  put(LOGIN, seal(first));
  put("web-wallet-login-passkey", {});
  expect(legacyOverview()).toMatchObject({ hasVault: true, upgradeNotice: expect.stringMatching(/Passkey/) });
  put(K.WEB_SESSION, { v: 1, resetEpoch: 1 });
  expect(legacyOverview()).toEqual({});
});

it("counts a wrong password and writes only the guard", async () => {
  put(LOGIN, seal(first));
  await expect(migrate("wrong")).rejects.toThrow("Incorrect password");
  expect(localStorage.length).toBe(2);
  expect(readJson(K.UNLOCK_GUARD).failures).toBe(1);
  await expect(migrate()).rejects.toThrow(/Too many attempts/);
});

it("matches the v1 salt ID and fences a concurrent second unlock against the exact native revision", async () => {
  const { createWebSessionController } = await import("../session.js");
  const { committedVaultRecord } = await import("../../shared/vault.js");
  const source = seal(first);
  put(LOGIN, source);
  const tab = createWebSessionController();
  const before = tab.snapshotVault();
  const [a, b] = await Promise.all([migrate(), migrate()]);
  const id = "v1-" + createHash("sha256").update(source.salt).digest("hex").slice(0, 32);
  expect(a.wallets).toEqual([{ id, n: 1, mnemonic: first }]);
  expect(b.wallets).toEqual(a.wallets);
  expect(committedVaultRecord(b)).toBeNull();
  const record = committedVaultRecord(a);
  expect(tab.resolveExpectedVaultState(before, record)?.sig).toBe(tab.vaultSignature());
  expect(readJson(K.VAULT_V2)).toEqual(record);
  expect(readJson(LOGIN)).toEqual(JSON.parse(JSON.stringify(source)));
  put(LOGIN, seal(second));
  await migrate();
  expect(readJson(K.VAULT_V2)).toEqual(record);
});

it("opens mixed KDFs, deduplicates normalized v1 and verifies account identity before committing", async () => {
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first, 1), id: "a", n: 2 }, { ...seal(second), id: "b", n: 4 },
  ] });
  put(LOGIN, seal("  " + first));
  put("web-wallet-wallets", { wallets: { a: { walletId: "wrong" }, b: { walletId: "wrong" } } });
  await expect(migrate()).rejects.toThrow(/mismatch/);
  expect(readJson(K.VAULT_V2)).toBeNull();
  put("web-wallet-wallets", { wallets: { b: { walletId: "account-plastic" } } });
  await migrate();
  const { wallets } = readJson(K.VAULT_V2);
  expect(wallets).toMatchObject([{ id: "a", n: 2, iterations: 900000 }, { id: "b", n: 4, iterations: 900000 }]);
  expect(wallets[0].salt).toBe(wallets[1].salt);
  expect(atob(wallets[0].salt)).toHaveLength(32);
  expect(wallets[0].iv).not.toBe(wallets[1].iv);
  expect(atob(wallets[0].iv)).toHaveLength(12);
});

it("rolls back a failed vault read-back and leaves the source available", async () => {
  put(LOGIN, seal(first));
  const read = localStorage.getItem;
  let fail = true;
  vi.spyOn(localStorage, "getItem").mockImplementation(key => {
    if (key === K.VAULT_V2 && fail && read(key)) {
      fail = false;
      return "{}";
    }
    return read(key);
  });
  await expect(migrate()).rejects.toThrow(/couldn't be saved/);
  expect(localStorage.length).toBe(1);
  expect(inspectLegacyWalletState().hasLegacyVault).toBe(true);
});

it("resumes a failed data write on next native unlock and merges only once", async () => {
  const { getSettings } = await import("../../shared/settings.js");
  const { contactsStore } = await import("../../shared/contactsStore.js");
  const { contactsNamespace, deriveContactsKey, openContacts, sealContacts } = await import("../../shared/contactsCrypto.js");
  const { mnemonicToSeedSync } = await import("@scure/bip39");
  const a = "account-abandon", b = "account-plastic";
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first, 1), id: "a", n: 1 }, { ...seal(second, 1), id: "b", n: 2 },
  ] });
  put("web-wallet-wallets", { active: "b", legacy: "a", wallets: {
    a: { walletId: a, name: "Old" },
    b: { accounts: [b, "p1", "p2"], name: "Reserve", profileNames: ["Main", "b".repeat(40), "Extra"] },
  } });
  put(K.WALLETS, { wallets: { a: { name: "Kept" } } });
  const request = { lux: "1", network: "mainnet", id: "req", to: a, memo: "", at: 1 };
  const paid = { hash: "a".repeat(64), at: 2 };
  put(K.PAYMENT_REQUESTS, { [a]: [request] });
  put("web-wallet-payment-requests", [{ ...request, id: "duplicate", paid }]);
  put("web-wallet-payment-requests:b", [{ ...request, to: b }]);
  localStorage.setItem("web-wallet-send-password", "broken");
  const key = await deriveContactsKey(mnemonicToSeedSync(second));
  const namespace = await contactsNamespace(b);
  const c = { id: "c", name: "C", address: a };
  const d = { id: "d", name: "D", address: b };
  const record = await sealContacts(key, namespace, JSON.stringify({ c }));
  put("web-wallet-encrypted-contacts", { [namespace]: record, ["a".repeat(64)]: record });
  put(K.CONTACTS, { ["a".repeat(64)]: { v: 1, data: "keep" } });
  put("web-wallet-contacts", { d, invalid: {} });

  const set = localStorage.setItem;
  const fail = vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => {
    if (k === K.WALLETS) throw new Error("quota");
    set(k, v);
  });
  await expect(migrate()).rejects.toThrow("quota");
  fail.mockRestore();
  const native = localStorage.getItem(K.VAULT_V2);
  expect(readJson(K.WEB_LEGACY_MIGRATION).stage).toBe("vault_migrated");
  await migrate();
  expect(localStorage.getItem(K.VAULT_V2)).toBe(native);
  expect(readJson(K.WEB_LEGACY_MIGRATION).stage).toBe("complete");
  expect(readJson(K.SEND_PASSWORD)).toBe("0");
  expect(readJson(K.WALLETS)).toMatchObject({ active: "b", wallets: {
    a: { name: "Kept" }, b: { walletId: b, name: "Reserve" },
  } });
  expect(readJson(K.ACCOUNT_NAMES)[b]).toEqual({ 0: "Main", 1: "b".repeat(32) });
  expect((await getSettings()).accountCount).toBe(2);
  expect(readJson(K.PAYMENT_REQUESTS)).toEqual({ [a]: [{ ...request, paid }], [b]: [{ ...request, to: b }] });
  expect(readJson(K.CONTACTS)["a".repeat(64)].data).toBe("keep");
  expect(readJson(K.ADDRESS_BOOK)).toEqual({ d });
  const book = contactsStore({
    open: async records => ({ namespace, text: await openContacts(key, namespace, records[namespace]) }),
    seal: async text => ({ namespace, record: await sealContacts(key, namespace, text) }),
  });
  expect(await book.list()).toEqual([c, d]);
  expect(localStorage.getItem(K.ADDRESS_BOOK)).toBeNull();
  expect(readJson("web-wallet-contacts")).toEqual({ d, invalid: {} });
}, 15000);

const previous = "previous password";
const journal = () => readJson(K.WEB_LEGACY_MIGRATION);

async function remaining(previousPassword = previous, current = password) {
  const { importRemaining } = await import("./vaultImport.js");
  return withStorageLock(WALLET_LIFECYCLE_LOCK, () => importRemaining({ password: current, previousPassword }, {
    held: readJson(K.VAULT_V2).wallets.map(w => w.id), mutate: fn => fn({}), assertOwner: vi.fn(), add: vi.fn(),
  }));
}

it.each(["v1", "v2"])("imports a differently sealed %s wallet with its original storage suffix", async version => {
  const wallets = [{ ...seal(first), id: "a", n: 1 }];
  const other = seal(second, 1, previous);
  if (version === "v1") put(LOGIN, other);
  else wallets.push({ ...other, id: "b", n: 2 });
  put(LOGIN_V2, { version: 2, wallets });
  const sourceId = version === "v1" ? "v1-" + createHash("sha256").update(other.salt).digest("hex").slice(0, 32) : "b";
  const suffix = version === "v1" ? "" : ":b";
  put("web-wallet-wallets", { wallets: { [sourceId]: { name: "Savings" } } });
  const request = { lux: "1", network: "mainnet", id: "req", to: "account-plastic", memo: "", at: 1 };
  put("web-wallet-payment-requests" + suffix, [request]);
  await migrate();
  expect(journal()).toMatchObject({ stage: "complete", unopenedIds: [sourceId], migratedIds: ["a"] });
  expect(readJson(K.PAYMENT_REQUESTS)).toBeNull();
  await remaining();
  const native = readJson(K.VAULT_V2).wallets;
  expect(native).toHaveLength(2);
  expect(native[1].iterations).toBe(900000);
  const id = native[1].id;
  expect(journal()).toMatchObject({
    unopenedIds: [], migratedIds: ["a", id], suffixes: { a: ":a", [id]: suffix }, walletIds: { [id]: request.to },
  });
  expect(readJson(K.WALLETS).wallets[id].name).toBe("Savings");
  expect(readJson(K.PAYMENT_REQUESTS)[request.to]).toEqual([request]);
  expect((await migrate()).wallets.map(w => w.mnemonic)).toEqual([first, second]);
}, 15000);

it("checks both credentials against the same backoff and deduplicates phrases across passwords", async () => {
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first), id: "a", n: 1 }, { ...seal("  " + first, undefined, previous), id: "b", n: 2 },
  ] });
  await migrate();
  const now = vi.spyOn(Date, "now").mockReturnValue(10000);
  await expect(remaining("wrong")).rejects.toThrow("Incorrect password");
  await expect(remaining()).rejects.toThrow("Too many attempts");
  now.mockReturnValue(12000);
  await expect(remaining(previous, "wrong")).rejects.toThrow("Incorrect password");
  expect(readJson(K.UNLOCK_GUARD).failures).toBe(2);
  expect(journal().unopenedIds).toEqual(["b"]);
  now.mockReturnValue(15000);
  await remaining();
  expect(readJson(K.UNLOCK_GUARD)).toBeNull();
  expect(journal().unopenedIds).toEqual([]);
  expect(readJson(K.VAULT_V2).wallets).toHaveLength(1);
}, 15000);

it("keeps a partial addition retryable after a failed directory write", async () => {
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first), id: "a", n: 1 }, { ...seal(second, undefined, previous), id: "b", n: 2 },
  ] });
  await migrate();
  const set = localStorage.setItem;
  const fail = vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => {
    if (k === K.WALLETS) throw new Error("quota");
    set(k, v);
  });
  await expect(remaining()).rejects.toThrow("quota");
  fail.mockRestore();
  expect(journal().unopenedIds).toEqual(["b"]);
  const vault = readJson(K.VAULT_V2);
  expect(vault.wallets).toHaveLength(2);
  await remaining();
  expect(readJson(K.VAULT_V2)).toEqual(vault);
  expect(journal().unopenedIds).toEqual([]);
  expect(journal().suffixes[vault.wallets[1].id]).toBe(":b");
}, 15000);

it("separates invalid and mismatched entries and upgrades only verified wallets", async () => {
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first), id: "a", n: 1 }, { ...seal(second), id: "b", n: 2 }, { id: "broken", n: 3 },
  ] });
  put("web-wallet-wallets", { active: "b", wallets: { b: { walletId: "wrong" } } });
  await migrate();
  expect(journal()).toMatchObject({ invalidCount: 1, unopenedIds: [], mismatchedIds: ["b"], migratedIds: ["a"] });
  expect(readJson(K.VAULT_V2).wallets.map(w => w.id)).toEqual(["a"]);
  expect(readJson(K.WALLETS).active).toBe("a");
});

it("reuses the wallet number of a broken v2 copy of v1", async () => {
  const v1 = seal(first);
  const id = "v1-" + createHash("sha256").update(v1.salt).digest("hex").slice(0, 32);
  put(LOGIN, v1);
  put(LOGIN_V2, { version: 2, wallets: [{ ...seal(first, undefined, previous), id, n: 7 }] });
  expect((await migrate()).wallets).toEqual([{ id, n: 7, mnemonic: first }]);
  expect(journal().unopenedIds).toEqual([]);
});

it("finishes and unlocks when IndexedDB fails, recording the skipped import", async () => {
  put(LOGIN, seal(first));
  vi.spyOn(indexedDB, "databases").mockRejectedValue(new DOMException("store missing", "NotFoundError"));
  const opened = await migrate();
  expect(opened.wallets[0].mnemonic).toBe(first);
  expect(journal()).toMatchObject({ stage: "complete", skippedImports: ["sends"] });
  expect((await migrate()).wallets).toEqual(opened.wallets);
});

it("gates on the send policy and isolates contacts and request quota errors", async () => {
  put(LOGIN_V2, { version: 2, wallets: [{ ...seal(first), id: "a", n: 1 }] });
  put("web-wallet-payment-requests:a", [{ lux: "1", network: "mainnet", id: "r", to: "account-abandon", memo: "", at: 1 }]);
  put("web-wallet-contacts", { c: { id: "c", name: "C", address: "address" } });
  localStorage.setItem("web-wallet-send-password", "5");
  const blocked = new Set([K.ADDRESS_BOOK, K.PAYMENT_REQUESTS, K.SEND_PASSWORD]);
  const set = localStorage.setItem;
  vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => {
    if (blocked.has(k)) throw new Error("quota");
    set(k, v);
  });
  await expect(migrate()).rejects.toThrow("quota");
  expect(journal().stage).toBe("vault_migrated");
  blocked.delete(K.SEND_PASSWORD);
  await migrate();
  expect(readJson(K.SEND_PASSWORD)).toBe("5");
  expect(journal()).toMatchObject({ stage: "complete", skippedImports: ["contacts", "requests"] });
});

it("uses the first shielded address to recover unsuffixed v2 data without a directory", async () => {
  const { recoveryLinks } = await import("./recovery.js");
  installPopupDom();
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first), id: "a", n: 1 }, { ...seal(second), id: "b", n: 2 },
  ] });
  put("web-wallet-preferences", { userId: "address-plastic" });
  const request = { lux: "1", network: "mainnet", id: "r", to: "account-plastic", memo: "", at: 1 };
  put("web-wallet-payment-requests", [request]);
  put("web-wallet-unsent-sends", [{ ...request, account: request.to }]);
  const hash = "0x" + "a".repeat(64);
  put("web-wallet-migrations", [{ routeId: "ethereum-to-dusk", hash }]);
  await migrate();
  expect(journal().suffixes).toEqual({ a: ":a", b: "" });
  expect(readJson(K.PAYMENT_REQUESTS)).toEqual({ [request.to]: [request] });
  expect(journal().legacyPendingSends).toMatchObject([{ id: "b", walletId: request.to }]);
  const box = document.createElement("div");
  box.append(...recoveryLinks({ walletKey: "b", nodeUrl: "https://nodes.dusk.network" }));
  expect(box.querySelectorAll("a").map(a => a.getAttribute("href"))).toContain("https://bridge.dusk.network/#/transfer/" + hash);
});

it("retains the core journal even when optional payment summaries exceed quota", async () => {
  put(LOGIN, seal(first));
  put("web-wallet-sent-after-dont-send", { ["a".repeat(64)]: 123 });
  const set = localStorage.setItem;
  vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => {
    if (k === K.WEB_LEGACY_MIGRATION && JSON.parse(v).legacyLandedSends?.length) throw new Error("quota");
    set(k, v);
  });
  const { wallets } = await migrate();
  expect(journal()).toMatchObject({ stage: "complete", skippedImports: ["sends"], migratedIds: [wallets[0].id] });
  expect((await migrate()).wallets).toEqual(wallets);
});

it("reserves dir.legacy across multi-password batches so an opened v1 wallet cannot steal an unopened v2 owner's unsuffixed slot", async () => {
  const { importRemaining } = await import("./vaultImport.js");
  put(LOGIN, seal(first));
  put(LOGIN_V2, { version: 2, wallets: [{ ...seal(second, 1, "second-pass"), id: "v2-owner", n: 1 }] });
  put("web-wallet-wallets", { active: "v2-owner", legacy: "v2-owner", wallets: { "v2-owner": { walletId: "account-plastic" } } });
  const unsuffixedReq = { lux: "5", network: "mainnet", id: "r-owner", to: "account-plastic", memo: "", at: 1 };
  put("web-wallet-payment-requests", [unsuffixedReq]);

  const { wallets } = await migrate();
  const v1Id = wallets[0].id;
  expect(v1Id.startsWith("v1-")).toBe(true);
  // Unsuffixed "" slot must stay reserved for unopened "v2-owner", NOT stolen by v1!
  expect(journal().suffixes).toEqual({ [v1Id]: ":" + v1Id });
  expect(journal().unopenedIds).toEqual(["v2-owner"]);
  expect(readJson(K.PAYMENT_REQUESTS)).toBeNull();

  // Importing "v2-owner" later assigns it its rightful "" unsuffixed data.
  await importRemaining(
    { password, previousPassword: "second-pass" },
    { held: [v1Id], mutate: fn => fn({}), assertOwner: () => {}, add: async () => {} }
  );
  const v2NativeId = journal().migratedIds.find(id => id !== v1Id);
  expect(journal().unopenedIds).toEqual([]);
  expect(journal().suffixes[v2NativeId]).toBe("");
  expect(readJson(K.PAYMENT_REQUESTS)).toEqual({ "account-plastic": [unsuffixedReq] });
});

it("aborts remaining-wallet async writes if ownership is revoked before WAITING_SENDS or contacts save", async () => {
  const { importRemaining } = await import("./vaultImport.js");
  const { ACCOUNT } = await import("../../ui/test-helpers/wallet.js");
  put(LOGIN_V2, { version: 2, wallets: [
    { ...seal(first), id: "a", n: 1 },
    { ...seal(second, 1, "second-pass"), id: "b", n: 2 },
  ] });
  put("web-wallet-unsent-sends:b", [{
    id: "send-1", account: "account-plastic", to: ACCOUNT, lux: "10", memo: "", network: "mainnet", at: 1,
  }]);
  await migrate();

  let owned = true;
  // Hold the per-send lock asynchronously, then revoke ownership AFTER the send
  // record is classified (right before WAITING_SENDS.edit saves).
  const get = localStorage.getItem;
  vi.spyOn(localStorage, "getItem").mockImplementation(k => {
    if (k === K.WAITING_SENDS && owned) {
      owned = false;
      localStorage.clear();
      return null;
    }
    return get(k);
  });
  vi.stubGlobal("navigator", {
    locks: {
      request: async (name, optsOrFn, maybeFn) => (typeof optsOrFn === "function" ? optsOrFn : maybeFn)({ name }),
    },
  });
  await expect(importRemaining(
    { password, previousPassword: "second-pass" },
    {
      held: ["a"],
      mutate: fn => fn({}),
      assertOwner: () => { if (!owned) throw new Error("Wallet locked"); },
      add: async () => {},
    }
  )).rejects.toThrow("Wallet locked");
  expect(localStorage.getItem(K.WAITING_SENDS)).toBeNull();
  expect(localStorage.getItem(K.WEB_LEGACY_MIGRATION)).toBeNull();
});
