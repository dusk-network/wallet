import { createHash } from "node:crypto";
import http from "node:http";
import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";

// Standard BIP-39 test vectors (never used for real funds).
const TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const OTHER_MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const TEST_PASS = "TestPass123!";
const CONTACT_ADDR =
  "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";
const ORIGIN = "http://127.0.0.1:4173";
const BASE = "/wallet/";
const BASE_URL = `${ORIGIN}${BASE}`;
const { twelve: V1_FIXTURE } = JSON.parse(
  readFileSync(new URL("../../src/shared/fixtures/vault-v1.json", import.meta.url), "utf8")
);

function watchPageErrors(page) {
  const logs = { pageErrors: [], cspViolations: [], localHttpErrors: [] };
  page.on("pageerror", (err) => logs.pageErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Content Security Policy/i.test(msg.text())) {
      logs.cspViolations.push(msg.text());
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && res.url().startsWith(ORIGIN)) {
      logs.localHttpErrors.push({ url: res.url(), status: res.status() });
    }
  });
  return logs;
}

function assertCleanLogs(label, logs) {
  expect(logs.cspViolations, `${label} CSP violations`).toEqual([]);
  expect(logs.pageErrors, `${label} uncaught page errors`).toEqual([]);
  expect(logs.localHttpErrors, `${label} local HTTP 4xx/5xx`).toEqual([]);
}

async function importWallet(page, mnemonic = TEST_MNEMONIC, pass = TEST_PASS) {
  await page.getByRole("button", { name: /Import wallet/i }).click();
  await expect(page.locator(".mnemonic-input input").first()).toBeVisible();
  await page.locator('.onboard-network [role="tab"]').first().click();
  await expect(page.locator('.onboard-network [aria-selected="true"]')).toHaveCount(1);
  const words = mnemonic.split(" ");
  for (let i = 0; i < words.length; i++) {
    await page.locator(".mnemonic-input input").nth(i).fill(words[i]);
  }
  const pwds = page.locator('#app input[type="password"]');
  const pwdCount = await pwds.count();
  for (let i = 0; i < pwdCount; i++) {
    await pwds.nth(i).fill(pass);
  }
  await page.locator("#app button.btn-primary:not([disabled])").first().click();
  await expect(page.locator("body")).toHaveAttribute("data-wallet-ready", "true", { timeout: 45_000 });
}

async function unlockWallet(page, pass = TEST_PASS) {
  const input = page.locator("#unlock-password");
  await expect(input).toBeVisible();
  await input.fill(pass);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-wallet-ready", "true", { timeout: 45_000 });
}

function bytesOf(bigints) {
  const out = Buffer.alloc(bigints.length * 8);
  bigints.forEach((n, i) => out.writeBigUInt64LE(BigInt(n), i * 8));
  return out;
}

async function startMockRuskServer() {
  const state = {
    chainId: 2,
    nonce: 0n,
    balance: 10_000n * 1_000_000_000n,
    dropPropagate: false,
    droppedPropagates: 0,
    propagated: [],
    mempoolTxs: [],
    executedTxs: new Map(),
  };

  const server = http.createServer(async (req, res) => {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Expose-Headers": "*",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (pathname === "/on/node/info") {
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify({ chain_id: state.chainId, version: "1.7.1" }));
      return;
    }
    if (pathname.endsWith("/account")) {
      res.writeHead(200, { ...cors, "Content-Type": "application/octet-stream" });
      res.end(bytesOf([state.nonce, state.balance]));
      return;
    }
    if (/\/on\/account:[^/]+\/status$/.test(pathname)) {
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify({ nonce: Number(state.nonce) }));
      return;
    }
    if (pathname.endsWith("/get_stake")) {
      res.writeHead(200, { ...cors, "Content-Type": "application/octet-stream" });
      res.end(Buffer.alloc(64));
      return;
    }
    if (pathname === "/on/transactions/preverify") {
      res.writeHead(200, { ...cors, "Content-Type": "text/plain" });
      res.end("ok");
      return;
    }
    if (pathname === "/on/transactions/propagate") {
      if (state.dropPropagate) {
        state.droppedPropagates += 1;
        req.socket.destroy();
        return;
      }
      state.propagated.push(new Uint8Array(body));
      state.nonce += 1n;
      res.writeHead(200, { ...cors, "Content-Type": "text/plain" });
      res.end("ok");
      return;
    }
    if (pathname === "/on/graphql/query") {
      const text = body.toString("utf8");
      const hashMatch = text.match(/hash:\s*"([^"]+)"/);
      const askedHash = hashMatch ? hashMatch[1] : "";
      const executed = askedHash ? state.executedTxs.get(askedHash) ?? null : null;
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify({ tx: executed, mempoolTx: null, mempoolTxs: state.mempoolTxs }));
      return;
    }
    res.writeHead(200, { ...cors, "Content-Type": "text/plain" });
    res.end("ok");
  });

  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const key = req.headers["sec-websocket-key"] || "";
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const payload = Buffer.from("session", "utf8");
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) {
          try { s.destroy(); } catch {}
        }
        server.close(resolve);
      }),
  };
}

test.describe("standalone web target E2E (dist-web preview)", () => {
  test("enforces HTTP route allowlist, 404 blocking, and strict security headers", async ({ request }) => {
    const allowedPaths = [
      "/wallet/",
      "/wallet/dashboard",
      "/wallet/dashboard/",
      "/wallet/dashboard/transactions",
      "/wallet/dashboard/send",
      "/wallet/dashboard/send?to=alice.dusk&amount=1",
      "/wallet/dashboard/receive",
      "/wallet/dashboard/allocate",
      "/wallet/dashboard/stake",
      "/wallet/dashboard/contacts",
      "/wallet/settings",
    ];
    for (const p of allowedPaths) {
      const res = await request.get(`${ORIGIN}${p}`);
      expect(res.status(), p).toBe(200);
      expect(res.headers()["x-frame-options"]).toBe("DENY");
      expect(res.headers()["cross-origin-opener-policy"]).toBe("same-origin");
      expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
      const head = await request.head(`${ORIGIN}${p}`);
      expect(head.status(), `HEAD ${p}`).toBe(200);
    }

    const blockedPaths = [
      "/wallet/manifest.json",
      "/wallet/popup.html",
      "/wallet/full.html",
      "/wallet/index.html",
      "/wallet/nope.wasm",
      "/wallet/icons/dusk-extension-icon.svg",
      "/wallet/dashboard/SEND",
      "/wallet/%64ashboard",
      "/wallet/dashboard/send/index.html",
      "/wallet/dashboard/send//",
      "/wallet/dashboard/send/extra",
      "/wallet/dashboard/confirm",
    ];
    for (const p of blockedPaths) {
      const res = await request.get(`${ORIGIN}${p}`);
      expect(res.status(), p).toBe(404);
      expect(res.headers()["x-frame-options"]).toBe("DENY");
      expect(res.headers()["cross-origin-opener-policy"]).toBe("same-origin");
    }
  });

  test("Create wallet flow scrubs phrase synchronously on pagehide and unwinds onboarding Back cleanly", async ({ context }) => {
    const page = await context.newPage();
    const logs = watchPageErrors(page);
    await page.route(/nodes\.dusk\.network/, (r) => r.abort());

    const advanceToPhrase = async () => {
      await page.goto(BASE_URL);
      await page.getByRole("button", { name: "Create wallet", exact: true }).click();
      await expect(page.getByRole("button", { name: "Set password", exact: true })).toBeVisible();
      const pwds = page.locator('#app input[type="password"]');
      await pwds.nth(0).fill(TEST_PASS);
      await pwds.nth(1).fill(TEST_PASS);
      await page.locator('#app input[type="checkbox"]').first().check();
      await page.getByRole("button", { name: "Set password", exact: true }).click();
      await expect(page.locator(".srp-grid")).toBeVisible();
    };

    await advanceToPhrase();
    // pagehide before vault exists must synchronously scrub phrase DOM and leave zero vault stored.
    const afterHide = await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      return {
        srpCount: document.querySelectorAll(".srp-grid").length,
        appText: document.querySelector("#app")?.innerText?.trim() ?? "",
        vault: localStorage.getItem("dusk_vault_v2") || localStorage.getItem("dusk_vault_v1"),
      };
    });
    expect(afterHide).toEqual({ srpCount: 0, appText: "", vault: null });

    // Multi-entry Browser Back from phrase step (index 2 -> 0) unwinds cleanly to Welcome.
    await advanceToPhrase();
    await page.evaluate(() => history.go(-2));
    await expect(page.getByText("Set up Dusk Wallet")).toBeVisible();

    assertCleanLogs("create-wallet", logs);
  });

  test("clean URLs, titles, Back/Forward, Settings sub-screen, reload, visibilitychange, and dirty-form guards (including multi-entry Back over menu)", async ({ context }) => {
    const page = await context.newPage();
    const logs = watchPageErrors(page);
    await page.route(/nodes\.dusk\.network/, (r) => r.abort());

    await page.goto(BASE_URL);
    // visibilitychange during Import must NEVER wipe typed words.
    await page.getByRole("button", { name: /Import wallet/i }).click();
    await expect(page.locator(".mnemonic-input input").first()).toBeVisible();
    await page.locator(".mnemonic-input input").first().fill("abandon");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(300);
    await expect(page.locator(".mnemonic-input input").first()).toHaveValue("abandon");

    // Finish importing.
    await page.locator('.onboard-network [role="tab"]').first().click();
    const words = TEST_MNEMONIC.split(" ");
    for (let i = 0; i < words.length; i++) await page.locator(".mnemonic-input input").nth(i).fill(words[i]);
    for (const p of await page.locator('#app input[type="password"]').all()) await p.fill(TEST_PASS);
    await page.locator("#app button.btn-primary:not([disabled])").first().click();
    await expect(page.locator("body")).toHaveAttribute("data-wallet-ready", "true", { timeout: 45_000 });
    await expect(page).toHaveURL(/\/wallet\/dashboard$/);
    await expect(page).toHaveTitle("Dashboard · Dusk Wallet");

    const navSequence = [
      { route: "activity", path: "/wallet/dashboard/transactions", title: "Activity · Dusk Wallet" },
      { route: "send", path: "/wallet/dashboard/send", title: "Send · Dusk Wallet" },
      { route: "receive", path: "/wallet/dashboard/receive", title: "Receive · Dusk Wallet" },
      { route: "convert", path: "/wallet/dashboard/allocate", title: "Shield · Dusk Wallet" },
      { route: "stake", path: "/wallet/dashboard/stake", title: "Stake · Dusk Wallet" },
      { route: "contacts", path: "/wallet/dashboard/contacts", title: "Contacts · Dusk Wallet" },
    ];
    for (const step of navSequence) {
      await page.locator(`.full-nav [data-route="${step.route}"]`).click();
      await expect(page).toHaveURL(new RegExp(`${step.path}$`));
      await expect(page).toHaveTitle(step.title);
    }

    const histKeys = await page.evaluate(() => Object.keys(history.state).sort());
    expect(histKeys).toEqual(["depth", "duskWeb", "flowId", "index", "route"]);

    // Browser Back/Forward.
    await page.goBack();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/stake$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/allocate$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/stake$/);

    // Settings -> Change password -> in-app Back -> single Browser Back leaves straight to Stake!
    await page.locator('#header-actions button[title="Settings"], #header-actions button[aria-label="Settings"]').first().click();
    await expect(page).toHaveURL(/\/wallet\/settings$/);
    await page.getByRole("button", { name: /Change password/i }).click();
    await page.locator("#app .subnav-back, #app [data-back]").first().click();
    await expect(page.getByRole("button", { name: /Change password/i })).toBeVisible();
    await page.waitForTimeout(150);
    await page.goBack();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/stake$/);

    // Reload on Send -> stays on Send behind lock -> unlock -> lands on Send -> visibilitychange preserves input!
    await page.locator('.full-nav [data-route="send"]').click();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/send$/);
    await page.reload();
    await expect(page.locator("#unlock-password")).toBeVisible();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/send$/);
    await unlockWallet(page);
    await expect(page.locator('.full-nav [data-route="send"].is-active')).toBeVisible();

    const toField = page.getByLabel("To", { exact: true });
    await toField.fill("alice.dusk");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(300);
    await expect(toField).toHaveValue("alice.dusk");

    // Navigate to Dashboard, then Send -> type recipient -> Back triggers discard guard -> Stay preserves input!
    await page.locator('.full-nav [data-route="home"]').click();
    await expect(page).toHaveURL(/\/wallet\/dashboard$/);

    await page.locator('.full-nav [data-route="send"]').click();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/send$/);
    await page.getByLabel("To", { exact: true }).fill("bob.dusk");
    await page.goBack();
    const stayBtn = page.getByRole("button", { name: "Stay", exact: true });
    await expect(stayBtn).toBeVisible();
    await stayBtn.click();
    await expect(page).toHaveURL(/\/wallet\/dashboard\/send$/);
    await expect(page.getByLabel("To", { exact: true })).toHaveValue("bob.dusk");

    // Multi-entry Back OVER open account menu on dirty Send: MUST close menu AND trigger discard guard!
    await page.locator("#header-actions .account-chip").click();
    await expect(page.locator(".acct-menu-wallet")).toBeVisible();
    await page.waitForTimeout(100);
    await page.evaluate(() => history.go(-2));
    await expect(page.locator(".acct-menu-wallet")).toHaveCount(0);
    const leaveBtn = page.getByRole("button", { name: "Leave", exact: true });
    await expect(leaveBtn).toBeVisible();
    await leaveBtn.click();
    await expect(page).toHaveURL(/\/wallet\/dashboard$/);

    assertCleanLogs("routing-and-guards", logs);
  });

  test("3-tab ownership takeover, payment links, encrypted contacts, v1->v2 migration, multi-wallet, pagehide scrub, reset, and storage.clear", async ({ context }) => {
    const tabA = await context.newPage();
    const logsA = watchPageErrors(tabA);
    await context.route(/nodes\.dusk\.network/, (r) => r.abort());

    // Seed a real v1 vault fixture so unlock exercises live v1 -> v2 migration in the browser!
    await tabA.goto(BASE_URL);
    await tabA.evaluate((vault) => {
      localStorage.clear();
      localStorage.setItem("dusk_vault_v1", JSON.stringify(vault));
    }, V1_FIXTURE.vault);
    await tabA.reload();
    await unlockWallet(tabA, V1_FIXTURE.password);

    // Confirm v1 migrated atomically to v2!
    const vaultState = await tabA.evaluate(() => ({
      v1: localStorage.getItem("dusk_vault_v1"),
      v2: JSON.parse(localStorage.getItem("dusk_vault_v2") || "null"),
    }));
    expect(vaultState.v1).toBeNull();
    expect(vaultState.v2?.wallets).toHaveLength(1);

    const pubAccount = await tabA.evaluate(() => {
      const w = JSON.parse(localStorage.getItem("dusk_wallets_v1") || "{}");
      return Object.values(w.wallets || {})[0]?.accounts?.[0] || "";
    });
    expect(pubAccount.length).toBeGreaterThan(50);

    // Add a 2nd wallet inside Tab A (verifies withVaultMutation keeps ownership), switch both ways, then remove it!
    await tabA.locator("#header-actions .account-chip").click();
    await tabA.getByRole("menuitem", { name: "Add wallet" }).click();
    await tabA.getByRole("button", { name: /Import wallet/i }).click();
    await tabA.getByLabel("Word 1", { exact: true }).fill(OTHER_MNEMONIC);
    await tabA.getByLabel("Password", { exact: true }).fill(V1_FIXTURE.password);
    await tabA.getByRole("button", { name: "Import wallet" }).click();
    await expect(tabA.locator("#header-actions .account-chip .chip-wallet")).toHaveText("Wallet 2", { timeout: 45_000 });
    await tabA.locator("#header-actions .account-chip").click();
    await tabA.locator(".acct-menu-wallet").first().getByRole("menuitemradio").first().click();
    await expect(tabA.locator("#header-actions .account-chip .chip-wallet")).toHaveText("Wallet 1");

    // Open Tab B on a direct payment link: URL stripped behind lock, title says Payment request,
    // unlock pre-fills Send AND automatically revokes Tab A with inline notice!
    const tabB = await context.newPage();
    const logsB = watchPageErrors(tabB);
    await tabB.goto(`${BASE_URL}dashboard/send?to=${encodeURIComponent(pubAccount)}&amount=1.25&memo=coffee`);
    await expect(tabB.locator("#unlock-password")).toBeVisible();
    expect(await tabB.evaluate(() => location.search)).toBe("");
    await expect(tabB).toHaveTitle("Payment request · Dusk Wallet");

    await unlockWallet(tabB, V1_FIXTURE.password);
    await expect(tabB.locator('.full-nav [data-route="send"].is-active')).toBeVisible();
    const payVals = await tabB.evaluate(() => [...document.querySelectorAll("#app input, #app textarea")].map((el) => el.value));
    expect(payVals).toContain(pubAccount);
    expect(payVals.some((v) => v === "1.25" || v === "1,25")).toBe(true);
    expect(payVals).toContain("coffee");

    await expect(tabA.locator("body")).toHaveAttribute("data-wallet-ready", "false");
    await expect(tabA.locator("[data-lock-notice]")).toHaveText("Locked because you unlocked your wallet in another tab.");

    // Leaving Send clears sessionStorage intent.
    await tabB.locator('.full-nav [data-route="home"]').click();
    await expect(tabB).toHaveURL(/\/wallet\/dashboard$/);
    expect(await tabB.evaluate(() => sessionStorage.getItem("dusk_web_link_intent_v1"))).toBeNull();

    // Open Tab C on mixed/injected envelope (?route=confirm&link=garbage&to=...): refused, no prefill, Tab B auto-locked!
    const tabC = await context.newPage();
    const logsC = watchPageErrors(tabC);
    await tabC.goto(`${BASE_URL}dashboard/send?route=confirm&link=garbage&to=${encodeURIComponent(pubAccount)}`);
    await expect(tabC.locator("#unlock-password")).toBeVisible();
    expect(await tabC.evaluate(() => location.search)).toBe("");
    await unlockWallet(tabC, V1_FIXTURE.password);
    await expect(tabC.locator("#app")).toContainText(/can't be read/i);
    const badInputs = await tabC.evaluate(() => [...document.querySelectorAll("#app input")].map((el) => el.value));
    expect(badInputs).not.toContain(pubAccount);
    await expect(tabB.locator("body")).toHaveAttribute("data-wallet-ready", "false");

    // Wrong password in locked Tab B must NOT revoke unlocked owner Tab C!
    await tabB.locator("#unlock-password").fill("TotallyWrongPass!");
    await tabB.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(tabB.locator("#unlock-error")).toBeVisible();
    await tabC.waitForTimeout(350);
    await expect(tabC.locator("body")).toHaveAttribute("data-wallet-ready", "true");

    // Contacts CRUD + verify encrypted ciphertext at rest (no plaintext name or address in dusk_contacts_v2!).
    await tabC.locator('.full-nav [data-route="contacts"]').click();
    await tabC.getByRole("button", { name: /New contact/i }).click();
    const cFields = tabC.locator("#app input, #app textarea");
    await cFields.nth(0).fill("Alice SecretContact");
    await cFields.nth(1).fill(CONTACT_ADDR);
    await tabC.locator("#app button.btn-primary").first().click();
    await expect(tabC.locator("#app")).toContainText("Alice SecretContact");
    const rawContacts = await tabC.evaluate(() => localStorage.getItem("dusk_contacts_v2") || "");
    expect(rawContacts.length).toBeGreaterThan(40);
    expect(rawContacts).not.toContain("Alice SecretContact");
    expect(rawContacts).not.toContain(CONTACT_ADDR);

    // Synchronous pagehide lock & DOM scrub on Tab C without mutating WEB_SESSION!
    const sessionBeforeHide = await tabC.evaluate(() => localStorage.getItem("dusk_web_session_v1"));
    const hideResult = await tabC.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      return {
        walletReady: document.body.dataset.walletReady,
        appText: document.querySelector("#app")?.innerText?.trim() ?? "",
        accountChipCount: document.querySelectorAll("#header-actions .account-chip").length,
        sessionAfter: localStorage.getItem("dusk_web_session_v1"),
      };
    });
    expect(hideResult.walletReady).toBe("false");
    expect(hideResult.appText).toBe("");
    expect(hideResult.accountChipCount).toBe(0);
    expect(hideResult.sessionAfter).toBe(sessionBeforeHide);

    // Wait past 1s wrong-password unlock backoff, unlock Tab A -> Reset wallet -> all 3 tabs transition to Onboarding!
    await tabA.waitForTimeout(1500);
    await unlockWallet(tabA, V1_FIXTURE.password);
    await tabA.locator('#header-actions button[title="Settings"], #header-actions button[aria-label="Settings"]').first().click();
    await tabA.getByRole("button", { name: /Reset wallet/i }).click();
    await tabA.locator('#app input[type="password"]').fill(V1_FIXTURE.password);
    await tabA.getByRole("button", { name: /Reset/i }).last().click();
    await expect(tabA.getByText("Set up Dusk Wallet")).toBeVisible({ timeout: 30_000 });
    await expect(tabB.getByText("Set up Dusk Wallet")).toBeVisible({ timeout: 20_000 });
    await expect(tabC.getByText("Set up Dusk Wallet")).toBeVisible({ timeout: 20_000 });

    // Re-import in Tab A -> external localStorage.clear() from Tab B immediately locks & resets Tab A!
    await importWallet(tabA);
    await tabB.evaluate(() => localStorage.clear());
    await expect(tabA.locator("body")).toHaveAttribute("data-wallet-ready", "false");
    await expect(tabA.getByText("Set up Dusk Wallet")).toBeVisible({ timeout: 20_000 });

    assertCleanLogs("tabA", logsA);
    assertCleanLogs("tabB", logsB);
    assertCleanLogs("tabC", logsC);
  });

  test("real Moonlight send through UI + dropped /propagate nonce recovery against local mock RUES/GraphQL node", async ({ context }) => {
    const mock = await startMockRuskServer();
    try {
      const page = await context.newPage();
      const logs = watchPageErrors(page);
      await page.route(/nodes\.dusk\.network/, (r) => r.abort());

      // Seed custom local mock node settings BEFORE importing wallet.
      await page.goto(BASE_URL);
      await page.evaluate((nodeUrl) => {
        localStorage.clear();
        localStorage.setItem(
          "dusk_settings_v1",
          JSON.stringify({
            nodeUrl,
            proverUrl: nodeUrl,
            archiverUrl: nodeUrl,
            chainId: 2,
            nodeChains: { [nodeUrl]: 2 },
          })
        );
      }, mock.url);
      await page.reload();

      // Import wallet (selecting existing custom node or skipping default network override).
      await page.getByRole("button", { name: /Import wallet/i }).click();
      await expect(page.locator(".mnemonic-input input").first()).toBeVisible();
      const words = TEST_MNEMONIC.split(" ");
      for (let i = 0; i < words.length; i++) await page.locator(".mnemonic-input input").nth(i).fill(words[i]);
      for (const p of await page.locator('#app input[type="password"]').all()) await p.fill(TEST_PASS);
      // Keep custom local mock node URL after onboarding network pill click if needed.
      await page.locator("#app button.btn-primary:not([disabled])").first().click();
      await expect(page.locator("body")).toHaveAttribute("data-wallet-ready", "true", { timeout: 45_000 });

      // Ensure custom node URL is configured in Settings (onboarding may have left default or kept seeded).
      const activeNode = await page.evaluate(() => JSON.parse(localStorage.getItem("dusk_settings_v1") || "{}").nodeUrl);
      if (activeNode !== mock.url) {
        await page.evaluate((nodeUrl) => {
          const cur = JSON.parse(localStorage.getItem("dusk_settings_v1") || "{}");
          localStorage.setItem("dusk_settings_v1", JSON.stringify({ ...cur, nodeUrl, proverUrl: nodeUrl, archiverUrl: nodeUrl, chainId: 2, nodeChains: { ...(cur.nodeChains || {}), [nodeUrl]: 2 } }));
        }, mock.url);
        await page.reload();
        await unlockWallet(page);
      }

      // Dashboard should display the mock node's 10,000 DUSK public balance!
      await expect(page.locator("#app")).toContainText("10,000", { timeout: 30_000 });

      const submitPublicSend = async (amountDusk) => {
        await page.locator('.full-nav [data-route="send"]').click();
        await expect(page).toHaveURL(/\/wallet\/dashboard\/send$/);
        await page.getByLabel("To", { exact: true }).fill(CONTACT_ADDR);
        await page.getByLabel("Amount", { exact: true }).fill(amountDusk);
        await page.getByRole("button", { name: /Review/i }).click();
        const btn = page.getByRole("button", { name: new RegExp(`Send ${amountDusk} DUSK`, "i") });
        await expect(btn).toBeVisible();
        await page.waitForTimeout(600); // Clear anti-clickjacking screenShown guard on Review.
        await btn.click();
      };

      const readHandedOverByAmount = (luxAmount) =>
        page.evaluate((amt) => {
          const txs = Object.entries(JSON.parse(localStorage.getItem("dusk_txs_v1") || "{}"))
            .map(([hash, r]) => ({ hash, amount: String(r?.amount ?? ""), nonce: String(r?.nonce ?? "") }));
          const waiting = Object.values(JSON.parse(localStorage.getItem("dusk_waiting_sends_v1") || "{}"))
            .filter((r) => r?.hash)
            .map((r) => ({ hash: String(r.hash), amount: String(r?.lux ?? ""), nonce: String(r?.nonce ?? "") }));
          return [...txs, ...waiting].find((r) => r.amount === amt && r.hash) ?? null;
        }, luxAmount);

      // Send #1 (1 DUSK): drop /on/transactions/propagate -> unclear handover pinned at nonce "1".
      mock.state.dropPropagate = true;
      await submitPublicSend("1");
      await expect.poll(() => mock.state.droppedPropagates, { timeout: 30_000 }).toBeGreaterThan(0);
      await expect.poll(() => readHandedOverByAmount("1000000000"), { timeout: 30_000 }).toEqual(
        expect.objectContaining({ nonce: "1" })
      );
      const send1 = await readHandedOverByAmount("1000000000");
      expect(send1.hash).toBeTruthy();
      expect(mock.state.propagated).toHaveLength(0);
      expect(mock.state.nonce).toBe(0n);

      // Reload #1 with Send #1 reported LIVE in mempool while chain nonce is still 0:
      // unlock-time seedPendingMoonlightNonces MUST preserve nonce 1 so Send #2 chooses nonce "2"
      // (removing unlock-time seeding causes Send #2 to collide on nonce "1" and fail this assertion!).
      mock.state.mempoolTxs = [{ id: send1.hash }];
      const dropsBeforeSend2 = mock.state.droppedPropagates;
      await page.reload();
      await unlockWallet(page);
      await submitPublicSend("2");
      await expect.poll(() => mock.state.droppedPropagates, { timeout: 30_000 }).toBeGreaterThan(dropsBeforeSend2);
      await expect.poll(() => readHandedOverByAmount("2000000000"), { timeout: 30_000 }).toEqual(
        expect.objectContaining({ nonce: "2" })
      );
      expect(mock.state.propagated).toHaveLength(0);
      expect(mock.state.nonce).toBe(0n);

      // Reload #2 after BOTH dropped sends are evicted from mempool (chain nonce still 0):
      // settleUncertainNonce MUST walk down nonces 2 -> 1 -> free and propagate Send #3 (3 DUSK) at nonce "1"!
      mock.state.mempoolTxs = [];
      mock.state.dropPropagate = false;
      await page.reload();
      await unlockWallet(page);
      await submitPublicSend("3");

      await expect.poll(() => mock.state.propagated.length, { timeout: 30_000 }).toBe(1);
      await expect.poll(() => readHandedOverByAmount("3000000000"), { timeout: 15_000 }).toEqual(
        expect.objectContaining({ nonce: "1" })
      );

      // Navigate to Activity and verify Send #3 appears in the UI!
      await page.locator('.full-nav [data-route="activity"]').click();
      await expect(page).toHaveURL(/\/wallet\/dashboard\/transactions$/);
      await expect(page.locator("#app")).toContainText(/3\s*DUSK/i);

      assertCleanLogs("real-moonlight-send", logs);
    } finally {
      await mock.close();
    }
  });
});
