import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeEvent, installFakeDom, typeInto, visibleText } from "../testing/fakeDom.js";

let dom;
let bar;
beforeEach(async () => {
  dom = installFakeDom();
  vi.resetModules();
  bar = await import("./CommandBar.js");
});
afterEach(() => vi.unstubAllGlobals());

const cmd = (group, label, extra = {}) => ({ id: `${group}:${label}`, group, label, run: vi.fn(), ...extra });
const ITEMS = () => [
  cmd("Actions", "Send", { keywords: "pay transfer" }),
  cmd("Actions", "Shield", { keywords: "convert private" }),
  cmd("Actions", "Unshield"),
  cmd("Go to", "Settings", { keywords: "appearance theme dark" }),
  cmd("Go to", "Staking"),
  cmd("Contacts", "Alice Smith", { hint: "Send to 26FCH7…927" }),
  cmd("Activity", "Sent to alice.dusk"),
  cmd("Activity", "Received"),
  cmd("Activity", "Staked"),
  cmd("Activity", "Unstaked"),
];

describe("filterCommands", () => {
  it("offers the actions and pages, a few contacts and the three newest activity rows with nothing typed", () => {
    expect(bar.filterCommands(ITEMS(), "  ").map((c) => c.label)).toEqual(["Send", "Shield", "Unshield", "Settings", "Staking", "Alice Smith", "Sent to alice.dusk", "Received", "Staked"]);
    // Joost's, round 14: twelve actions and pages left no room for the activity the field said it searched.
    const many = [...Array.from({ length: 12 }, (_, i) => cmd(i < 7 ? "Actions" : "Go to", `Thing ${i}`)), ...ITEMS().filter((c) => c.group === "Contacts" || c.group === "Activity")];
    const idle = bar.filterCommands(many, "");
    expect(idle.filter((c) => c.group === "Contacts").map((c) => c.label)).toEqual(["Alice Smith"]);
    expect(idle.filter((c) => c.group === "Activity").map((c) => c.label)).toEqual(["Sent to alice.dusk", "Received", "Staked"]);
  });

  it("keeps a place for the contacts and activity that match, however many actions do, one heading per group", () => {
    const many = [...Array.from({ length: 14 }, (_, i) => cmd("Actions", `Alpha ${i}`)), cmd("Contacts", "Alana"), cmd("Activity", "Sent to alana.dusk")];
    const found = bar.filterCommands(many, "al");
    expect(found).toHaveLength(12);
    expect(found.filter((c) => c.group !== "Actions").map((c) => c.label)).toEqual(["Alana", "Sent to alana.dusk"]);
    // Grouped: no group's heading shows twice.
    const groups = found.map((c) => c.group).filter((g, i, all) => g !== all[i - 1]);
    expect(groups).toEqual([...new Set(groups)]);
  });

  it("puts a name that starts with it first, then a word that does, a name that has it, then what else it's known by", () => {
    expect(bar.filterCommands(ITEMS(), "sta").map((c) => c.label)).toEqual(["Staking", "Staked", "Unstaked"]);
    expect(bar.filterCommands(ITEMS(), "shield").map((c) => c.label)).toEqual(["Shield", "Unshield"]);
    expect(bar.filterCommands(ITEMS(), "ALICE").map((c) => c.label)).toEqual(["Alice Smith", "Sent to alice.dusk"]);
    expect(bar.filterCommands(ITEMS(), "theme").map((c) => c.label)).toEqual(["Settings"]);
    expect(bar.filterCommands(ITEMS(), "26fch").map((c) => c.label)).toEqual(["Alice Smith"]);
    expect(bar.filterCommands(ITEMS(), "nothing like it")).toEqual([]);
  });

  it("drops anything that can't run, and keeps to the limit", () => {
    expect(bar.filterCommands([{ group: "Actions", label: "Send" }, null], "")).toEqual([]);
    expect(bar.filterCommands(ITEMS(), "e", { limit: 2 })).toHaveLength(2);
  });
});

describe("the command bar", () => {
  const key = (k, props = {}) => dom.document.dispatchEvent(fakeEvent("keydown", { key: k, ...props }));
  const input = () => dom.document.querySelector(".cmdbar-input");
  const options = () => dom.document.querySelectorAll(".cmdbar-item");
  const activeLabel = () => visibleText(dom.document.querySelector(".cmdbar-item.is-active .cmdbar-item__label"));

  it("opens as a search dialog over the page, its field in focus, and runs what Enter picks after the arrows move", () => {
    const items = ITEMS();
    const opener = dom.document.createElement("button");
    dom.document.body.appendChild(opener);
    bar.openCommandBar({ getItems: () => items, opener });

    const dialog = dom.document.querySelector('.cmdbar[role="dialog"]');
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dom.document.activeElement).toBe(input());
    expect(bar.isCommandBarOpen()).toBe(true);

    typeInto(input(), "sta");
    expect(options().map((o) => visibleText(o.querySelector(".cmdbar-item__label")))).toEqual(["Staking", "Staked", "Unstaked"]);
    expect(activeLabel()).toBe("Staking");
    key("ArrowDown");
    key("ArrowDown");
    expect(activeLabel()).toBe("Unstaked");
    expect(input().getAttribute("aria-activedescendant")).toBe(dom.document.querySelector(".cmdbar-item.is-active").id);
    key("ArrowDown");
    expect(activeLabel()).toBe("Staking");
    key("ArrowUp");
    expect(activeLabel()).toBe("Unstaked");

    key("Enter");
    expect(items.find((c) => c.label === "Unstaked").run).toHaveBeenCalledTimes(1);
    expect(items.filter((c) => c.label !== "Unstaked").every((c) => c.run.mock.calls.length === 0)).toBe(true);
    expect(bar.isCommandBarOpen()).toBe(false);
    expect(dom.document.querySelector(".cmdbar")).toBeNull();
  });

  it("says when nothing matches, and Enter then runs nothing", () => {
    const items = ITEMS();
    bar.openCommandBar({ getItems: () => items });
    typeInto(input(), "zzz");
    expect(options()).toHaveLength(0);
    expect(dom.document.querySelector(".cmdbar-empty").hidden).toBe(false);
    key("Enter");
    expect(items.every((c) => c.run.mock.calls.length === 0)).toBe(true);
    expect(bar.isCommandBarOpen()).toBe(true);
  });

  it("closes on Escape, giving the focus back, and runs nothing", () => {
    const items = ITEMS();
    const opener = dom.document.createElement("button");
    dom.document.body.appendChild(opener);
    bar.openCommandBar({ getItems: () => items, opener });
    key("Escape");
    expect(bar.isCommandBarOpen()).toBe(false);
    expect(dom.document.activeElement).toBe(opener);
    expect(items.every((c) => c.run.mock.calls.length === 0)).toBe(true);
    // Keys after it reach nothing of it.
    key("Enter");
    expect(items.every((c) => c.run.mock.calls.length === 0)).toBe(true);
  });

  it("opens with Ctrl K, ⌘K, or / outside a field, only while allowed, and Ctrl K again closes it", () => {
    let allowed = false;
    const open = vi.fn(() => bar.openCommandBar({ getItems: ITEMS }));
    bar.installCommandBarShortcut({ open, enabled: () => allowed, doc: dom.document });

    key("k", { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();

    allowed = true;
    key("k", { ctrlKey: true, shiftKey: true });
    key("k");
    const field = dom.document.createElement("input");
    dom.document.body.appendChild(field);
    dom.document.dispatchEvent(fakeEvent("keydown", { key: "/", target: field }));
    expect(open).not.toHaveBeenCalled();

    key("K", { metaKey: true });
    expect(bar.isCommandBarOpen()).toBe(true);
    key("k", { ctrlKey: true });
    expect(bar.isCommandBarOpen()).toBe(false);
    key("/");
    expect(bar.isCommandBarOpen()).toBe(true);
    expect(open).toHaveBeenCalledTimes(3);
  });
});
