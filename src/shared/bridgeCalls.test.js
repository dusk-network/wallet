import { networks, routes } from "@dusk-network/networks";
import { duskEvmContracts } from "@dusk-network/protocols/duskevm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bridgeDepositRecipient, bridgeServiceLine, bridgeServiceRows, bridgeServiceTransfer, bridgeServiceWarnings, noBridgeRecipientText, weiToDusk } from "./bridgeCalls.js";
import { hexToBytes } from "./bytes.js";
import fixtures from "./fixtures/duskevm-bridge-calls.json";
import { noteChainId } from "./nodeNetwork.js";

// Every route pays out now: a test pauses the bridge's to see how the wallet says so.
const bridge = vi.hoisted(() => ({ paused: false }));
vi.mock("@dusk-network/networks", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    routeForAccount: (...args) => {
      const route = original.routeForAccount(...args);
      return route && bridge.paused ? { ...route, running: false } : route;
    },
  };
});
afterEach(() => {
  bridge.paused = false;
});

// "deposit-shoot" is byte for byte what the bridge sent the wallet on testnet.
const TESTNET = "https://testnet.nodes.dusk.network";
const MAINNET = "https://nodes.dusk.network";

describe("DuskEVM bridge calls", () => {
  it("names a deposit's DuskEVM recipient in any encoding a site sends its arguments in", () => {
    const { args, fnName, expected } = fixtures.calls.find((c) => c.name === "deposit-shoot");
    const tx = { nodeUrl: TESTNET, contractId: duskEvmContracts(2).bridge, fnName, amount: "0", deposit: expected.amountLux };
    const bytes = hexToBytes(args);
    for (const fnArgs of [args, args.slice(2), bytes, Array.from(bytes), `base64:${btoa(String.fromCharCode(...bytes))}`]) {
      expect(bridgeDepositRecipient({ ...tx, fnArgs })).toBe(expected.to);
    }
    expect(bridgeDepositRecipient({ ...tx, fnArgs: { bad: 1 } })).toBeUndefined();
  });

  it("turns DuskEVM's 18 decimals into DUSK", () => {
    expect(weiToDusk(1008000000000000000000n)).toEqual({ lux: 1008000000000n, text: "" });
    expect(weiToDusk(1n)).toEqual({ lux: null, text: "0.000000000000000001" });
    expect(weiToDusk(1500000000000000001n)).toEqual({ lux: null, text: "1.500000000000000001" });
  });
});

describe("the bridge's accounts for DUSK leaving Dusk", () => {
  // The networks' service routes, as their files in @dusk-network/networks have them.
  const service = (net) => routes(net).find((route) => route.kind === "service");
  const mainnet = service(networks.mainnet);
  const testnet = service(networks.testnet);
  const EVM = "0x" + "ab".repeat(20);
  // A figure exactly as written: not inside a longer number, not signed or bounded unless written so, and not followed by
  // more digits, letters or a decimal part (1 DUSK ≠ 11 or 21 DUSK, 0.000000001 ≠ 10.000000001).
  const exactly = (text) => new RegExp(`(?<![\\d.,+\\-−<>≤≥~])(?<![+\\-−<>≤≥~]\\s)${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\dA-Za-z]|[.,]\\d)`);
  // A line's part, by the word that says what it is: what's sent, the fee, or what arrives.
  const part = (line, word) => line.split(" · ").find((p) => word.test(p)) ?? "";
  // Every part that says what arrives: one, never a second that promises an amount.
  const arrivals = (line) => line.split(" · ").filter((p) => /arriv/i.test(p));

  it("are the networks' service routes: the account, the fee and the chain, both running", () => {
    expect([mainnet.feeLux, testnet.feeLux]).toEqual([1_000_000_000n, 100_000_000n]);
    expect([mainnet.running, testnet.running]).toEqual([true, true]);
    expect([mainnet.chain.name, testnet.chain.name]).toEqual(["BNB Smart Chain", "BSC test chain"]);
  });

  it("say the fee and what arrives, in one line", () => {
    const paid = bridgeServiceTransfer({ nodeUrl: MAINNET, to: mainnet.account, memo: EVM, amount: "2000000000" });
    expect(paid).toMatchObject({ chain: "BNB Smart Chain", network: "mainnet", recipientOk: true, running: true, sentLux: 2_000_000_000n, feeLux: 1_000_000_000n, arrivesLux: 1_000_000_000n });
    // The 1 DUSK fee and the 1 DUSK that arrives, each in its own part: the 2 DUSK sent is the amount the line sits under.
    expect(part(bridgeServiceLine(paid), /fee/i)).toMatch(exactly("1 DUSK"));
    expect(arrivals(bridgeServiceLine(paid))).toHaveLength(1);
    expect(part(bridgeServiceLine(paid), /arriv/i)).toMatch(exactly("1 DUSK"));
    // What's sent, first, so the fee reads as taken from it, never on top (Marek's and Sofía's, round 14).
    expect(bridgeServiceLine(paid)).toBe("You send 2 DUSK · Bridge fee 1 DUSK · Arrives: 1 DUSK");
    expect(bridgeServiceWarnings(paid)).toEqual([]);

    // The fee takes all of 1 DUSK, and more than that of less.
    for (const amount of ["1000000000", "999999999", undefined]) {
      const all = bridgeServiceTransfer({ nodeUrl: MAINNET, to: mainnet.account, memo: EVM, amount });
      expect(all.arrivesLux).toBe(0n);
      expect(bridgeServiceWarnings(all).map((w) => w.kind)).toEqual(["fee"]);
    }
    // What arrives, to the last lux.
    const lastLux = bridgeServiceLine(bridgeServiceTransfer({ nodeUrl: MAINNET, to: mainnet.account, memo: EVM, amount: "1000000001" }));
    expect(part(lastLux, /arriv/i)).toMatch(exactly("0.000000001 DUSK"));
    expect(part(lastLux, /fee/i)).toMatch(exactly("1 DUSK"));

    // Without an address there in the memo, nothing arrives, whatever the amount.
    for (const memo of [undefined, "", "Order 1042", EVM.replace(/[a-f]/, (c) => c.toUpperCase())]) {
      const line = bridgeServiceLine(bridgeServiceTransfer({ nodeUrl: MAINNET, to: mainnet.account, memo, amount: "2000000000" }));
      expect(line).toContain(noBridgeRecipientText("BNB Smart Chain"));
      expect(part(line, /fee/i)).toMatch(exactly("1 DUSK"));
      expect(arrivals(line)).toHaveLength(1);
      expect(part(line, /arriv/i)).not.toMatch(/\d/);
    }
  });

  it("say testnet's 0.1 DUSK fee and what arrives on its BSC test chain", () => {
    const paid = bridgeServiceTransfer({ nodeUrl: TESTNET, to: testnet.account, memo: EVM, amount: "5000000000" });
    expect(bridgeServiceWarnings(paid)).toEqual([]);
    expect(bridgeServiceLine(paid)).toBe("You send 5 DUSK · Bridge fee 0.1 DUSK · Arrives: 4.9 DUSK");
    expect(bridgeServiceRows(paid)).toEqual({ fee: "0.1 DUSK (taken from transfer)", receives: "4.9 DUSK on BSC test chain" });
  });

  it("say a paused route isn't running right now", () => {
    bridge.paused = true;
    const paid = bridgeServiceTransfer({ nodeUrl: TESTNET, to: testnet.account, memo: EVM, amount: "5000000000" });
    // Paused, calmly: nothing goes and nothing is charged.
    expect(bridgeServiceWarnings(paid)).toEqual([
      { kind: "off", title: "Bridge paused on BSC test chain", text: "Nothing will be sent or charged — your DUSK stays in your wallet. Try again later." },
    ]);
    expect(bridgeServiceRows(paid)).toEqual({ fee: "0.1 DUSK (taken from transfer)", receives: "Paused — nothing sent" });
    // The fee, and nothing that arrives there: no amount at all where it says what arrives.
    const line = bridgeServiceLine(paid);
    expect(part(line, /fee/i)).toMatch(exactly("0.1 DUSK"));
    // One part says what arrives: nothing, on its chain; none promises an amount.
    expect(arrivals(line)).toHaveLength(1);
    expect(part(line, /arriv/i)).toMatch(/nothing/i);
    expect(part(line, /arriv/i)).toMatch(/BSC test chain/);
    expect(arrivals(line).join(" ")).not.toMatch(/\d/);
    // Nor any other part but the fee and what's sent: no payout line at all.
    expect(line.split(" · ").filter((p) => !/fee|sent/i.test(p)).join(" · ")).not.toMatch(/\d/);
    // Another account, or another network's, is no bridge transfer.
    expect(bridgeServiceTransfer({ nodeUrl: TESTNET, to: mainnet.account, amount: "5000000000" })).toBeNull();
  });

  it("itemize the fee taken from the amount and what the recipient receives", () => {
    const rows = (amount, memo = EVM) => bridgeServiceRows(bridgeServiceTransfer({ nodeUrl: MAINNET, to: mainnet.account, memo, amount }));
    expect(rows("2500000000")).toEqual({ fee: "1 DUSK (taken from transfer)", receives: "1.5 DUSK on BNB Smart Chain" });
    expect(rows("1000000001").receives).toBe("0.000000001 DUSK on BNB Smart Chain");
    // The fee takes it all, or there's no address to pay: nothing arrives.
    for (const [amount, memo] of [["1000000000", EVM], ["999999999", EVM], ["2000000000", "Order 1042"]]) {
      expect(rows(amount, memo)).toEqual({ fee: "1 DUSK (taken from transfer)", receives: "0 DUSK" });
    }
  });

  it("are the node's network's, by the chain ID it gave, whatever its address", () => {
    const node = "https://rusk.example.org";
    expect(bridgeServiceTransfer({ nodeUrl: node, to: mainnet.account, memo: EVM, amount: "2000000000" })).toBeNull();
    noteChainId(node, 1);
    expect(bridgeServiceTransfer({ nodeUrl: node, to: mainnet.account, memo: EVM, amount: "2000000000" })).toMatchObject({
      chain: "BNB Smart Chain",
      arrivesLux: 1_000_000_000n,
    });
  });
});
