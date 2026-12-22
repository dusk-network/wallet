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
  // Links that look like the text buttons beside them, a finger's height each.
  await page.mouse.move(0, 0);
  await expect.poll(() => page.locator("a.text-btn").evaluateAll(links => links.length > 0 && links.every(a => getComputedStyle(a).textDecorationLine === "none" && a.getBoundingClientRect().height >= 44))).toBe(true);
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

test("a payment link waits for its network, and one that can't be read fills in nothing", async ({ page }) => {
  const logs = watchPageErrors(page);
  await page.route(/\.dusk\.network\//, r => r.abort());
  await page.goto(BASE_URL);
  await expect(page.getByRole("button", { name: /Import wallet/i })).toBeVisible();
  await seedLegacyWallets(page);
  const to = page.getByRole("textbox", { name: "To", exact: true });
  const amount = page.getByRole("textbox", { name: "Amount" });
  const note = page.locator(".send-filled-note");

  await page.goto(BASE_URL + "dashboard/send?to=" + contact + "&amount=1&network=mainnet");
  await unlockWallet(page);
  await expect(page.getByText("This request is for Mainnet. You are on Testnet.")).toBeVisible();
  await expect(to).toHaveValue("");
  await expect(note).toBeHidden();
  await page.locator("#network-pill").click();
  await page.getByRole("menuitemradio", { name: /Mainnet/ }).click();
  await expect(to).toHaveValue(contact);
  await expect(amount).toHaveValue("1");
  await expect(note).toContainText("Filled in from the link, to pay on Mainnet. Check it before you send.");
  await expect(page.getByText(/This request is for/)).toBeHidden();

  await page.goto(BASE_URL + "dashboard/send?to=abc");
  await unlockWallet(page);
  await expect(page.locator("#app .field-error").filter({ hasText: /\w/ }).first()).toBeVisible();
  await expect(to).toHaveValue("");
  await expect(note).toBeHidden();
  assertCleanLogs("mobile links", logs);
});

test("landscape touch tap unlocks on first tap across phone widths", async ({ page }) => {
  const logs = watchPageErrors(page);
  const { width, height } = page.viewportSize();
  // Exercise both <=860px (iPhone 14: 844x390) and >860px (Pixel 7: 915x412) landscape widths.
  const landscape = { width: width < 400 ? 844 : 915, height: Math.min(width, height) };
  await page.setViewportSize(landscape);
  await page.addInitScript(() => {
    Object.defineProperty(ScreenOrientation.prototype, "type", { configurable: true, get: () => "landscape-primary" });
  });
  await page.route(/\.dusk\.network\//, r => r.abort());
  await page.goto(BASE_URL);
  await expect(page.getByRole("button", { name: /Import wallet/i })).toBeVisible();
  await seedLegacyWallets(page);
  await page.reload();

  const pwd = page.locator("#unlock-password");
  await expect(pwd).toBeVisible();
  await pwd.fill(TEST_PASS);
  await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-typing-sideways"))).toBe(true);
  // Header must scroll away (not stick over the focused field) at landscape widths >860px too.
  await expect.poll(() => page.evaluate(() => {
    const p = document.getElementById("unlock-password")?.getBoundingClientRect();
    const h = document.querySelector(".panel-header")?.getBoundingClientRect();
    return Boolean(p && p.top >= 0 && (!h || h.bottom <= p.top + 1 || h.height === 0));
  })).toBe(true);

  const unlock = page.getByRole("button", { name: "Unlock", exact: true });
  await expect(unlock).toBeInViewport();
  const box = await unlock.boundingBox();
  expect(box).toBeTruthy();
  // Real touch tap exercises WebKit touch order (pointerup -> touchend -> mousedown -> focusout -> click).
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator("body")).toHaveAttribute("data-wallet-ready", "true", { timeout: 45_000 });
  assertCleanLogs("mobile-landscape-touch", logs);
});
