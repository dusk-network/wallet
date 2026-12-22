import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { networks } from "@dusk-network/networks";
import { installPopupDom } from "../../ui/testing/fakeDom.js";
import { memoryStorage } from "../../shared/fixtures/memoryStorage.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { recoveryLinks } from "./recovery.js";

const put = (k, value) => localStorage.setItem(k, JSON.stringify(value));
const render = (nodeUrl = networks.testnet.urls.node, walletKey = "a") => {
  const box = document.createElement("div");
  box.append(...recoveryLinks({ nodeUrl, walletKey }));
  return box;
};
beforeEach(() => {
  installPopupDom();
  vi.stubGlobal("localStorage", memoryStorage());
  put(K.WEB_LEGACY_MIGRATION, { stage: "complete", migratedIds: ["a"], suffixes: { a: ":a" }, at: 1 });
});
afterEach(() => vi.unstubAllGlobals());

it("links each pending receipt on the matching bridge, with dismissals scoped to the wallet and set", async () => {
  const base = "https://bridge.testnet.dusk.network/";
  const hash = "0x" + "a".repeat(64), done = "0x" + "b".repeat(64);
  const deposit = "d".repeat(64), migration = "0x" + "c".repeat(64);
  put("dusk-evm:withdrawal-activity:v1:a", [
    { transactionHash: hash, stage: "ready_to_prove", chainId: 745 },
    { transactionHash: done, stage: "finalized" },
    { transactionHash: done, stage: "failed" },
  ]);
  localStorage.setItem("dusk-evm:last-withdrawal-tx-hash:a", done);
  put("dusk-evm:deposit-activity:v1:a", [
    { transactionHash: deposit, chainId: 745, stage: "l2_pending" }, { transactionHash: done, stage: "completed" },
  ]);
  put("web-wallet-migrations:a", [{ hash: migration, routeId: "bsc-to-dusk", confirmed: true }, { hash: done, routeId: "bsc-to-dusk", failed: true }]);
  const box = render();
  const links = box.querySelectorAll("a");
  expect(links.map(a => a.getAttribute("href"))).toEqual([
    base, ...[hash, deposit, migration].map(h => base + "#/transfer/" + h), base + "#/transfers",
  ]);
  for (const a of links) {
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.getAttribute("target")).toBe("_blank");
  }
  expect(render(networks.testnet.urls.node, "b").querySelector("section")).toBeNull();
  box.querySelector("button").click();
  await vi.waitFor(() => expect(render().querySelector("section")).toBeNull());
  localStorage.setItem("dusk-evm:last-withdrawal-tx-hash:a", "0x" + "e".repeat(64));
  expect(render().querySelector("section")).toBeTruthy();
});

it("offers the bridge on mainnet and hides it on devnet and local", () => {
  expect(render(networks.mainnet.urls.node).querySelector("a").getAttribute("href")).toBe("https://bridge.dusk.network/");
  expect(render(networks.devnet.urls.node).querySelector("a")).toBeNull();
  expect(render("http://127.0.0.1:8080").querySelector("a")).toBeNull();
});

it("scopes source confirmations, bridge activity and payments to enabled routes and nodes", () => {
  const eth = "0x" + "e".repeat(64), last = "0x" + "a".repeat(64), deposit = "d".repeat(64);
  put("web-wallet-migrations:a", [
    { routeId: "ethereum-to-dusk", hash: eth, confirmed: true },
    { routeId: "bsc-to-dusk", hash: "0x" + "f".repeat(64), failed: true },
    { hash: "0x" + "b".repeat(64) },
  ]);
  put("dusk-evm:deposit-activity:v1:a", [
    { transactionHash: deposit, chainId: 745 }, { transactionHash: "1".repeat(64) },
    { transactionHash: "2".repeat(64), chainId: null }, { transactionHash: "3".repeat(64), chainId: 1 },
  ]);
  localStorage.setItem("dusk-evm:last-withdrawal-tx-hash:a", last);
  const nets = [networks.mainnet, networks.testnet, networks.devnet];
  put(K.WEB_LEGACY_MIGRATION, {
    stage: "complete", migratedIds: ["a"], suffixes: { a: ":a" },
    legacyPendingSends: nets.map((net, i) => ({
      id: "a", nodeUrl: net.urls.node, hash: String(i).repeat(64), lux: "1", to: "Alice", sendId: String(i),
    })),
  });
  for (const [i, net] of nets.entries()) {
    const box = render(net.urls.node);
    const links = box.querySelectorAll("a").map(a => a.getAttribute("href"));
    expect(links.filter(l => l.includes("#/transfer/")).map(l => l.split("/").at(-1))).toEqual([[eth], [last, deposit], []][i]);
    expect(box.querySelectorAll(".muted").map(el => el.textContent)).toEqual([String(i).repeat(64)]);
  }
});

it("shows a landed payment as a dismissible Explorer notice without a retry", async () => {
  const hash = "a".repeat(64);
  put(K.WEB_LEGACY_MIGRATION, { stage: "complete", migratedIds: ["a"], legacyLandedSends: [{ id: "a", hash, landedAt: 1 }] });
  const box = render().querySelector("section");
  expect(box.textContent).toContain("landed on-chain");
  expect(box.querySelector("a").getAttribute("href")).toContain(hash);
  expect(box.querySelectorAll("button").map(b => b.textContent)).toEqual(["Dismiss"]);
  box.querySelector("button").click();
  await vi.waitFor(() => expect(render().querySelector("section")).toBeNull());
});

it("keeps incomplete upgrades visible after dismissing an optional import failure", async () => {
  put(K.WEB_LEGACY_MIGRATION, {
    stage: "complete", migratedIds: ["a"], unopenedIds: ["b"], invalidCount: 1, mismatchedIds: ["c"], skippedImports: ["sends"],
  });
  const box = render(undefined, "another");
  expect(box.textContent).toContain("3 previous wallets");
  expect(box.textContent).toContain("2 wallets couldn’t be read or verified");
  expect(box.textContent).toContain("Add wallet");
  expect(box.textContent).toContain("sends");
  box.querySelectorAll("button").find(b => b.textContent === "Dismiss").click();
  await vi.waitFor(() => expect(render().textContent).not.toContain("sends"));
  expect(render().textContent).toContain("Import remaining wallet");
});

it("scopes confirmed bsc-to-dusk migrations by official host origin and labels network on non-official hosts", () => {
  const bsc = "0x" + "c".repeat(64);
  put("web-wallet-migrations:a", [{ routeId: "bsc-to-dusk", hash: bsc, confirmed: true }]);

  // On official mainnet origin, show BSC migration on mainnet only — NOT when switched to testnet.
  vi.stubGlobal("location", { origin: "https://apps.dusk.network" });
  expect(render(networks.mainnet.urls.node).querySelectorAll("a").map(a => a.getAttribute("href"))).toContain(
    "https://bridge.dusk.network/#/transfer/" + bsc
  );
  expect(render(networks.testnet.urls.node).querySelectorAll("a").map(a => a.getAttribute("href"))).not.toContain(
    "https://bridge.testnet.dusk.network/#/transfer/" + bsc
  );

  // On non-official origin (localhost), qualify ambiguous bsc-to-dusk with selected network name.
  vi.stubGlobal("location", { origin: "http://127.0.0.1:4173" });
  const linkText = render(networks.testnet.urls.node).querySelectorAll("a").find(a => a.getAttribute("href")?.includes(bsc)).textContent;
  expect(linkText).toContain("Migration (testnet)");
});
