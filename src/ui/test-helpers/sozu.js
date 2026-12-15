import { accountToRawKey } from "@dusk-network/primitives";

import { ACCOUNT } from "./wallet.js";

// Testnet's Sozu, as Staking read it, and as it still is.
export const poolSnapshot = () => ({
  configured: true,
  networkKey: "testnet",
  contracts: { pool: "72".repeat(32), "staked-dusk": "5d".repeat(32) },
  publicBalance: { value: "1482938300000" },
  fees: { deposit: { numerator: "25", denominator: "10000" }, reward: { numerator: "10", denominator: "100" } },
  features: { maintenance: false, synchronization: false },
  pool: { totalStakeLux: "3071932000000", tokenTotalSupply: "1000000000000" },
  position: { poolBalanceLux: "0", stDuskBalanceLux: "0" },
});

// Pool event fields are little-endian u64s followed by a tagged account and padding.
export const u64 = (n) => Array.from({ length: 8 }, (_, i) => Number((BigInt(n) >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("");

// An account as an event holds it: a key's tag and its 193 bytes, which the reader checks are a key.
export const accountKey = (account = ACCOUNT) => `01${Array.from(accountToRawKey(account), (x) => x.toString(16).padStart(2, "0")).join("")}`;

// 100 DUSK deposited at a 0.25% fee. A different final stake changes the conversion rate.
export const depositEvent = (stake = 2_000_000_000_000n) => `${[100_000_000_000n, 250_000_000n, stake, 1_000_000_000_000n].map(u64).join("")}${accountKey()}${"00".repeat(6)}`;
