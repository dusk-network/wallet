import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { networks } from "@dusk-network/networks";

import { TX_KIND } from "../../../shared/constants.js";
import { rowOf, rowsOf } from "../../../shared/fixtures/rows.js";
import { installFakeDom, visibleText } from "../../testing/fakeDom.js";
import { amountText, describeTx, subText, txRowEl } from "./txRow.js";

// Amounts follow the browser's language: British English.
beforeAll(() => vi.stubGlobal("navigator", { language: "en-GB" }));
afterAll(() => vi.unstubAllGlobals());
const TESTNET = "https://testnet.nodes.dusk.network";

describe("what a row says", () => {
  // A record of the wallet's as Activity shows it, on the node it names.
  const describeRecord = (tx, ctx = {}) => {
    const nodeUrl = tx.nodeUrl ?? ctx.nodeUrl ?? TESTNET;
    return describeTx(rowOf(tx, { nodeUrl }), { ...ctx, nodeUrl });
  };

  it("names whom a token approval lets spend, and shows an allowance of 0 as a revoke", () => {
    const spender = "c".repeat(40);
    const contactName = (address) => (address === spender ? "Jan (flour)" : "");
    const token = { type: "DRC20", symbol: "TKN", decimals: 2, op: "approve", spender };
    // A grant, to the contact it is, by the spender's whole address; how much of which token.
    const approve = describeRecord({ kind: TX_KIND.CONTRACT_CALL, status: "executed", asset: { ...token, valueUnits: "1234" } }, { contactName });
    expect([approve.lead, approve.name, approve.address, subText(approve, "14:32"), amountText(approve.amount, false)]).toEqual([
      "Approved TKN for",
      "Jan (flour)",
      spender,
      "Approval · 14:32",
      "12.34 TKN",
    ]);
    // An allowance of 0 takes it back: a revoke, never a grant.
    const revoke = describeRecord({ kind: TX_KIND.CONTRACT_CALL, status: "executed", asset: { ...token, valueUnits: "0" } });
    expect([revoke.lead, revoke.name, revoke.address, revoke.isAddress, subText(revoke, "14:32"), amountText(revoke.amount, false)]).toEqual([
      "Revoked TKN for",
      "cccccc…cccccc",
      spender,
      true,
      "Revoke · 14:32",
      "0 TKN",
    ]);
    for (const said of [revoke.lead, subText(revoke, "14:32")]) expect(said).not.toMatch(/approv/i);
    // Without a spender on record, the token and what it allows.
    expect(describeRecord({ kind: TX_KIND.CONTRACT_CALL, status: "executed", asset: { ...token, spender: undefined, valueUnits: "0" } }).name).toBe("Revoke TKN");
  });
});

// Nandini's, Sam's and Sofía's, round 14: the ledger's Fee column said "—" for an Unstake and an Unstaked from
// Sozu, whose gas the account paid though its DUSK came back, so the ledger didn't foot to the balance; and a
// failed row's Amount column was blank.
describe("a desktop ledger row", () => {
  const POOL = networks.testnet.sozu.fallbacks.pool;
  const cells = (row) => {
    installFakeDom();
    const el = txRowEl(row, { state: {}, actions: {}, hidden: false, nodeUrl: TESTNET, contactName: () => "", when: () => "14:32", columns: "ledger" });
    return { name: visibleText(el.querySelector(".tx-name")), fee: visibleText(el.querySelector(".tx-cell--fee")), amount: el.querySelector(".tx-amount") };
  };

  it("shows the fee the account paid on what came back to it: an unstake, a Sozu unstake", () => {
    const [unstake, sozu, received] = ["b1", "b2", "b3"].map((b) => b.repeat(32));
    const rows = rowsOf({
      entries: [
        { hash: unstake, kind: "unstake", direction: "in", payer: true, value: "1000000000000", fee: "3500000", blockHeight: 4_687_003 },
        { hash: sozu, kind: "contract_call", contractId: POOL, counterparty: POOL, fnName: "sozu_unstake", direction: "in", payer: true, value: "30300000000", fee: "5000000", blockHeight: 4_687_002 },
        // A payment someone else sent: their fee, not this account's.
        { hash: received, kind: "transfer", direction: "in", payer: false, counterparty: "x".repeat(40), value: "1000000000", fee: "2000000", blockHeight: 4_687_001 },
      ],
    });
    const byHash = (hash) => rows.find((row) => row.hash === hash);
    expect(cells(byHash(unstake))).toMatchObject({ name: "Unstake", fee: "0.0035 DUSK" });
    expect(cells(byHash(sozu))).toMatchObject({ name: "Unstaked from Sozu", fee: "0.005 DUSK" });
    expect(cells(byHash(received)).fee).toBe("—");
  });

  it("keeps a failed row's Amount column filled: what it asked for, muted, or a muted dash where that isn't known", () => {
    const sent = rowOf({ hash: "c1".repeat(32), kind: TX_KIND.CONTRACT_CALL, contractId: POOL, fnName: "sozu_unstake", amount: "0", deposit: "0", status: "failed", feePaid: "5000000" });
    const stake = rowOf({ hash: "c2".repeat(32), kind: TX_KIND.STAKE, amount: "5000000000", status: "failed", feePaid: "5000000" });
    const failed = cells(stake);
    expect([visibleText(failed.amount), failed.amount.className, failed.fee]).toEqual(["5 DUSK", "tx-amount is-muted", "0.005 DUSK paid"]);
    const unknown = cells({ ...sent, value: 0n });
    expect([visibleText(unknown.amount), unknown.amount.className]).toEqual(["—", "tx-amount is-muted"]);
  });
});

// Sam's and Sofía's, round 14: a phone's and the popup's rows didn't say who can see them, as the desktop's do;
// Joost's and Priya's: Home's rail cut a failed row at "fee 0.05 D…".
describe("a row's line and visibility", () => {
  const draw = (row, columns) => {
    installFakeDom();
    return txRowEl(row, { state: {}, actions: {}, hidden: false, nodeUrl: TESTNET, contactName: () => "", when: () => "14:32", columns });
  };

  it("says Public or Shielded beside the amount on a phone and in the popup, and to a screen reader", () => {
    const [pub, shielded] = rowsOf({ entries: [{ hash: "d1".repeat(32), counterparty: "y".repeat(40), value: "1000000000", fee: "1000", blockHeight: 2 }] }).concat(
      rowOf({ hash: "d2".repeat(32), kind: TX_KIND.TRANSFER, privacy: "shielded", to: "z".repeat(40), amount: "1000000000", status: "executed" })
    );
    for (const [row, seen] of [[pub, "Public"], [shielded, "Shielded"]]) {
      const el = draw(row);
      expect(visibleText(el.querySelector(".tx-vis"))).toBe(seen);
      expect(visibleText(el.querySelector(".tx-sub"))).not.toMatch(/shielded/i);
      expect(el.querySelector(".tx-open").getAttribute("aria-label")).toContain(seen);
    }
  });

  it("says a failed row's fee whole in Home's rail, wrapping where it must", () => {
    const failed = rowOf({ hash: "d3".repeat(32), kind: TX_KIND.STAKE, amount: "5000000000", status: "failed", feePaid: "50000000" });
    const sub = draw(failed, "rail").querySelector(".tx-sub");
    expect(visibleText(sub)).toBe("Failed · fee 0.05 DUSK paid");
    expect(sub.className).toContain("tx-sub--wrap");
    // Elsewhere, the longer line, which says nothing was sent.
    expect(visibleText(draw(failed).querySelector(".tx-sub"))).toBe("Failed · nothing sent · fee 0.05 DUSK paid");
  });
});
