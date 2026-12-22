import "fake-indexeddb/auto";
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryStorage } from "../../shared/fixtures/memoryStorage.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../../shared/storageLock.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { inspectLegacyWalletState, legacyOverview, LOGIN, LOGIN_V2, readJson } from "./state.js";

vi.mock("../../shared/walletEngine.js", () => ({ accountsOfMnemonic: async phrase => ["account-" + phrase.split(" ")[0]] }));

const password = "test password";
const first = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const second = "plastic trap symbol wealth random raven lamp health planet idea lounge direct";
const put = (k, value) => localStorage.setItem(k, JSON.stringify(value));

function seal(phrase, version) {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(password, salt, version ? 600000 : 10000, 32, "sha256");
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
  put("web-wallet-wallets", { wallets: { b: { walletId: "wrong" } } });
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
    if (k === K.PAYMENT_REQUESTS) throw new Error("quota");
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
