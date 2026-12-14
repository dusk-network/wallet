import { memoryStorage } from "./fixtures/memoryStorage.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAccountNames, setAccountName, forgetAccountNames } from "./accountNames.js";
import { getWatchedAssets, watchToken, watchNft, unwatchToken, unwatchNft } from "./assetsStore.js";

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  ["profile name", (wallet, index) => setAccountName(wallet, index, "Main")],
  ["asset", (wallet, index) => watchToken(wallet, "main", index, { contractId: "ab".repeat(32) })],
])("rejects missing wallet and invalid profile before writing a %s", async (_kind, write) => {
  await expect(write(null, 0)).rejects.toThrow("walletId is required");
  await expect(write("  ", 0)).rejects.toThrow("walletId is required");
  for (const index of [-1, NaN]) await expect(write("w", index)).rejects.toThrow("profileIndex must be a non-negative number");
  expect(localStorage.length).toBe(0);
});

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
