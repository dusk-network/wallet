import "fake-indexeddb/auto";
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryStorage } from "../../shared/fixtures/memoryStorage.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../../shared/storageLock.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { inspectLegacyWalletState, legacyOverview, LOGIN, LOGIN_V2, readJson } from "./state.js";

vi.mock("../../shared/walletEngine.js", () => ({ walletIdOf: async phrase => "account-" + phrase.split(" ")[0] }));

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
