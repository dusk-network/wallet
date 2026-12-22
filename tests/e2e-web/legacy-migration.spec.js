import { createHash, randomBytes } from "node:crypto";
import { test, expect } from "@playwright/test";
import { BASE_URL, TEST_MNEMONIC, TEST_PASS, assertCleanLogs, sealLegacy, unlockWallet, watchPageErrors } from "./support.js";
import { OTHER, a, b, contact, dismissLandedPayment, legacySnapshot, seedLegacyWallets, withdrawal } from "./legacy.js";

test.beforeEach(async ({ page }) => {
  await page.context().route(/\.dusk\.network\//, r => r.abort());
  await page.goto(BASE_URL);
  await expect(page.getByRole("button", { name: /Import wallet/i })).toBeVisible();
});

test("upgrades two wallets, encrypted contacts, requests, kept sends and bridge activity without altering the source", async ({ page }) => {
  const logs = watchPageErrors(page);
  const broadcasts = [];
  page.on("request", r => { if (r.url().includes("/propagate")) broadcasts.push(r.url()); });
  const { mine, other } = await seedLegacyWallets(page);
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

test("recovers from an interrupted upgrade (before and after vault write) and remembers a dismissed landed payment", async ({ page }) => {
  const logs = watchPageErrors(page);
  await seedLegacyWallets(page);
  const partialJournal = { version: 1, stage: "vault_migrated", migratedIds: [b, a], unopenedIds: [], invalidCount: 0, mismatchedIds: [], at: Date.now() };
  // Crash 1: write-ahead vault_migrated journal saved, but vault write never completed.
  await page.evaluate(j => localStorage.setItem("dusk_web_legacy_migration_v1", JSON.stringify(j)), partialJournal);
  await page.reload();
  await expect(page.getByText(/unlock and upgrade/i)).toBeVisible();
  expect(await page.evaluate(() => [localStorage.getItem("dusk_vault_v1"), localStorage.getItem("dusk_vault_v2")])).toEqual([null, null]);
  await unlockWallet(page);
  expect(await page.evaluate(() => JSON.parse(localStorage.dusk_web_legacy_migration_v1).stage)).toBe("complete");

  // Crash 2: vault_v2 exists with a pending vault_migrated journal (crash before finishImport).
  await page.evaluate(j => {
    for (const key of ["dusk_wallets_v1", "dusk_account_names_v1", "dusk_contacts_v2", "dusk_payment_requests_v1", "dusk_send_password_v1", "dusk_waiting_sends_v1"]) {
      localStorage.removeItem(key);
    }
    localStorage.setItem("dusk_web_legacy_migration_v1", JSON.stringify(j));
  }, partialJournal);
  await page.reload();
  await expect(page.getByText(/unlock and upgrade/i)).toHaveCount(0);
  await unlockWallet(page);
  await expect(page.locator(".chip-wallet")).toHaveText("Expenses");
  expect(await page.evaluate(() => ({
    stage: JSON.parse(localStorage.dusk_web_legacy_migration_v1).stage,
    limit: JSON.parse(localStorage.dusk_send_password_v1),
  }))).toEqual({ stage: "complete", limit: "200000000" });
  await dismissLandedPayment(page);
  assertCleanLogs("resumed upgrade", logs);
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
