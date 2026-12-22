import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { test, expect } from "@playwright/test";
import { bls12_381 } from "@noble/curves/bls12-381";
import { base58 } from "@scure/base";
import { BLS_SIGN_DST } from "@dusk/typed-data/bls";

import { BASE_URL, ORIGIN, TEST_MNEMONIC, TEST_PASS, sealLegacy, assertCleanLogs, importWallet, startMockRuskServer, unlockWallet, watchPageErrors } from "./support.js";

// A cross-origin dApp (http://localhost:<port>, another site than the wallet's
// 127.0.0.1) talking `dusk.connect.popup` v1 to the web wallet's `/connect.html`
// by hand, so the test drives PING/PONG, REQ.expected and concurrency itself.
const CONNECT_URL = `${BASE_URL}connect.html`;
// The Local preset's node: switching the wallet to `dusk:0` lands on this mock.
const LOCAL_NODE_PORT = 8080;
const RECIPIENT =
  "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";

const DAPP_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Test dApp</title></head>
<body><button id="open" type="button">Connect wallet</button>
<script>
const WALLET = ${JSON.stringify(CONNECT_URL)};
const WALLET_ORIGIN = new URL(WALLET).origin;
const HEADER = { protocol: "dusk.connect.popup", v: 1 };
const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const clients = [];
window.addEventListener("message", (e) => {
  const c = clients.find((x) => x.popup && e.source === x.popup);
  if (!c || e.origin !== WALLET_ORIGIN || typeof e.data !== "string") return;
  let m;
  try { m = JSON.parse(e.data); } catch { return; }
  if (m.protocol !== HEADER.protocol || m.v !== 1) return;
  if (m.type === "READY") { c.boot = m.boot; c.readyWaiters.splice(0).forEach((f) => f(m.boot)); return; }
  if (m.boot !== c.boot || m.sessionId !== c.sessionId) return;
  c.seen.push(m.type);
  if (m.type === "PING") {
    c.pings += 1;
    if (c.pong && c.inflight === m.requestId) {
      c.popup.postMessage(JSON.stringify({ ...HEADER, type: "PONG", boot: c.boot, sessionId: c.sessionId, requestId: m.requestId, nonce: m.nonce }), WALLET_ORIGIN);
    }
    return;
  }
  if (m.type === "RES") {
    const w = c.waiters.get(m.requestId);
    if (w) { c.waiters.delete(m.requestId); c.inflight = null; w(m); }
    return;
  }
  if (m.type === "CLOSE") c.closes.push(m.reason ?? "");
});
window.dapp = {
  open() {
    const c = { popup: null, boot: null, sessionId: hex(), inflight: null, pong: true, pings: 0, seen: [], closes: [], waiters: new Map(), readyWaiters: [] };
    clients.push(c);
    c.popup = window.open(WALLET, "_blank", "popup,width=440,height=680");
    return clients.length - 1;
  },
  ready(i) {
    const c = clients[i];
    return c.boot ? Promise.resolve(c.boot) : new Promise((r) => c.readyWaiters.push(r));
  },
  request(i, method, params, { expected, requestId = hex() } = {}) {
    const c = clients[i];
    c.inflight = requestId;
    return new Promise((resolve) => {
      c.waiters.set(requestId, resolve);
      const msg = { ...HEADER, type: "REQ", boot: c.boot, sessionId: c.sessionId, requestId, method };
      if (params !== undefined) msg.params = params;
      if (expected !== undefined) msg.expected = expected;
      c.popup.postMessage(JSON.stringify(msg), WALLET_ORIGIN);
    });
  },
  info(i) {
    const c = clients[i];
    return { closed: !c.popup || c.popup.closed, pings: c.pings, seen: c.seen, closes: c.closes };
  },
};
document.getElementById("open").onclick = () => window.dapp.open();
</script></body></html>`;

async function startDappServer() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url || "/", "http://localhost").pathname;
    if (path === "/" || path === "/coop") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        // `/coop`: an app whose COOP severs window.opener for every popup it opens.
        ...(path === "/coop" ? { "Cross-Origin-Opener-Policy": "same-origin" } : {}),
      });
      res.end(DAPP_PAGE);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  // Dual-stack, so `localhost` reaches it over IPv4 or IPv6.
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return { url: `http://localhost:${port}`, origin: `http://localhost:${port}`, close: () => new Promise((r) => server.close(r)) };
}

const approve = async (popup, name) => {
  const btn = name ? popup.getByRole("button", { name, exact: true }) : popup.locator("#approval-actions .btn-primary");
  await expect(btn).toBeEnabled();
  // The approval ignores clicks for a moment once it shows (clickGuard.js).
  await popup.waitForTimeout(700);
  await btn.click();
};

const noButtons = async (popup) => {
  await expect(popup.locator("button")).toHaveCount(0);
};

test.describe("web wallet connect popup (dusk.connect.popup v1)", () => {
  test("serves connect.html without COOP and every other route with COOP same-origin", async ({ request }) => {
    const main = await request.get(BASE_URL);
    expect(main.headers()["cross-origin-opener-policy"]).toBe("same-origin");

    const res = await request.get(CONNECT_URL);
    expect(res.status()).toBe(200);
    const h = res.headers();
    expect(h["cross-origin-opener-policy"]).toBeUndefined();
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["referrer-policy"]).toBe("no-referrer");
    expect(h["origin-agent-cluster"]).toBe("?1");
    expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(h["content-security-policy"]).toContain("script-src 'self' 'wasm-unsafe-eval'");

    for (const bad of [`${CONNECT_URL}?x=1`, `${CONNECT_URL}/`, `${ORIGIN}/wallet/%63onnect.html`, `${ORIGIN}/connect.html`]) {
      const r = await request.get(bad);
      expect(r.status(), bad).toBe(404);
      expect(r.headers()["cross-origin-opener-policy"], bad).toBe("same-origin");
    }
  });

  test("dead-ends with no buttons when opened directly or by an app whose COOP severs the opener", async ({ context }) => {
    const dappServer = await startDappServer();
    try {
      const direct = await context.newPage();
      const logs = watchPageErrors(direct);
      const scripts = [];
      direct.on("request", req => { if (req.resourceType() === "script") scripts.push(req.url()); });
      await direct.goto(CONNECT_URL);
      await expect(direct.getByText("Could not connect to the requesting app — you can close this window")).toBeVisible();
      await noButtons(direct);
      expect(scripts.some(url => /\/chunks\/(app|bip39-english|jsQR)-/.test(url))).toBe(false);
      assertCleanLogs("connect-direct", logs);

      const dapp = await context.newPage();
      await dapp.goto(`${dappServer.url}/coop`);
      const [severed] = await Promise.all([context.waitForEvent("page"), dapp.click("#open")]);
      await expect(severed.getByText("Could not connect to the requesting app — you can close this window")).toBeVisible();
      await noButtons(severed);
    } finally {
      await dappServer.close();
    }
  });

  test("an unmigrated wallet directs a connection to the wallet without asking for a password", async ({ context, page }) => {
    const server = await startDappServer();
    try {
      await context.route(/nodes\.dusk\.network/, r => r.abort());
      await page.goto(BASE_URL);
      await page.evaluate(v => localStorage.setItem("web-wallet-login", JSON.stringify(v)), sealLegacy(TEST_MNEMONIC, randomBytes(32)));
      const dapp = await context.newPage();
      await dapp.goto(server.url);
      const [popup] = await Promise.all([context.waitForEvent("page"), dapp.click("#open")]);
      await dapp.evaluate(() => window.dapp.ready(0));
      const answer = dapp.evaluate(() => window.dapp.request(0, "dusk_requestProfiles"));
      await expect(popup.getByText("Upgrade your wallet first")).toBeVisible();
      await expect(popup.getByRole("link", { name: "Open Dusk Wallet" })).toHaveAttribute("href", BASE_URL);
      await expect(popup.locator('input[type="password"]')).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem("dusk_vault_v2"))).toBeNull();
      await page.reload();
      await unlockWallet(page);
      await expect(popup.getByText("Your wallet is ready")).toBeVisible();
      await expect(popup.getByText("Close this window and try again on this site.")).toBeVisible();
      await expect(popup.locator('input[type="password"]')).toHaveCount(0);
      await popup.getByRole("button", { name: "Close", exact: true }).click();
      expect((await answer).error.code).toBe(4001);
    } finally {
      await server.close();
    }
  });

  test("full cross-origin flow: neutral screen, connect, Settings, switch + send with PING/PONG, sign, expected, concurrency, disconnect", async ({ context }) => {
    test.setTimeout(300_000);
    const mock = await startMockRuskServer({ port: LOCAL_NODE_PORT, chainId: 0 });
    const dappServer = await startDappServer();
    try {
      await context.route(/nodes\.dusk\.network/, (r) => r.abort());
      const wallet = await context.newPage();
      const walletLogs = watchPageErrors(wallet);
      await wallet.goto(BASE_URL);
      await importWallet(wallet);

      const dapp = await context.newPage();
      await dapp.goto(dappServer.url);
      const req = (i, method, params, opts) => dapp.evaluate(([i, method, params, opts]) => window.dapp.request(i, method, params, opts), [i, method, params, opts]);
      const info = (i) => dapp.evaluate((i) => window.dapp.info(i), i);
      let next = 0;
      const open = async () => {
        const [popup] = await Promise.all([context.waitForEvent("page"), dapp.click("#open")]);
        const i = next++;
        await dapp.evaluate((i) => window.dapp.ready(i), i);
        return { popup, i };
      };

      // 1. A site that isn't connected asks to send: the neutral screen, no password
      //    field, and 4001 only once the person closes it.
      {
        const { popup, i } = await open();
        const res = req(i, "dusk_sendTransaction", { kind: "transfer", privacy: "public", to: RECIPIENT, amount: "1000000000" });
        await expect(popup.getByText("This site isn't connected to Dusk Wallet")).toBeVisible();
        await expect(popup.locator('input[type="password"]')).toHaveCount(0);
        await popup.getByRole("button", { name: "Close", exact: true }).click();
        const r = await res;
        expect(r.ok).toBe(false);
        expect(r.error.code).toBe(4001);
        await expect.poll(async () => (await info(i)).closed).toBe(true);
      }

      // 2. Connect, switch to the Local network (the mock), and send — one window,
      //    kept open between steps, closing after the send.
      let profile;
      let txHash;
      {
        const { popup, i } = await open();
        const logs = watchPageErrors(popup);
        const connect = req(i, "dusk_requestProfiles");
        await popup.locator("#approval-password").fill(TEST_PASS);
        await popup.getByRole("button", { name: "Unlock", exact: true }).click();
        // Too small a window to review in holds Approve, and says so.
        const connectBtn = popup.getByRole("button", { name: "Connect", exact: true });
        await expect(connectBtn).toBeVisible();
        await popup.setViewportSize({ width: 300, height: 400 });
        await expect(popup.getByText("Enlarge this window to at least 320×440 to review.")).toBeVisible();
        await expect(connectBtn).toBeDisabled();
        await popup.setViewportSize({ width: 440, height: 680 });
        await approve(popup, "Connect");
        const r = await connect;
        expect(r.ok).toBe(true);
        expect(r.result).toHaveLength(1);
        profile = r.result[0];
        expect(profile.account).toMatch(/^[1-9A-HJ-NP-Za-km-z]{60,}$/);
        expect(r.state).toMatchObject({ authorized: true, chainId: "dusk:1", profiles: [expect.objectContaining({ account: profile.account })] });
        await expect(popup.getByText("Connected — returning to app")).toBeVisible();

        const sw = req(i, "dusk_switchNetwork", { chainId: "dusk:0" });
        await approve(popup);
        const s = await sw;
        expect(s.ok).toBe(true);
        expect(s.state).toMatchObject({ authorized: true, chainId: "dusk:0" });

        const requestId = "send-1";
        const send = req(i, "dusk_sendTransaction", { kind: "transfer", privacy: "public", to: RECIPIENT, amount: "1000000000" }, {
          requestId,
          // What the SDK pins on every send: the chain and profile it last saw.
          expected: { chainId: "dusk:0", account: profile.account },
        });
        await approve(popup);
        const t = await send;
        expect(t.ok, JSON.stringify(t.error)).toBe(true);
        txHash = t.result.hash;
        expect(txHash).toMatch(/^[0-9a-f]{64}$/);
        expect((await info(i)).pings).toBe(1);
        await expect.poll(() => mock.state.propagated.length, { timeout: 30_000 }).toBe(1);
        await expect.poll(async () => (await info(i)).closed, { timeout: 10_000 }).toBe(true);
        assertCleanLogs("connect-popup", logs);

        // The receipt and the Activity entry name the request and the site.
        const stored = await wallet.evaluate((hash) => ({
          tx: JSON.parse(localStorage.getItem("dusk_txs_v1") || "{}")[hash] ?? null,
          receipts: JSON.parse(localStorage.getItem("dusk_web_connect_receipts_v1") || "null"),
        }), txHash);
        expect(stored.tx).toMatchObject({ connectRequestId: requestId, siteOrigin: dappServer.origin });
        expect(stored.receipts.entries).toHaveLength(1);
        const [, , origin, method, id] = JSON.parse(stored.receipts.entries[0].k);
        expect([origin, method, id]).toEqual([dappServer.origin, "dusk_sendTransaction", requestId]);
        expect(stored.receipts.entries[0].r).toMatchObject({ hash: txHash });
      }

      // 3. The wallet tab (locked when the window took the session) lists the site.
      await wallet.bringToFront();
      await wallet.reload();
      await unlockWallet(wallet);
      await wallet.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(wallet.locator(".settings-sites")).toContainText(new URL(dappServer.origin).host);

      // 4. REQ.expected for another chain fails closed before anything is asked (4900 context_changed).
      {
        const { i } = await open();
        const r = await req(i, "dusk_signMessage", { message: "0x68656c6c6f" }, { expected: { chainId: "dusk:2" } });
        expect(r.ok).toBe(false);
        expect(r.error).toMatchObject({ code: 4900, data: { reason: "context_changed", sent: false } });
        expect((await info(i)).pings).toBe(0);
        await expect.poll(async () => (await info(i)).closed, { timeout: 10_000 }).toBe(true);
      }

      // 5. A second window from the same site while one waits for approval: -32002.
      //    Then the first signs; the result is bound to this site, chain and profile.
      {
        const { popup, i } = await open();
        const message = "0x68656c6c6f";
        const sign = req(i, "dusk_signMessage", { message });
        await expect(popup.locator("#approval-password")).toBeVisible();

        const second = await open();
        const busy = await req(second.i, "dusk_signMessage", { message });
        expect(busy.ok).toBe(false);
        expect(busy.error.code).toBe(-32002);

        await popup.locator("#approval-password").fill(TEST_PASS);
        await popup.getByRole("button", { name: "Unlock", exact: true }).click();
        await approve(popup, "Sign");
        const r = await sign;
        expect(r.ok, JSON.stringify(r.error)).toBe(true);
        expect(r.result).toMatchObject({
          account: profile.account,
          origin: dappServer.origin,
          chainId: "dusk:0",
          messageHash: `0x${createHash("sha256").update(Buffer.from("hello")).digest("hex")}`,
          messageLen: 5,
        });
        // The signature verifies under the connected profile's key over the payload
        // it returned, and that payload carries this site's memo.
        expect(r.result.signature).toMatch(/^0x[0-9a-f]{96}$/);
        const hexBytes = (h) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
        const payload = hexBytes(r.result.payload);
        expect(Buffer.from(payload).toString("utf8")).toContain(`Origin: ${dappServer.origin}`);
        expect(bls12_381.verifyShortSignature(hexBytes(r.result.signature), payload, base58.decode(profile.account), { DST: BLS_SIGN_DST })).toBe(true);
        payload[payload.length - 1] ^= 1;
        expect(bls12_381.verifyShortSignature(hexBytes(r.result.signature), payload, base58.decode(profile.account), { DST: BLS_SIGN_DST })).toBe(false);
        expect((await info(i)).pings).toBe(1);
        await expect.poll(async () => (await info(i)).closed, { timeout: 10_000 }).toBe(true);
      }

      // 6. The site disconnects itself: authorized false, and its permission is gone.
      {
        const { i } = await open();
        const r = await req(i, "dusk_disconnect");
        expect(r.ok).toBe(true);
        expect(r.state).toEqual({ authorized: false, profiles: [] });
        const perms = await wallet.evaluate(() => localStorage.getItem("dusk_permissions_v2") || "");
        expect(perms).not.toContain(new URL(dappServer.origin).host);
      }

      assertCleanLogs("wallet-tab", walletLogs);
    } finally {
      await dappServer.close();
      await mock.close();
    }
  });
});
