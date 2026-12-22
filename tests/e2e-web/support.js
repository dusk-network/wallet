// Shared by the standalone web E2E specs: the wallet under test, its helpers, and a
// lightweight mock Rusk node (RUES session, account reads, propagate, GraphQL).
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import http from "node:http";
import { expect } from "@playwright/test";

// Standard BIP-39 test vector (never used for real funds).
export const TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
export const TEST_PASS = "TestPass123!";
export const ORIGIN = "http://127.0.0.1:4173";
export const BASE = "/wallet/";
export const BASE_URL = `${ORIGIN}${BASE}`;

export function encrypted(key, text, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(text), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString("base64"), data: data.toString("base64") };
}

export function sealLegacy(phrase, salt, version, password = TEST_PASS) {
  const key = pbkdf2Sync(password, salt, version ? 600000 : 10000, 32, "sha256");
  return { version, salt: salt.toString("base64"), ...encrypted(key, phrase) };
}

export function watchPageErrors(page) {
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

export function assertCleanLogs(label, logs) {
  expect(logs.cspViolations, `${label} CSP violations`).toEqual([]);
  expect(logs.pageErrors, `${label} uncaught page errors`).toEqual([]);
  expect(logs.localHttpErrors, `${label} local HTTP 4xx/5xx`).toEqual([]);
}

export async function importWallet(page, mnemonic = TEST_MNEMONIC, pass = TEST_PASS) {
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

export async function unlockWallet(page, pass = TEST_PASS) {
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

export async function startMockRuskServer({ port = 0, chainId = 2 } = {}) {
  const state = {
    chainId,
    nonce: 0n,
    balance: 10_000n * 1_000_000_000n,
    dropPropagate: false,
    droppedPropagates: 0,
    propagated: [],
    mempoolTxs: [],
    feeSummary: null,
    gasQueries: 0,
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

    if (pathname === "/on/node/fee-summary") {
      res.writeHead(state.feeSummary ? 200 : 501, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify(state.feeSummary));
      return;
    }
    if (pathname === "/graphql" && body.toString().includes("mempoolTxs")) {
      state.gasQueries += 1;
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { mempoolTxs: state.mempoolTxs.slice(0, 100) } }));
      return;
    }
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
      const mempoolTx = state.mempoolTxs.find(tx => tx.id === askedHash) ?? null;
      res.end(JSON.stringify({ tx: executed, mempoolTx, mempoolTxs: state.mempoolTxs.slice(0, 100) }));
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

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address();
  return {
    state,
    url: `http://127.0.0.1:${bound}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) {
          try { s.destroy(); } catch {}
        }
        server.close(resolve);
      }),
  };
}
