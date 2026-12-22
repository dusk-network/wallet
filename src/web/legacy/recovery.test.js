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
    { transactionHash: deposit, stage: "l2_pending" }, { transactionHash: done, stage: "completed" },
  ]);
  put("web-wallet-migrations:a", [{ hash: migration }, { hash: done, confirmed: true }, { hash: done, failed: true }]);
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
