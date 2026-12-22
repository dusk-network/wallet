import { test, expect } from "@playwright/test";
import { BASE_URL, TEST_PASS, assertCleanLogs, unlockWallet, watchPageErrors } from "./support.js";
import { contact, dismissLandedPayment, legacySnapshot, seedLegacyWallets, withdrawal } from "./legacy.js";

async function fits(page) {
  const [width, viewport] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(width, page.url()).toBeLessThanOrEqual(viewport);
}

test("mobile upgrade, payment link, recovery notices, navigation and reset", async ({ page }) => {
  const logs = watchPageErrors(page);
  await page.route(/\.dusk\.network\//, r => r.abort());
  await page.goto(BASE_URL);
  await expect(page.getByRole("button", { name: /Import wallet/i })).toBeVisible();
  await seedLegacyWallets(page);
  const before = await legacySnapshot(page);
  await page.goto(BASE_URL + "dashboard/send?to=" + contact + "&amount=1.25&memo=coffee");
  await expect(page.getByText(/Passkey unlock isn’t available yet/)).toBeVisible();
  await fits(page);
  await unlockWallet(page);
  await expect(page).toHaveURL(BASE_URL + "dashboard/send");
  await expect(page.getByRole("textbox", { name: "To", exact: true })).toHaveValue(contact);
  await expect(page.getByRole("textbox", { name: "Amount" })).toHaveValue("1.25");
  await expect(page.getByRole("textbox", { name: "Memo" })).toHaveValue("coffee");
  await expect(page.locator(".full-nav")).toBeHidden();
  await fits(page);

  await page.locator(".brand-home").click();
  await page.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(page.getByRole("link", { name: /Withdrawal/ })).toHaveAttribute("href", "https://bridge.testnet.dusk.network/#/transfer/" + withdrawal);
  await expect(page.getByRole("link", { name: "Bridge / Migrate" })).toHaveAttribute("href", "https://bridge.testnet.dusk.network/");
  const uncertain = page.locator(".home-waiting").filter({ hasText: "Check this payment before sending again" });
  await expect(uncertain.getByText("9".repeat(64))).toBeVisible();
  await expect(page.getByText(/landed on-chain/)).toBeVisible();
  await fits(page);
  // The panel can clip a hash even when the document width is unchanged.
  const paragraphs = page.locator(".home-waiting p");
  await expect.poll(() => paragraphs.evaluateAll(ps => ps.length > 0 && ps.every(p => p.scrollWidth <= p.clientWidth))).toBe(true);
  const nav = page.locator(".full-nav");
  await expect(nav).toBeInViewport();
  await expect(page.getByRole("button", { name: "Dismiss", exact: true })).toHaveCount(3);
  for (const control of await page.locator(".action-bar button, .home-waiting > button").all()) {
    await control.evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect(control).toBeInViewport();
    expect(await control.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
      await nav.evaluate(el => el.getBoundingClientRect().top)
    );
  }
  await dismissLandedPayment(page);

  for (const [route, path] of [["activity", "/transactions"], ["stake", "/stake"], ["contacts", "/contacts"], ["home", ""]]) {
    const tab = page.locator(`.full-nav [data-route="${route}"]`);
    await tab.click();
    await expect(tab).toHaveAttribute("aria-current", "page");
    await expect(page).toHaveURL(BASE_URL + "dashboard" + path);
    await fits(page);
  }

  await page.locator(".action-bar").getByRole("button", { name: "Receive" }).click();
  await expect(page).toHaveURL(BASE_URL + "dashboard/receive");
  await expect(page.locator(".request-row").filter({ hasText: "Invoice seven" })).toBeVisible();
  await fits(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const reset = page.getByRole("button", { name: /Reset wallet/i });
  await expect(reset).toBeVisible();
  await fits(page);
  await reset.click();
  await page.locator('#app input[type="password"]').fill(TEST_PASS);
  await page.getByRole("button", { name: /Reset/i }).last().click();
  await expect(page.getByText("Set up Dusk Wallet")).toBeVisible();
  await expect(page).toHaveURL(BASE_URL);
  expect(await legacySnapshot(page)).toEqual(before);
  assertCleanLogs("mobile", logs);
});
