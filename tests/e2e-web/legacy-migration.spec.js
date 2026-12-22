import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { test, expect } from "@playwright/test";
import { bls12_381 } from "@noble/curves/bls12-381";
import { base58 } from "@scure/base";
import { mnemonicToSeedSync } from "@scure/bip39";
import { deriveBlsSecretKeyFromSeed } from "../../src/shared/blsDigest.js";
import { BASE_URL, TEST_MNEMONIC, TEST_PASS, assertCleanLogs, encrypted, sealLegacy, unlockWallet, watchPageErrors } from "./support.js";

const OTHER = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const a = "a".repeat(32), b = "b".repeat(32);
const withdrawal = "0x" + "1".repeat(64);
const dbName = "@dusk-network/kept-sends";
const contact = "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";

// Independently of the browser's wallet-core WASM and WebCrypto.
function accounts(phrase) {
  const seed = mnemonicToSeedSync(phrase);
  return [0, 1].map(i => base58.encode(bls12_381.getPublicKeyForShortSignatures(deriveBlsSecretKeyFromSeed(seed, i))));
}

const legacySnapshot = page => page.evaluate(() => Object.fromEntries(
  Object.entries(localStorage).filter(([k]) => /^(web-wallet-|dusk-evm:)/.test(k))
));

test.beforeEach(async ({ page }) => {
  await page.context().route(/\.dusk\.network\//, r => r.abort());
  await page.goto(BASE_URL);
  await expect(page.getByRole("button", { name: /Import wallet/i })).toBeVisible();
});

test("upgrades two wallets, encrypted contacts, requests, kept sends and bridge activity without altering the source", async ({ page }) => {
  const logs = watchPageErrors(page);
  const broadcasts = [];
  page.on("request", r => { if (r.url().includes("/propagate")) broadcasts.push(r.url()); });
  const salt = randomBytes(32);
  const mine = accounts(TEST_MNEMONIC), other = accounts(OTHER);
  const info = "dusk-wallet/contacts/v1";
  const namespace = createHash("sha256").update(info + "\n" + mine[0]).digest("hex");
  const key = hkdfSync("sha256", mnemonicToSeedSync(TEST_MNEMONIC), "", info, 32);
  const at = Date.now() - 60000;
  const book = { c: { id: "c", name: "Harbor office", address: contact, createdAt: at, updatedAt: at } };
  const request = { memo: "Invoice seven", network: "testnet", id: "r", to: mine[0], lux: "12000000000", at };
  const records = {
    dusk_settings_v1: { nodeUrl: "https://testnet.nodes.dusk.network", proverUrl: "https://testnet.provers.dusk.network", archiverUrl: "https://testnet.nodes.dusk.network" },
    "web-wallet-login-v2": { version: 2, wallets: [
      { id: b, n: 1, ...sealLegacy(OTHER, salt, 1) }, { id: a, n: 2, ...sealLegacy(TEST_MNEMONIC, salt, 1) },
    ] },
    "web-wallet-login-passkey": { version: 1, credentialId: "fixture", keys: [] },
    "web-wallet-wallets": { active: a, legacy: b, wallets: {
      [a]: { walletId: mine[0], name: "Expenses", accounts: mine, profileNames: ["Travel", "Office"] },
      [b]: { walletId: other[0], name: "Savings", accounts: other },
    } },
    "web-wallet-encrypted-contacts": { [namespace]: { v: 1, ...encrypted(key, JSON.stringify(book), info + "\n" + namespace) } },
    ["web-wallet-payment-requests:" + a]: [
      { ...request, paid: { hash: "2".repeat(64), at: at + 1000, lux: request.lux } },
      { ...request, id: "s", memo: "Invoice eight" },
    ],
    ["dusk-evm:withdrawal-activity:v1:" + a]: [{ transactionHash: withdrawal, chainId: 745, stage: "ready_to_prove", createdAt: at }],
  };
  const send = {
    wallet: "web-wallet-unsent-sends:" + a, owner: a + "\nfixture", id: "unsent", account: mine[0],
    at, to: contact, label: "Harbor office", lux: "2000000000", memo: "ticket", network: "testnet", typed: {},
  };
  await page.evaluate(async ({ records, send, a, dbName }) => {
    for (const [k, v] of Object.entries(records)) localStorage.setItem(k, JSON.stringify(v));
    localStorage.setItem("web-wallet-send-password", "200000000");
    localStorage.setItem("web-wallet-incarnation:" + a, "fixture");
    await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 10);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore("sends", { keyPath: "id" });
        store.createIndex("wallet", "wallet");
        store.add(send);
        store.add({ ...send, id: "unclear", handedOver: { hash: "9".repeat(64), nonce: "1", dismissed: true } });
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
  }, { records, send, a, dbName });
  const before = await legacySnapshot(page);
  await page.reload();
  await expect(page.getByText(/Passkey unlock isn’t available yet/)).toBeVisible();
  await unlockWallet(page);
  await expect(page.locator("#header-actions .account-chip")).toContainText("Travel");
  await expect(page.locator(".chip-wallet")).toHaveText("Expenses");
  const data = await page.evaluate(() => ({
    dir: JSON.parse(localStorage.dusk_wallets_v1),
    limit: JSON.parse(localStorage.dusk_send_password_v1),
    journal: JSON.parse(localStorage.dusk_web_legacy_migration_v1),
  }));
  expect(data.dir.wallets[a].accounts).toEqual(mine);
  expect(data.dir.wallets[b].accounts).toEqual(other);
  expect(data.limit).toBe("200000000");
  expect(data.journal.stage).toBe("complete");
  await expect(page.locator(".home-waiting--unsent")).toContainText("Not sent");
  await expect(page.getByText("Check this payment before sending again")).toBeVisible();
  await expect(page.getByRole("link", { name: /Withdrawal/ })).toHaveAttribute("href", "https://bridge.testnet.dusk.network/#/transfer/" + withdrawal);
  await expect(page.getByRole("link", { name: "Bridge / Migrate" })).toHaveAttribute("href", "https://bridge.testnet.dusk.network/");
  await page.locator('.full-nav [data-route="contacts"]').click();
  await expect(page.locator("#app")).toContainText("Harbor office");
  await page.locator('.full-nav [data-route="home"]').click();
  await page.locator('.home-actions [data-action="receive"]').click();
  await expect(page.locator(".request-row").filter({ hasText: "Invoice seven" })).toContainText("Paid");
  await expect(page.locator(".request-row").filter({ hasText: "Invoice eight" })).toContainText("Waiting");
  expect(broadcasts).toEqual([]);
  expect(await legacySnapshot(page)).toEqual(before);
  await page.locator('#header-actions button[aria-label="Settings"], #header-actions button[title="Settings"]').first().click();
  await page.getByRole("button", { name: /Reset wallet/i }).click();
  await page.locator('#app input[type="password"]').fill(TEST_PASS);
  await page.getByRole("button", { name: /Reset/i }).last().click();
  await expect(page.getByText("Set up Dusk Wallet")).toBeVisible();
  await expect(page).toHaveURL(/\/wallet\/$/);
  await page.reload();
  await expect(page.getByText("Set up Dusk Wallet")).toBeVisible();
  expect(await legacySnapshot(page)).toEqual(before);
  expect(await page.evaluate(() => localStorage.getItem("dusk_web_legacy_migration_v1"))).toBeNull();
  assertCleanLogs("upgrade", logs);
});

test("a payment link survives the original 10k wallet upgrade", async ({ page }) => {
  const legacy = sealLegacy(TEST_MNEMONIC, randomBytes(32));
  await page.evaluate(v => localStorage.setItem("web-wallet-login", JSON.stringify(v)), legacy);
  const before = await legacySnapshot(page);
  await page.goto(BASE_URL + "dashboard/send?to=" + contact + "&amount=1.25&memo=coffee");
  await expect(page.locator("#unlock-password")).toBeVisible();
  await unlockWallet(page);
  await expect(page).toHaveURL(/\/wallet\/dashboard\/send$/);
  const inputs = await page.locator("#app input, #app textarea").evaluateAll(els => els.map(el => el.value));
  expect(inputs).toEqual(expect.arrayContaining([contact, "1.25", "coffee"]));
  const record = await page.evaluate(() => JSON.parse(localStorage.dusk_vault_v2).wallets[0]);
  expect(record.id).toBe("v1-" + createHash("sha256").update(legacy.salt).digest("hex").slice(0, 32));
  expect(record.iterations).toBe(900000);
  expect(await legacySnapshot(page)).toEqual(before);
});

test("a passwordless wallet gets phrase restore guidance", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("web-wallet-incarnation:", "fixture"));
  await page.reload();
  await expect(page.getByText(/previous passwordless wallet/)).toBeVisible();
});

test("two tabs racing to upgrade leave one verified owner and a single vault", async ({ page, context }) => {
  await page.evaluate(v => localStorage.setItem("web-wallet-login", JSON.stringify(v)), sealLegacy(TEST_MNEMONIC, randomBytes(32)));
  const other = await context.newPage();
  await Promise.all([page.reload(), other.goto(BASE_URL)]);
  const tabs = [page, other];
  // Ownership can change before Home paints. The lock notice is only
  // shown after a rendered unlock, so observe the actual revocation.
  await Promise.all(tabs.map(tab => tab.evaluate(() => {
    window.revocations = [];
    window.addEventListener("dusk-wallet-message", ({ detail }) => {
      if (detail.type === "DUSK_UI_LOCK_STATE" && !detail.isUnlocked) window.revocations.push(detail.reason);
    });
  })));
  await Promise.all(tabs.map(tab => tab.locator("#unlock-password").fill(TEST_PASS)));
  await Promise.all(tabs.map(tab => tab.getByRole("button", { name: "Unlock", exact: true }).click()));
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.dusk_web_session_v1 || "{}").epoch)).toBe(2);
  await expect.poll(async () => {
    const states = await Promise.all(tabs.map(tab => tab.evaluate(() => ({
      ready: document.body.dataset.walletReady, revocations: window.revocations,
    }))));
    return states.sort((x, y) => x.ready.localeCompare(y.ready));
  }).toEqual([{ ready: "false", revocations: ["other_tab"] }, { ready: "true", revocations: [] }]);
  expect(await page.evaluate(() => JSON.parse(localStorage.dusk_vault_v2).wallets.length)).toBe(1);
});

test("imports a second wallet with a different previous password into the current session", async ({ page }) => {
  const previous = "OtherPass123!";
  await page.evaluate(({ wallets, dir }) => {
    localStorage.setItem("web-wallet-login-v2", JSON.stringify({ version: 2, wallets }));
    localStorage.setItem("web-wallet-wallets", JSON.stringify(dir));
  }, {
    wallets: [
      { id: a, n: 1, ...sealLegacy(TEST_MNEMONIC, randomBytes(32), 1) },
      { id: b, n: 2, ...sealLegacy(OTHER, randomBytes(32), 1, previous) },
    ],
    dir: { active: a, wallets: { [a]: { name: "Expenses" }, [b]: { name: "Savings" } } },
  });
  const before = await legacySnapshot(page);
  await page.reload();
  await unlockWallet(page);
  expect(await page.evaluate(() => JSON.parse(localStorage.dusk_web_legacy_migration_v1))).toMatchObject({
    migratedIds: [a], unopenedIds: [b],
  });
  await page.getByRole("button", { name: "Import remaining wallet" }).click();
  await page.getByLabel("Previous wallet password").fill(previous);
  await page.getByLabel("Current Dusk Wallet password").fill(TEST_PASS);
  await page.getByRole("button", { name: "Import wallets" }).click();
  await expect(page.locator(".chip-wallet")).toHaveText("Expenses");
  await expect(page.getByText(/wasn’t upgraded/)).toHaveCount(0);
  await page.locator("#header-actions .account-chip").click();
  await page.locator(".acct-menu-wallet").filter({ hasText: "Savings" }).getByRole("menuitemradio").first().click();
  await expect(page.locator(".chip-wallet")).toHaveText("Savings");
  await page.reload();
  await unlockWallet(page);
  await expect(page.locator(".chip-wallet")).toHaveText("Savings");
  expect(await legacySnapshot(page)).toEqual(before);
});

test("Forgot password restores from the legacy unlock screen and keeps previous data", async ({ page }) => {
  await page.evaluate(v => localStorage.setItem("web-wallet-login", JSON.stringify(v)), sealLegacy(TEST_MNEMONIC, randomBytes(32)));
  const before = await legacySnapshot(page);
  await page.reload();
  await page.getByText("Forgot password?").click();
  await page.getByLabel("Word 1", { exact: true }).fill(TEST_MNEMONIC);
  const next = "Replacement123!";
  for (const field of await page.locator('#app input[type="password"]').all()) await field.fill(next);
  await page.getByRole("button", { name: "Restore wallet" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-wallet-ready", "true");
  await page.reload();
  await expect(page.getByText(/unlock and upgrade/)).toHaveCount(0);
  await unlockWallet(page, next);
  expect(await legacySnapshot(page)).toEqual(before);
});
