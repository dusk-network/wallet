import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { THEME_STORAGE_KEY, resolveTheme } from "../../shared/theme.js";

// A page as theme.js and theme-init.js see it: <html>, storage and the system's choice.
function fakePage({ kept = null, dark = false } = {}) {
  const attrs = new Map();
  const store = new Map(kept === null ? [] : [[THEME_STORAGE_KEY, kept]]);
  const mqListeners = [];
  const winListeners = {};
  const mq = { matches: dark, addEventListener: (_t, fn) => mqListeners.push(fn) };
  const doc = {
    documentElement: { getAttribute: (k) => attrs.get(k) ?? null, setAttribute: (k, v) => attrs.set(k, String(v)) },
  };
  const win = {
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    matchMedia: () => mq,
    addEventListener: (type, fn) => (winListeners[type] ??= []).push(fn),
  };
  return {
    doc,
    win,
    look: () => attrs.get("data-theme"),
    pref: () => attrs.get("data-theme-pref"),
    kept: () => store.get(THEME_STORAGE_KEY) ?? null,
    systemTurns: (on) => ((mq.matches = on), mqListeners.forEach((fn) => fn())),
    otherPageKeeps: (value) => (winListeners.storage ?? []).forEach((fn) => fn({ key: THEME_STORAGE_KEY, newValue: value })),
  };
}

const runInit = (page) =>
  runInNewContext(readFileSync(new URL("../../../public/theme-init.js", import.meta.url), "utf8"), {
    window: page.win,
    document: page.doc,
    Boolean,
  });

let theme;
beforeEach(async () => {
  vi.resetModules();
  theme = await import("./theme.js");
});

describe("Appearance", () => {
  it("comes to Light or Dark, System as the system prefers", () => {
    expect([resolveTheme("light", true), resolveTheme("dark", false), resolveTheme("system", true), resolveTheme("system", false), resolveTheme("x", true)]).toEqual([
      "light",
      "dark",
      "dark",
      "light",
      "dark",
    ]);
  });

  it("paints before the page does as the wallet then shows it, for each kept choice", () => {
    for (const kept of [null, "system", "light", "dark", "garbage"]) {
      for (const dark of [false, true]) {
        const early = fakePage({ kept, dark });
        runInit(early);
        const later = fakePage({ kept, dark });
        theme.installTheme({ doc: later.doc, win: later.win });
        expect([early.look(), early.pref()]).toEqual([later.look(), later.pref()]);
      }
    }
  });

  it("shows a pick at once and keeps it for the next page", () => {
    const page = fakePage({ dark: true });
    expect(theme.applyTheme("light", { doc: page.doc, win: page.win })).toBe("light");
    expect([page.look(), page.pref(), page.kept()]).toEqual(["light", "light", "light"]);

    // The next page paints Light, though the system says dark.
    const next = fakePage({ kept: page.kept(), dark: true });
    runInit(next);
    expect(next.look()).toBe("light");
  });

  it("follows the system only while it's System, and another page's pick", () => {
    const page = fakePage({ kept: "system", dark: false });
    theme.installTheme({ doc: page.doc, win: page.win });
    expect(page.look()).toBe("light");
    page.systemTurns(true);
    expect(page.look()).toBe("dark");

    page.otherPageKeeps("light");
    expect([page.look(), page.pref()]).toEqual(["light", "light"]);
    page.systemTurns(false);
    page.systemTurns(true);
    expect(page.look()).toBe("light");
  });

  it("takes Settings' saved choice over this device's mirror", () => {
    const page = fakePage({ kept: "dark" });
    theme.installTheme({ doc: page.doc, win: page.win });
    expect(page.look()).toBe("dark");
    theme.syncThemeSetting("light", { doc: page.doc, win: page.win });
    expect([page.look(), page.kept()]).toEqual(["light", "light"]);
    // Nothing read yet changes nothing.
    theme.syncThemeSetting(undefined, { doc: page.doc, win: page.win });
    expect(page.look()).toBe("light");
  });
});
