import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAccountNames, setAccountName, forgetAccountNames } from "./accountNames.js";
import { getWatchedAssets, watchToken, watchNft, unwatchToken, unwatchNft } from "./assetsStore.js";

beforeEach(() => {
  const values = new Map();
  vi.stubGlobal("localStorage", {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("serializes profile edits and wallet removal under the same storage key", async () => {
  await setAccountName("old", 0, "Old");
  await Promise.all([forgetAccountNames("old"), setAccountName("w", 0, "One"), setAccountName("w", 1, "Two")]);
  expect(await getAccountNames("w")).toEqual({ 0: "One", 1: "Two" });
  expect(await getAccountNames("old")).toEqual({});
});

it("retains concurrent token and NFT changes across wallets and networks", async () => {
  const a = ["w", "main", 0], b = ["other", "test", 1];
  const contractId = "0x" + "ab".repeat(32);
  await Promise.all([watchToken(...a, { contractId }), watchNft(...a, { contractId, tokenId: 7 }), watchToken(...b, { contractId })]);
  expect(await getWatchedAssets(...a)).toMatchObject({ tokens: [{ contractId }], nfts: [{ contractId, tokenId: "7" }] });
  await Promise.all([unwatchToken(...a, contractId), unwatchNft(...a, contractId, 7)]);
  expect(await getWatchedAssets(...a)).toEqual({ tokens: [], nfts: [] });
  expect(await getWatchedAssets(...b)).toMatchObject({ tokens: [{ contractId }], nfts: [] });
});
