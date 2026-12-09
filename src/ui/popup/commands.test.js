import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TX_KIND } from "../../shared/constants.js";
import { installFakeDom } from "../testing/fakeDom.js";

const rows = vi.hoisted(() => ({ list: [] }));
vi.mock("./activity.js", () => ({ activityRows: () => rows.list }));

import { walletCommands } from "./commands.js";
import { filterCommands } from "../components/CommandBar.js";

const ADDR = "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927";
const OV = { isUnlocked: true, accounts: [ADDR], selectedAccountIndex: 0, nodeUrl: "https://testnet.nodes.dusk.network" };

beforeEach(() => {
  installFakeDom();
  rows.list = [];
});
afterEach(() => vi.unstubAllGlobals());

// Runs the one command `query` finds first, as Enter would, saying where it went and what it readied.
function runFirst(query, { ov = OV, state = {}, copy = vi.fn(async () => true) } = {}) {
  const went = [];
  const go = (route, setup) => {
    setup?.();
    went.push(route);
  };
  const openSettings = vi.fn();
  const showToast = vi.fn();
  const items = walletCommands(ov, { state, go, openSettings, copy, showToast, now: Date.now() });
  const [first] = filterCommands(items, query);
  const ran = first?.run();
  return { first, went, state, openSettings, copy, showToast, ran, items };
}

describe("walletCommands", () => {
  it("offers nothing while the wallet is locked", () => {
    expect(walletCommands({ isUnlocked: false }, { state: {}, go: vi.fn() })).toEqual([]);
  });

  it("goes to each action and page, Shield and Unshield readied as such", () => {
    expect(runFirst("send").went).toEqual(["send"]);
    expect(runFirst("receive").went).toEqual(["receive"]);
    const shield = runFirst("shield");
    expect([shield.went, shield.state.draft.kind]).toEqual([["convert"], TX_KIND.SHIELD]);
    const unshield = runFirst("unshield");
    expect([unshield.went, unshield.state.draft.kind]).toEqual([["convert"], TX_KIND.UNSHIELD]);
    // Each by its own icon: Unshield isn't Shield's (Sam's, round 14).
    expect([shield.first.icon, unshield.first.icon]).toEqual(["shield", "unshield"]);
    expect(runFirst("staking").went).toEqual(["stake"]);
    expect(runFirst("contacts").went).toEqual(["contacts"]);
    expect(runFirst("add token").went).toEqual(["asset_add_token"]);
    const settings = runFirst("dark");
    expect([settings.first.label, settings.went, settings.openSettings.mock.calls.length]).toEqual(["Settings", [], 1]);
  });

  it("sends to a contact found by name or address", () => {
    const state = { addressBook: { loaded: true, items: [{ name: "Alice", address: ADDR }] } };
    const byName = runFirst("alice", { state });
    expect([byName.first.group, byName.went, byName.state.draft.to]).toEqual(["Contacts", ["send"], ADDR]);
    expect(runFirst("26FCH7", { state: { ...state } }).first.label).toBe("Alice");
  });

  it("opens the newest activity's details, found by its memo or hash", () => {
    rows.list = [{ hash: "ab12cd", direction: "in", value: 5_000_000_000n, memo: "rent march", counterparty: ADDR, ts: Date.now() }];
    const found = runFirst("rent");
    expect(found.first.group).toBe("Activity");
    expect(found.went).toEqual(["tx"]);
    // Back goes where the bar was opened: Home here.
    expect([found.state.txDetailHash, found.state.txDetailFrom]).toEqual(["ab12cd", "home"]);
    expect(runFirst("ab12cd").first.id).toBe("tx:ab12cd");
    for (const route of ["activity", "contacts", "home"]) expect(runFirst("rent", { state: { route } }).state.txDetailFrom).toBe(route);
    expect(runFirst("rent", { state: { route: "stake" } }).state.txDetailFrom).toBe("home");
  });

  // Round 3: a payment between two of the wallet's profiles showed as u3mU4b…6s879K, not as Activity names it.
  it("names one of the wallet's own profiles in the activity it lists, and finds it by that name", () => {
    const OTHER = "21n5ncyuJkRr9JRoxvWRLMcqcWxmVSSLdefDMTwQeNyZZikU5dcXuawf9kNuG1CxFvz32oBM965PQ2PCcWrwX8YX9a7fqaaQ6fabDhxW5mveEyAt4LgdY3KLH9iKtSfMMLNz";
    rows.list = [{ hash: "ef34ab", direction: "out", kind: TX_KIND.TRANSFER, value: 1_000_000_000n, counterparty: OTHER, ts: Date.now() }];
    const ov = { ...OV, accounts: [ADDR, OTHER] };
    const found = runFirst("profile 2", { ov });
    expect(found.first?.id).toBe("tx:ef34ab");
    expect(found.first.label).toContain("Profile 2");
    expect(found.first.label).not.toContain(OTHER.slice(0, 6));
  });

  it("copies this profile's public address, and says so", async () => {
    const two = { ...OV, accounts: ["other", ADDR], selectedAccountIndex: 1 };
    const copied = runFirst("copy my address", { ov: two });
    await copied.ran;
    expect([copied.first.id, copied.went]).toEqual(["copy-address", []]);
    expect(copied.copy).toHaveBeenCalledWith(ADDR);
    expect(copied.showToast).toHaveBeenCalledWith("Address copied");
    const failed = runFirst("copy my address", { copy: vi.fn(async () => false) });
    await failed.ran;
    expect(failed.showToast).toHaveBeenCalledWith("Couldn't copy the address");
  });

  it("offers Unstake only where the profile holds a stake, natively or with Sozu, to Staking's overview", () => {
    const ids = (ov) => runFirst("", { ov }).items.map((c) => c.id);
    expect(ids(OV)).not.toContain("unstake");
    expect(ids({ ...OV, staked: { lux: "0", native: "0", sozu: "0" } })).not.toContain("unstake");
    for (const staked of [{ lux: "5", native: "5", sozu: "0" }, { lux: "7", native: "0", sozu: "7" }]) {
      const state = { staking: { screen: "liquid" } };
      const unstake = runFirst("unstake", { ov: { ...OV, staked }, state });
      expect([unstake.first.id, unstake.went, state.staking.screen]).toEqual(["unstake", ["stake"], "overview"]);
    }
  });
});
