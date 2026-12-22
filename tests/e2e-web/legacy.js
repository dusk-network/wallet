import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { expect } from "@playwright/test";
import { bls12_381 } from "@noble/curves/bls12-381";
import { base58 } from "@scure/base";
import { mnemonicToSeedSync } from "@scure/bip39";
import { deriveBlsSecretKeyFromSeed } from "../../src/shared/blsDigest.js";
import { TEST_MNEMONIC, encrypted, sealLegacy, unlockWallet } from "./support.js";

export const OTHER = "legal winner thank year wave sausage worth useful legal winner thank yellow";
export const a = "a".repeat(32), b = "b".repeat(32);
export const withdrawal = "0x" + "1".repeat(64);
const dbName = "@dusk-network/kept-sends";
export const contact = "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";

// Independently of the browser's wallet-core WASM and WebCrypto.
function accounts(phrase) {
  const seed = mnemonicToSeedSync(phrase);
  return [0, 1].map(i => base58.encode(bls12_381.getPublicKeyForShortSignatures(deriveBlsSecretKeyFromSeed(seed, i))));
}

export const legacySnapshot = page => page.evaluate(() => Object.fromEntries(
  Object.entries(localStorage).filter(([k]) => /^(web-wallet-|dusk-evm:)/.test(k))
));

const landed = "c".repeat(64);

export async function seedLegacyWallets(page) {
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
    ["web-wallet-sent-after-dont-send:" + a]: { [landed]: at },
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
  return { mine, other };
}

export async function dismissLandedPayment(page) {
  const notice = page.locator(".home-waiting").filter({ hasText: "landed on-chain" });
  await expect(notice).toContainText(landed);
  await expect(notice.getByRole("link", { name: /Check on Explorer/ })).toHaveAttribute(
    "href", "https://explorer.testnet.dusk.network/transactions/transaction/?id=" + landed
  );
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await unlockWallet(page);
  await expect(page.getByText("Check this payment before sending again")).toBeVisible();
  await expect(notice).toHaveCount(0);
}
