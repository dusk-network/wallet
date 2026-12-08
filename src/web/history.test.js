import { describe, expect, it, vi } from "vitest";
import { installWebHistory } from "./history.js";

function makeBrowserHarness(initialUrl = "https://apps.dusk.network/wallet/", { asyncPopstate = false } = {}) {
  const entries = [{ state: null, url: new URL(initialUrl).href }];
  let cursor = 0;
  const popListeners = new Set();
  const docListeners = new Map();
  const pendingPops = [];
  let userActive = false;
  let throwOnPush = false;

  const win = {
    document: {
      title: "Dusk Wallet",
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    },
    navigator: {
      userActivation: {
        get isActive() {
          return userActive;
        },
        get hasBeenActive() {
          return true;
        },
      },
    },
    location: {
      get href() {
        return entries[cursor].url;
      },
      get pathname() {
        return new URL(entries[cursor].url).pathname;
      },
      get search() {
        return new URL(entries[cursor].url).search;
      },
      get hash() {
        return new URL(entries[cursor].url).hash;
      },
    },
    history: {
      get state() {
        return entries[cursor].state;
      },
      get length() {
        return entries.length;
      },
      pushState(state, _title, nextUrl) {
        if (throwOnPush) throw new DOMException("History push blocked", "SecurityError");
        const resolved = new URL(nextUrl ?? entries[cursor].url, entries[cursor].url).href;
        entries.splice(cursor + 1);
        entries.push({ state, url: resolved });
        cursor = entries.length - 1;
      },
      replaceState(state, _title, nextUrl) {
        const resolved = new URL(nextUrl ?? entries[cursor].url, entries[cursor].url).href;
        entries[cursor] = { state, url: resolved };
      },
      go(delta) {
        const next = cursor + delta;
        if (next < 0 || next >= entries.length) return;
        const deliver = () => {
          cursor = next;
          const ev = { state: entries[cursor].state };
          for (const fn of [...popListeners]) fn(ev);
        };
        if (asyncPopstate) {
          pendingPops.push(deliver);
        } else {
          deliver();
        }
      },
    },
    addEventListener(type, fn) {
      if (type === "popstate") popListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "popstate") popListeners.delete(fn);
    },
  };

  return {
    win,
    entries,
    get cursor() {
      return cursor;
    },
    setThrowOnPush(flag) {
      throwOnPush = Boolean(flag);
    },
    flushPopstate() {
      while (pendingPops.length) pendingPops.shift()();
    },
    flushNextPopstate() {
      if (pendingPops.length) pendingPops.shift()();
    },
    get pendingPopCount() {
      return pendingPops.length;
    },
    click(fn) {
      userActive = true;
      for (const listener of docListeners.get("click") ?? []) listener({});
      try {
        fn();
      } finally {
        userActive = false;
      }
    },
    input(fn) {
      userActive = true;
      for (const listener of docListeners.get("input") ?? []) listener({});
      try {
        fn();
      } finally {
        userActive = false;
      }
    },
    back() {
      win.history.go(-1);
    },
    forward() {
      win.history.go(1);
    },
  };
}

describe("web/history", () => {
  it("pushes clean bookmarkable URLs on user navigation and supports Back + Forward across top-level tabs", () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const screen = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}|${this.menuOpen}`;
      },
    };

    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => null,
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    // Initial boot normalizes `/` -> `/wallet/dashboard` via replaceState (no extra entry).
    ctrl.sync();
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");
    expect(harness.win.document.title).toBe("Dashboard · Dusk Wallet");
    expect(harness.entries).toHaveLength(1);

    // User clicks Activity -> pushes `/wallet/dashboard/transactions`.
    harness.click(() => {
      screen.route = "activity";
      ctrl.sync();
    });
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/transactions");
    expect(harness.win.document.title).toBe("Activity · Dusk Wallet");
    expect(harness.entries).toHaveLength(2);

    // User clicks Send -> pushes `/wallet/dashboard/send`.
    harness.click(() => {
      screen.route = "send";
      ctrl.sync();
    });
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/send");
    expect(harness.win.document.title).toBe("Send · Dusk Wallet");
    expect(harness.entries).toHaveLength(3);

    // History state contains only minimal metadata (never drafts or secrets).
    expect(Object.keys(harness.win.history.state).sort()).toEqual(["depth", "duskWeb", "flowId", "index", "route"]);

    // Browser Back -> Activity -> Back -> Dashboard -> Forward -> Activity -> Forward -> Send.
    harness.back();
    expect(screen.route).toBe("activity");
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/transactions");

    harness.back();
    expect(screen.route).toBe("home");
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");

    harness.forward();
    expect(screen.route).toBe("activity");

    harness.forward();
    expect(screen.route).toBe("send");
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/send");

    ctrl.destroy();
  });

  it("replaces confirm -> sent and refuses to resurrect dead confirm/review flows on Forward or after lock", () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/send");
    const navigated = [];
    const screen = {
      route: "send",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };

    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => (screen.route === "confirm" ? () => { screen.route = "send"; ctrl.sync(); } : null),
      onNavigate: (next) => {
        navigated.push(next);
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    ctrl.sync();
    // Send -> Confirm pushes ephemeral flowId at `/wallet/dashboard/send`.
    harness.click(() => {
      screen.route = "confirm";
      ctrl.sync();
    });
    expect(harness.entries).toHaveLength(2);
    expect(harness.win.history.state.flowId).toBeTruthy();
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/send");

    // Confirm -> Sent uses replaceState (length stays 2!) and kills confirm flowId.
    const confirmFlowId = harness.win.history.state.flowId;
    harness.click(() => {
      screen.route = "sent";
      ctrl.sync();
    });
    expect(harness.entries).toHaveLength(2);
    expect(harness.win.history.state.flowId).not.toBe(confirmFlowId);

    // Navigating from Sent -> Activity pushes entry 3 (while Sent's flowId is evicted).
    harness.click(() => {
      screen.route = "activity";
      ctrl.sync();
    });
    expect(harness.entries).toHaveLength(3);

    // Pressing Back onto the dead Sent flow replaces it cleanly with parent ("home"), never Confirm!
    harness.back();
    expect(screen.route).toBe("home");
    expect(harness.win.history.state.flowId).toBeNull();
    expect(navigated).not.toContain("confirm");

    ctrl.destroy();
  });

  it("refuses Forward onto a dead confirm entry after lock or across page reloads (distinct loadPrefix)", () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/send");
    const navigated = [];
    const screen = {
      route: "send",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };

    let ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => (screen.route === "confirm" ? () => { screen.route = "send"; ctrl.sync(); } : null),
      onNavigate: (next) => {
        navigated.push(next);
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    ctrl.sync();
    // Send -> Confirm pushes an ephemeral confirm entry at index 1.
    harness.click(() => {
      screen.route = "confirm";
      ctrl.sync();
    });
    expect(harness.entries).toHaveLength(2);
    const oldFlowId = harness.win.history.state.flowId;
    expect(oldFlowId).toBeTruthy();

    // Step Back to Send (index 0); Confirm remains in the Forward slot (index 1).
    harness.back();
    expect(screen.route).toBe("send");
    expect(harness.cursor).toBe(0);

    // Simulate a page reload (new installWebHistory instance with a new random loadPrefix).
    ctrl.destroy();
    ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => null,
      onNavigate: (next) => {
        navigated.push(next);
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });
    ctrl.sync();

    // Forward onto the pre-reload confirm entry MUST NOT resurrect confirm!
    harness.forward();
    expect(screen.route).toBe("send");
    expect(harness.win.history.state.flowId).toBeNull();
    expect(navigated).not.toContain("confirm");

    ctrl.destroy();
  });

  it("keeps guarded asks() screen in place on Back, preserves Forward stack, and handles direct-entry Send Leave without duplicate home entry", async () => {
    // Part A: Back on asks() stays in place AND preserves an existing Forward stack entry!
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const backClicked = vi.fn();
    let asksFlag = false;
    const screen = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };

    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => (screen.route === "send" ? backClicked : null),
      asks: () => asksFlag,
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    ctrl.sync();
    harness.click(() => {
      screen.route = "send";
      ctrl.sync();
    });
    harness.click(() => {
      screen.route = "options";
      ctrl.sync();
    });
    // Stack: [home (0), send (1), options (2)]. Step back to send (1).
    harness.back();
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("send");

    // Typing enables asks() guard -> pressing Back OR Forward invokes confirm handler,
    // stays on cursor 1, and keeps Forward entry ("options") at index 2 intact!
    asksFlag = true;
    harness.back();
    expect(backClicked).toHaveBeenCalledTimes(1);
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("send");
    expect(harness.entries).toHaveLength(3);

    // Forward while asks() is true MUST also trigger the discard guard (never bypass it!).
    harness.forward();
    expect(backClicked).toHaveBeenCalledTimes(2);
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("send");

    // Once the form is no longer dirty, Forward advances cleanly to "options".
    asksFlag = false;
    harness.forward();
    expect(screen.route).toBe("options");
    expect(harness.cursor).toBe(2);
    ctrl.destroy();

    // Part B: Direct entry at /dashboard/send (index 0) installs guard on typing, asks on Back,
    // and replaces (rather than pushing duplicate home) when the user confirms Leave.
    const direct = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/send");
    let directAsks = false;
    const directScreen = {
      route: "send",
      hasVault: true,
      isUnlocked: true,
      context: { id: 2 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const directLeave = vi.fn(() => {
      directAsks = false;
      directScreen.route = "home";
      directCtrl.sync();
    });
    const directCtrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => directScreen,
      backStep: () => (directScreen.route === "send" ? directLeave : null),
      asks: () => directAsks,
      onNavigate: (next) => {
        directScreen.route = next;
        directCtrl.sync();
      },
      win: direct.win,
    });
    directCtrl.sync();
    expect(direct.entries).toHaveLength(1);

    // User types into directly-opened Send -> input listener installs guard entry so Back fires popstate!
    direct.input(() => {
      directAsks = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(direct.entries).toHaveLength(2);
    expect(direct.cursor).toBe(1);

    // Back triggers confirm -> user confirms Leave -> navigates to home cleanly via replaceState.
    direct.back();
    expect(directLeave).toHaveBeenCalledTimes(1);
    expect(directScreen.route).toBe("home");
    expect(direct.win.location.pathname).toBe("/wallet/dashboard");
    expect(direct.entries).toHaveLength(2);

    directCtrl.destroy();
  });

  it("retains click gesture across async render delays so pushState still records browser history", async () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const screen = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => null,
      onNavigate: (next) => {
        screen.route = next;
      },
      win: harness.win,
    });
    ctrl.sync();
    expect(harness.entries).toHaveLength(1);

    // Click occurs now, but async overview refresh finishes 25ms later (after setTimeout(0) would have fired).
    harness.click(() => {});
    await new Promise((r) => setTimeout(r, 25));
    screen.route = "send";
    ctrl.sync();
    expect(harness.entries).toHaveLength(2);
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/send");

    // Subsequent programmatic redraw without a new user click uses replaceState (no extra entry).
    screen.route = "home";
    ctrl.sync();
    expect(harness.entries).toHaveLength(2);
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");

    ctrl.destroy();
  });

  it("evicts sub-flow B when stepping Back to sub-flow A so Forward replaces cleanly with parent instead of desyncing", () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/settings");
    const screen = {
      route: "options",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => {
        if (screen.route === "wallet_add_phrase") {
          return () => {
            screen.route = "wallet_add";
            ctrl.sync();
          };
        }
        if (screen.route === "wallet_add") {
          return () => {
            screen.route = "options";
            ctrl.sync();
          };
        }
        return null;
      },
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    ctrl.sync();
    // Options (0) -> Sub-flow A (1) -> Sub-flow B (2).
    harness.click(() => {
      screen.route = "wallet_add";
      ctrl.sync();
    });
    harness.click(() => {
      screen.route = "wallet_add_phrase";
      ctrl.sync();
    });
    expect(harness.entries).toHaveLength(3);
    expect(harness.win.history.state.flowId).toBeTruthy();

    // Step Back from B -> A: UI steps back to A and B's flowId is evicted!
    harness.back();
    expect(screen.route).toBe("wallet_add");
    expect(harness.cursor).toBe(1);

    // Pressing Forward onto evicted B MUST replace it cleanly with parent ("options")
    // and navigate screen to "options" (zero history/screen desync!).
    harness.forward();
    expect(harness.cursor).toBe(2);
    expect(screen.route).toBe("options");
    expect(harness.win.history.state.flowId).toBeNull();
    expect(harness.win.location.pathname).toBe("/wallet/settings");

    ctrl.destroy();
  });

  it("pops pushed sub-flow and dialog entries on in-app Back/Cancel so Browser Back never goes dead", () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const screen = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => {
        if (screen.overlayCount > 0) {
          return () => {
            screen.overlayCount = 0;
            ctrl.sync();
          };
        }
        if (screen.route === "wallet_add_phrase") {
          return () => {
            screen.route = "wallet_add";
            ctrl.sync();
          };
        }
        if (screen.route === "wallet_add" || screen.route === "change_password") {
          return () => {
            screen.route = "options";
            ctrl.sync();
          };
        }
        return null;
      },
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    // Home (0) -> Settings (1)
    ctrl.sync();
    harness.click(() => {
      screen.route = "options";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(1);

    // Settings -> Change password -> in-app ← Back -> Settings: pops cleanly back to cursor 1!
    harness.click(() => {
      screen.route = "change_password";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(2);
    harness.click(() => {
      screen.route = "options";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(1);

    // Open & close two dialogs in-app -> still cleanly at cursor 1!
    for (let i = 0; i < 2; i++) {
      harness.click(() => {
        screen.overlayCount = 1;
        ctrl.sync();
      });
      expect(harness.cursor).toBe(2);
      harness.click(() => {
        screen.overlayCount = 0;
        ctrl.sync();
      });
      expect(harness.cursor).toBe(1);
    }

    // Nested sub-flows: Settings(1) -> wallet_add(2) -> wallet_add_phrase(3)
    // -> in-app Back -> wallet_add(2) -> in-app Back -> Settings(1)!
    harness.click(() => {
      screen.route = "wallet_add";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(2);
    harness.click(() => {
      screen.route = "wallet_add_phrase";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(3);
    harness.click(() => {
      screen.route = "wallet_add";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(2);
    harness.click(() => {
      screen.route = "options";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(1);

    // A SINGLE Browser Back from Settings MUST leave straight to Home (0) — zero dead presses!
    harness.back();
    expect(harness.cursor).toBe(0);
    expect(screen.route).toBe("home");
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");

    ctrl.destroy();
  });

  it("pops pushed sub-flows cleanly when leaving to a different top-level route (Home -> Add wallet -> Back -> Home, and Settings -> Add wallet -> phrase -> Finish -> Home)", async () => {
    // Also test with an ASYNC history.go() harness matching real browser timing!
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const origGo = harness.win.history.go;
    harness.win.history.go = (delta) => {
      setTimeout(() => origGo(delta), 0);
    };
    const tick = () => new Promise((r) => setTimeout(r, 15));

    const screen = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => null,
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    // Repro 1: Home(0) -> wallet_add(1, parent="options") -> in-app Back -> Home:
    // MUST pop back cleanly to cursor 0 (NO duplicate [home, >home] entry!).
    ctrl.sync();
    expect(harness.cursor).toBe(0);
    harness.click(() => {
      screen.route = "wallet_add";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(1);
    harness.click(() => {
      screen.route = "home";
      ctrl.sync();
    });
    await tick();
    expect(harness.cursor).toBe(0);
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");

    // Repro 2: Home(0) -> Settings(1) -> wallet_add(2) -> wallet_add_phrase(3) -> wallet_add_confirm(4) -> Finish (home):
    // MUST pop all 3 sub-flow entries back to Settings(1) and then push Home(2) cleanly -> [home(0), options(1), >home(2)]!
    harness.click(() => {
      screen.route = "options";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(1);
    for (const step of ["wallet_add", "wallet_add_phrase", "wallet_add_confirm"]) {
      harness.click(() => {
        screen.route = step;
        ctrl.sync();
      });
    }
    expect(harness.cursor).toBe(4);
    harness.click(() => {
      screen.route = "home";
      ctrl.sync();
    });
    await tick();
    expect(harness.cursor).toBe(2);
    expect(harness.entries.map((e) => e.state?.route)).toEqual(["home", "options", "home"]);
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");

    // A SINGLE Browser Back goes straight to Settings(1), and the next to Home(0) — zero dead presses!
    harness.back();
    await tick();
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("options");
    harness.back();
    await tick();
    expect(harness.cursor).toBe(0);
    expect(screen.route).toBe("home");

    ctrl.destroy();
  });

  it("tracks same-route sub-screens (e.g. Stake -> Native staking), handles multi-entry Back jumps from Review to Dashboard, and updates target route on Back while locked", () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const screen = {
      route: "home",
      subScreen: false,
      subName: "",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.subName}|${this.overlayCount}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => {
        if (screen.subScreen) {
          return () => {
            screen.subScreen = false;
            screen.subName = "";
            ctrl.sync();
          };
        }
        if (screen.route === "confirm") {
          return () => {
            screen.route = "send";
            ctrl.sync();
          };
        }
        return null;
      },
      onNavigate: (next) => {
        screen.route = next;
        screen.subScreen = false;
        screen.subName = "";
        ctrl.sync();
      },
      win: harness.win,
    });

    // 1. Same-route sub-screen: Dashboard(0) -> Stake(1) -> Native staking(2) -> Back goes to Stake(1) (NOT Dashboard)!
    ctrl.sync();
    harness.click(() => {
      screen.route = "stake";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(1);
    harness.click(() => {
      screen.subScreen = true;
      screen.subName = "native";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(2);
    expect(harness.win.history.state.flowId).toBeTruthy();

    harness.back();
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("stake");
    expect(screen.subScreen).toBe(false);

    // 2. Multi-entry browser history jump: Dashboard(0) <- Send(1) <- Review(2), jump -2 directly to Dashboard(0)!
    harness.back();
    expect(screen.route).toBe("home");
    harness.click(() => {
      screen.route = "send";
      ctrl.sync();
    });
    harness.click(() => {
      screen.route = "confirm";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(2);
    harness.win.history.go(-2);
    expect(harness.cursor).toBe(0);
    expect(screen.route).toBe("home");
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");

    // 3. Browser Back while locked: Activity(1) -> Send(2) -> lock -> Back -> URL & intended screen.route both become Activity!
    harness.click(() => {
      screen.route = "activity";
      ctrl.sync();
    });
    harness.click(() => {
      screen.route = "send";
      ctrl.sync();
    });
    expect(harness.cursor).toBe(2);
    screen.isUnlocked = false;
    screen.context = { id: 2 };
    ctrl.sync();
    harness.back();
    expect(harness.cursor).toBe(1);
    expect(harness.win.location.pathname).toBe("/wallet/dashboard/transactions");
    expect(screen.route).toBe("activity");

    ctrl.destroy();
  });

  it("syncs DOM-only menu/dialog opens and dismissals on click without setApp(), and unwinds multi-entry Back jumps onto live sub-flows across async renders", async () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/settings");
    const screen = {
      route: "options",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}|${this.menuOpen}`;
      },
    };
    const tick = () => new Promise((r) => setTimeout(r, 15));
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => {
        if (screen.menuOpen) {
          return () => {
            screen.menuOpen = false;
          };
        }
        // Async Back handlers matching real app.js (control.click() -> await render() -> setApp() -> sync()).
        if (screen.route === "wallet_add_confirm") {
          return () => {
            setTimeout(() => {
              screen.route = "wallet_add_phrase";
              ctrl.sync();
            }, 5);
          };
        }
        if (screen.route === "wallet_add_phrase") {
          return () => {
            setTimeout(() => {
              screen.route = "wallet_add";
              ctrl.sync();
            }, 5);
          };
        }
        if (screen.route === "wallet_add") {
          return () => {
            setTimeout(() => {
              screen.route = "options";
              ctrl.sync();
            }, 5);
          };
        }
        return null;
      },
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });

    // 1. Freshly loaded route (cursor 0): opening a menu via DOM click WITHOUT calling ctrl.sync()
    //    pushes an ephemeral entry so Browser Back closes the menu instead of leaving the wallet!
    ctrl.sync();
    expect(harness.cursor).toBe(0);
    harness.click(() => {
      screen.menuOpen = true;
    });
    await tick();
    expect(harness.cursor).toBe(1);
    expect(harness.win.history.state.flowId).toBeTruthy();

    harness.back();
    expect(harness.cursor).toBe(0);
    expect(screen.menuOpen).toBe(false);

    // Re-open menu without ctrl.sync() and dismiss in-app without ctrl.sync() -> pops back to cursor 0!
    harness.click(() => {
      screen.menuOpen = true;
    });
    await tick();
    expect(harness.cursor).toBe(1);
    harness.click(() => {
      screen.menuOpen = false;
    });
    await tick();
    expect(harness.cursor).toBe(0);

    // 2. Multi-entry Back jump onto a LIVE sub-flow with ASYNC renders:
    //    Settings(0) -> wallet_add(1) -> wallet_add_phrase(2) -> wallet_add_confirm(3), then history.go(-2)!
    for (const step of ["wallet_add", "wallet_add_phrase", "wallet_add_confirm"]) {
      harness.click(() => {
        screen.route = step;
        ctrl.sync();
      });
    }
    expect(harness.cursor).toBe(3);

    // Jump -2 directly to live wallet_add(1): MUST unwind BOTH Check phrase -> Recovery phrase -> Add wallet!
    harness.win.history.go(-2);
    await new Promise((r) => setTimeout(r, 40));
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("wallet_add");

    ctrl.destroy();
  });

  it("waits for async DOM mount when Back handler mutates route synchronously, and preserves direct-entry Send discard guard across menu open/dismiss", async () => {
    // Part A: Onboarding Back handler mutates screen.route synchronously while OLD Back button
    // stays mounted until async render finishes and calls ctrl.sync().
    const hA = makeBrowserHarness("https://apps.dusk.network/wallet/settings");
    const sA = {
      route: "options",
      mountedRoute: "options",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const cA = installWebHistory({
      base: "/wallet/",
      getScreen: () => sA,
      // Mirrors real app.js: backStep() inspects the currently MOUNTED DOM button!
      backStep: () => {
        const mounted = sA.mountedRoute;
        if (mounted === "wallet_add_confirm") {
          return () => {
            sA.route = "wallet_add_phrase"; // Synchronous state mutation before async render!
            setTimeout(() => {
              sA.mountedRoute = "wallet_add_phrase";
              cA.sync();
            }, 5);
          };
        }
        if (mounted === "wallet_add_phrase") {
          return () => {
            sA.route = "wallet_add";
            setTimeout(() => {
              sA.mountedRoute = "wallet_add";
              cA.sync();
            }, 5);
          };
        }
        return null;
      },
      onNavigate: (next) => {
        sA.route = next;
        sA.mountedRoute = next;
        cA.sync();
      },
      win: hA.win,
    });
    cA.sync();
    for (const step of ["wallet_add", "wallet_add_phrase", "wallet_add_confirm"]) {
      hA.click(() => {
        sA.route = step;
        sA.mountedRoute = step;
        cA.sync();
      });
    }
    expect(hA.cursor).toBe(3);
    hA.win.history.go(-2);
    await new Promise((r) => setTimeout(r, 40));
    expect(hA.cursor).toBe(1);
    expect(sA.route).toBe("wallet_add");
    expect(sA.mountedRoute).toBe("wallet_add");
    cA.destroy();

    // Part B: Direct-entry Send with typed data (depth-1 discard guard): opening and dismissing a menu
    // MUST pop ONLY the menu and keep the depth-1 discard guard intact so Browser Back still asks!
    const hB = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/send");
    let hasTyped = false;
    const discardConfirm = vi.fn();
    const sB = {
      route: "send",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}|${this.menuOpen}`;
      },
    };
    const cB = installWebHistory({
      base: "/wallet/",
      getScreen: () => sB,
      backStep: () => (sB.menuOpen ? () => { sB.menuOpen = false; } : discardConfirm),
      asks: () => !sB.menuOpen && sB.overlayCount === 0 && hasTyped,
      onNavigate: (next) => {
        sB.route = next;
        cB.sync();
      },
      win: hB.win,
    });
    cB.sync();
    expect(hB.cursor).toBe(0);

    // Typing installs depth-1 discard guard at cursor 1.
    hB.input(() => {
      hasTyped = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(hB.cursor).toBe(1);

    // Opening menu pushes cursor 2; dismissing menu pops ONLY back to cursor 1 (guard preserved!).
    hB.click(() => {
      sB.menuOpen = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(hB.cursor).toBe(2);

    hB.click(() => {
      sB.menuOpen = false;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(hB.cursor).toBe(1);

    // Browser Back now MUST still fire discardConfirm instead of leaving the document!
    hB.back();
    expect(discardConfirm).toHaveBeenCalledTimes(1);
    expect(hB.cursor).toBe(1);

    // Part C: Direct-entry Send -> Browser Back opens discard confirmation dialog -> background redraw
    // runs sync() while dialog is open -> user clicks Stay -> next Browser Back MUST still ask!
    sB.overlayCount = 1;
    cB.sync(); // Redraw while discard confirmation dialog is open (afterPop === true, !pressing()).
    expect(hB.cursor).toBe(1);
    hB.click(() => {
      sB.overlayCount = 0; // User clicks "Stay" on the discard confirmation dialog.
      cB.sync();
    });
    expect(hB.cursor).toBe(1);
    hB.back();
    expect(discardConfirm).toHaveBeenCalledTimes(2);
    expect(hB.cursor).toBe(1);
    cB.destroy();
  });

  it("handles 400ms delayed async popstate on sub-flow Finish without duplicating entries or bouncing back", async () => {
    const harness = makeBrowserHarness("https://apps.dusk.network/wallet/settings", { asyncPopstate: true });
    const navigated = [];
    const screen = {
      route: "options",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}|${this.menuOpen}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => null,
      onNavigate: (next) => {
        navigated.push(next);
        screen.route = next;
        ctrl.sync();
      },
      win: harness.win,
    });
    ctrl.sync();

    // Settings (0) -> Add wallet (1) -> Recovery phrase (2)
    harness.click(() => {
      screen.route = "wallet_add";
      ctrl.sync();
    });
    harness.click(() => {
      screen.route = "wallet_add_phrase";
      ctrl.sync();
    });
    expect(harness.entries).toHaveLength(3);
    expect(harness.cursor).toBe(2);

    // Finish -> Home issues history.go(-2); browser delays popstate by 400ms (past old 300ms timer!).
    harness.click(() => {
      screen.route = "home";
      ctrl.sync();
    });
    expect(harness.pendingPopCount).toBe(1);
    // Intermediate background redraw while popstate is still pending must NOT push prematurely.
    ctrl.sync();
    await new Promise((r) => setTimeout(r, 400));
    expect(harness.entries).toHaveLength(3);
    expect(navigated).toEqual([]);

    // Browser finally delivers popstate at 400ms -> settles to Settings (0) and pushes Home (1)!
    harness.flushPopstate();
    expect(harness.entries).toHaveLength(2);
    expect(harness.cursor).toBe(1);
    expect(screen.route).toBe("home");
    expect(harness.win.location.pathname).toBe("/wallet/dashboard");
    expect(navigated).toEqual([]);
    ctrl.destroy();
  });

  it("handles Leave after guarded Back without duplicating Home, unwinds no-vault onboarding & same-route multi-entry Back, and ignores failed pushState", async () => {
    // 1. Home -> Send -> type -> Back -> Leave to Home pops back to index 0 (no duplicate [Home, Home]).
    const h1 = makeBrowserHarness("https://apps.dusk.network/wallet/");
    let dirty1 = false;
    const s1 = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const c1 = installWebHistory({
      base: "/wallet/",
      getScreen: () => s1,
      backStep: () =>
        s1.route === "send"
          ? () => {
              s1.overlayCount = 1;
            }
          : null,
      asks: () => s1.route === "send" && dirty1 && s1.overlayCount === 0,
      onNavigate: (next) => {
        s1.route = next;
        c1.sync();
      },
      win: h1.win,
    });
    c1.sync();
    h1.click(() => {
      s1.route = "send";
      c1.sync();
    });
    dirty1 = true;
    h1.back();
    expect(h1.cursor).toBe(1);
    expect(s1.overlayCount).toBe(1);
    // Confirm Leave -> returns to Home cleanly at index 0 (NO duplicate Home entry at index 1!).
    h1.click(() => {
      dirty1 = false;
      s1.overlayCount = 0;
      s1.route = "home";
      c1.sync();
    });
    expect(h1.cursor).toBe(0);
    expect(h1.entries[0].state.route).toBe("home");
    c1.destroy();

    // 2. Rejected pushState on direct-entry Send must NOT advance internal state as if guarded.
    const h2 = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/send");
    let dirty2 = false;
    const s2 = {
      route: "send",
      hasVault: true,
      isUnlocked: true,
      context: { id: 2 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const c2 = installWebHistory({
      base: "/wallet/",
      getScreen: () => s2,
      backStep: () => null,
      asks: () => dirty2,
      onNavigate: () => {},
      win: h2.win,
    });
    c2.sync();
    h2.setThrowOnPush(true);
    h2.input(() => {
      dirty2 = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(h2.entries).toHaveLength(1);
    expect(h2.win.history.state.guard).toBeUndefined();
    // Once pushState works again, typing installs the guard properly.
    h2.setThrowOnPush(false);
    h2.input(() => {});
    await new Promise((r) => setTimeout(r, 15));
    expect(h2.entries).toHaveLength(2);
    expect(h2.win.history.state.guard).toBe(true);
    c2.destroy();

    // 3. No-vault onboarding multi-entry go(-2) from phrase step unwinds cleanly to onboard_welcome.
    const h3 = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const s3 = {
      route: "onboard_welcome",
      hasVault: false,
      isUnlocked: false,
      context: { id: 3 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const c3 = installWebHistory({
      base: "/wallet/",
      getScreen: () => s3,
      backStep: () => {
        if (s3.route === "onboard_create_phrase") {
          return () => {
            s3.route = "onboard_create_password";
            c3.sync();
          };
        }
        if (s3.route === "onboard_create_password") {
          return () => {
            s3.route = "onboard_welcome";
            c3.sync();
          };
        }
        return null;
      },
      onNavigate: () => {},
      win: h3.win,
    });
    c3.sync();
    h3.click(() => {
      s3.route = "onboard_create_password";
      c3.sync();
    });
    h3.click(() => {
      s3.route = "onboard_create_phrase";
      c3.sync();
    });
    expect(h3.cursor).toBe(2);
    h3.win.history.go(-2);
    expect(h3.cursor).toBe(0);
    expect(s3.route).toBe("onboard_welcome");
    c3.destroy();

    // 4. Same-route sub-screen + menu (Stake -> Native -> menu) go(-2) unwinds both back to Stake overview.
    const h4 = makeBrowserHarness("https://apps.dusk.network/wallet/");
    const s4 = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 4 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.subScreen ? "native" : "overview"}|${this.menuOpen}`;
      },
    };
    const c4 = installWebHistory({
      base: "/wallet/",
      getScreen: () => s4,
      backStep: () => {
        if (s4.menuOpen) {
          return () => {
            s4.menuOpen = false;
          };
        }
        if (s4.route === "stake" && s4.subScreen) {
          return () => {
            s4.subScreen = false;
            c4.sync();
          };
        }
        return null;
      },
      onNavigate: (next) => {
        s4.route = next;
        c4.sync();
      },
      win: h4.win,
    });
    c4.sync();
    h4.click(() => {
      s4.route = "stake";
      c4.sync();
    });
    h4.click(() => {
      s4.subScreen = true;
      c4.sync();
    });
    h4.click(() => {
      s4.menuOpen = true;
      c4.sync();
    });
    expect(h4.cursor).toBe(3);
    h4.win.history.go(-2);
    expect(h4.cursor).toBe(1);
    expect(s4.route).toBe("stake");
    expect(s4.menuOpen).toBe(false);
    expect(s4.subScreen).toBe(false);
    c4.destroy();
  });

  it("resumes Forward and multi-entry Back browser destinations after confirming Leave on a guarded Send form", () => {
    // Home (0) -> Send (1) -> Settings (2) -> Back to Send (1) -> edit -> Forward -> Leave => opens Settings at cursor 2!
    const h = makeBrowserHarness("https://apps.dusk.network/wallet/");
    let dirty = false;
    const screen = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 1 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const ctrl = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () =>
        screen.route === "send"
          ? () => {
              screen.overlayCount = 1;
            }
          : null,
      asks: () => screen.route === "send" && dirty && screen.overlayCount === 0,
      onNavigate: (next) => {
        screen.route = next;
        ctrl.sync();
      },
      win: h.win,
    });
    ctrl.sync();
    h.click(() => {
      screen.route = "send";
      ctrl.sync();
    });
    h.click(() => {
      screen.route = "options";
      ctrl.sync();
    });
    h.back();
    expect(h.cursor).toBe(1);
    expect(screen.route).toBe("send");

    // Edit Send, press Forward -> bounces to Send with discard dialog open.
    dirty = true;
    h.forward();
    expect(h.cursor).toBe(1);
    expect(screen.overlayCount).toBe(1);

    // User clicks "Leave" (Send's discard handler navigates to "home") -> history resumes Forward to Settings (2)!
    h.click(() => {
      dirty = false;
      screen.overlayCount = 0;
      screen.route = "home";
      ctrl.sync();
    });
    expect(h.cursor).toBe(2);
    expect(screen.route).toBe("options");
    expect(h.entries.map((e) => e.state.route)).toEqual(["home", "send", "options"]);

    // Now test multi-entry Back: go Back to Send (1), edit, jump Back to Home (0) via go(-1) vs
    // Activity (0) -> Home (1) -> Send (2) -> go(-2) to Activity (0) -> Leave => opens Activity at cursor 0!
    ctrl.destroy();

    const hMulti = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/transactions");
    let dirtyMulti = false;
    const sMulti = {
      route: "activity",
      hasVault: true,
      isUnlocked: true,
      context: { id: 2 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const cMulti = installWebHistory({
      base: "/wallet/",
      getScreen: () => sMulti,
      backStep: () =>
        sMulti.route === "send"
          ? () => {
              sMulti.overlayCount = 1;
            }
          : null,
      asks: () => sMulti.route === "send" && dirtyMulti && sMulti.overlayCount === 0,
      onNavigate: (next) => {
        sMulti.route = next;
        cMulti.sync();
      },
      win: hMulti.win,
    });
    cMulti.sync();
    hMulti.click(() => {
      sMulti.route = "home";
      cMulti.sync();
    });
    hMulti.click(() => {
      sMulti.route = "send";
      cMulti.sync();
    });
    dirtyMulti = true;
    hMulti.win.history.go(-2);
    expect(hMulti.cursor).toBe(2);
    expect(sMulti.overlayCount).toBe(1);

    // User clicks "Leave" (Send's discard handler picks "home") -> history resumes multi-entry Back to Activity (0)!
    hMulti.click(() => {
      dirtyMulti = false;
      sMulti.overlayCount = 0;
      sMulti.route = "home";
      cMulti.sync();
    });
    expect(hMulti.cursor).toBe(0);
    expect(sMulti.route).toBe("activity");
    expect(hMulti.entries.map((e) => e.state.route)).toEqual(["activity", "home", "send"]);
    cMulti.destroy();

    // Multi-entry Back targeting an EARLIER Send visit (Home 0 -> Send 1 -> Settings 2 -> Send 3, go(-2) to Send 1):
    // NOT a direct-entry guard, so Leave resumes cursor 1 (Send) instead of replacing Send 3 with Home.
    const hSame = makeBrowserHarness("https://apps.dusk.network/wallet/");
    let dirtySame = false;
    const sSame = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 3 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}`;
      },
    };
    const cSame = installWebHistory({
      base: "/wallet/",
      getScreen: () => sSame,
      backStep: () => (sSame.route === "send" ? () => { sSame.overlayCount = 1; } : null),
      asks: () => sSame.route === "send" && dirtySame && sSame.overlayCount === 0,
      onNavigate: (next) => {
        sSame.route = next;
        cSame.sync();
      },
      win: hSame.win,
    });
    cSame.sync();
    hSame.click(() => { sSame.route = "send"; cSame.sync(); });
    hSame.click(() => { sSame.route = "options"; cSame.sync(); });
    hSame.click(() => { sSame.route = "send"; cSame.sync(); });
    expect(hSame.cursor).toBe(3);
    dirtySame = true;
    hSame.win.history.go(-2);
    expect(hSame.cursor).toBe(3);
    expect(sSame.overlayCount).toBe(1);
    hSame.click(() => {
      dirtySame = false;
      sSame.overlayCount = 0;
      sSame.route = "home";
      cSame.sync();
    });
    expect(hSame.cursor).toBe(1);
    expect(sSame.route).toBe("send");
    cSame.destroy();
  });

  it("does not navigate to a stale destination if resumed traversal is ignored by the browser before timeout", () => {
    vi.useFakeTimers();
    try {
      const h = makeBrowserHarness("https://apps.dusk.network/wallet/");
      let dirty = false;
      const screen = {
        route: "home",
        hasVault: true,
        isUnlocked: true,
        context: { id: 4 },
        waitingLink: false,
        overlayCount: 0,
        menuOpen: false,
        subScreen: false,
        get screenKey() {
          return `${this.route}|${this.overlayCount}`;
        },
      };
      const navigated = [];
      const ctrl = installWebHistory({
        base: "/wallet/",
        getScreen: () => screen,
        backStep: () => (screen.route === "send" ? () => { screen.overlayCount = 1; } : null),
        asks: () => screen.route === "send" && dirty && screen.overlayCount === 0,
        onNavigate: (next) => {
          navigated.push(next);
          screen.route = next;
          ctrl.sync();
        },
        win: h.win,
      });
      ctrl.sync();
      h.click(() => { screen.route = "send"; ctrl.sync(); });
      h.click(() => { screen.route = "options"; ctrl.sync(); });
      h.back();
      dirty = true;
      h.forward();
      expect(h.cursor).toBe(1);

      // Simulate browser ignoring the resumed history.go(+1) completely (cursor stays at 1).
      const origGo = h.win.history.go;
      h.win.history.go = () => {};
      h.click(() => {
        dirty = false;
        screen.overlayCount = 0;
        screen.route = "home";
        ctrl.sync();
      });
      // Advance past TRAVERSAL_SETTLE_MS (1000ms): fallback reads actual history.state (index 1, NOT 2)
      // and MUST NOT call onNavigate("options") while cursor is still at index 1!
      vi.advanceTimersByTime(1100);
      expect(navigated).not.toContain("options");
      expect(h.cursor).toBe(1);
      expect(h.win.history.state.route).toBe("home");
      expect(screen.route).toBe("home");
      h.win.history.go = origGo;
      ctrl.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("multi-entry Back over an open menu on a dirty direct-entry or navigated Send preserves the guard and opens confirmation", () => {
    // 1) Direct-entry Send (0) -> type payment (guard at 1) -> open menu (2) -> go(-2) to 0.
    const hDirect = makeBrowserHarness("https://apps.dusk.network/wallet/dashboard/send");
    let dirty1 = false;
    let discardOpens1 = 0;
    const sDirect = {
      route: "send",
      hasVault: true,
      isUnlocked: true,
      context: { id: 10 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}|${this.menuOpen ? 1 : 0}`;
      },
    };
    const cDirect = installWebHistory({
      base: "/wallet/",
      getScreen: () => sDirect,
      backStep: () => {
        if (sDirect.menuOpen) return () => { sDirect.menuOpen = false; };
        if (sDirect.overlayCount > 0) return () => { sDirect.overlayCount = 0; };
        if (sDirect.route === "send" && dirty1) {
          return () => {
            discardOpens1 += 1;
            sDirect.overlayCount = 1;
          };
        }
        return null;
      },
      asks: () => sDirect.route === "send" && dirty1 && sDirect.overlayCount === 0 && !sDirect.menuOpen,
      onNavigate: (next) => {
        sDirect.menuOpen = false;
        sDirect.overlayCount = 0;
        sDirect.route = next;
        cDirect.sync();
      },
      win: hDirect.win,
    });
    cDirect.sync();
    expect(hDirect.cursor).toBe(0);

    // Type payment -> arms depth-0 guard at index 1.
    vi.useFakeTimers();
    try {
      hDirect.input(() => {
        dirty1 = true;
      });
      vi.advanceTimersByTime(10);
    } finally {
      vi.useRealTimers();
    }
    expect(hDirect.cursor).toBe(1);
    expect(hDirect.win.history.state.guard).toBe(true);

    // Open menu -> pushes ephemeral depth 1 at index 2.
    hDirect.click(() => {
      sDirect.menuOpen = true;
      cDirect.sync();
    });
    expect(hDirect.cursor).toBe(2);

    // Jump back two entries directly from menu (2) to index 0:
    // menu closes, browser bounces back to guard (1), and discard confirmation opens!
    hDirect.win.history.go(-2);
    expect(sDirect.menuOpen).toBe(false);
    expect(sDirect.overlayCount).toBe(1);
    expect(discardOpens1).toBe(1);
    expect(hDirect.cursor).toBe(1);
    expect(hDirect.win.history.state.guard).toBe(true);

    // Click Stay -> guard at index 1 stays intact, so a subsequent Back STILL opens confirmation!
    hDirect.click(() => {
      sDirect.overlayCount = 0;
      cDirect.sync();
    });
    expect(hDirect.cursor).toBe(1);
    expect(hDirect.win.history.state.guard).toBe(true);
    hDirect.back();
    expect(discardOpens1).toBe(2);
    expect(sDirect.overlayCount).toBe(1);
    expect(hDirect.cursor).toBe(1);

    // Click Leave -> replaces cleanly with Home.
    hDirect.click(() => {
      dirty1 = false;
      sDirect.overlayCount = 0;
      sDirect.route = "home";
      cDirect.sync();
    });
    expect(sDirect.route).toBe("home");
    expect(hDirect.cursor).toBe(1);
    expect(hDirect.win.history.state.route).toBe("home");
    cDirect.destroy();

    // 2) Home (0) -> dirty Send (1) -> open menu (2) -> go(-2) to Home (0):
    // must NOT bypass confirmation and jump straight to Home!
    const hNav = makeBrowserHarness("https://apps.dusk.network/wallet/");
    let dirty2 = false;
    let discardOpens2 = 0;
    const sNav = {
      route: "home",
      hasVault: true,
      isUnlocked: true,
      context: { id: 11 },
      waitingLink: false,
      overlayCount: 0,
      menuOpen: false,
      subScreen: false,
      get screenKey() {
        return `${this.route}|${this.overlayCount}|${this.menuOpen ? 1 : 0}`;
      },
    };
    const cNav = installWebHistory({
      base: "/wallet/",
      getScreen: () => sNav,
      backStep: () => {
        if (sNav.menuOpen) return () => { sNav.menuOpen = false; };
        if (sNav.overlayCount > 0) return () => { sNav.overlayCount = 0; };
        if (sNav.route === "send" && dirty2) {
          return () => {
            discardOpens2 += 1;
            sNav.overlayCount = 1;
          };
        }
        return null;
      },
      asks: () => sNav.route === "send" && dirty2 && sNav.overlayCount === 0 && !sNav.menuOpen,
      onNavigate: (next) => {
        sNav.menuOpen = false;
        sNav.overlayCount = 0;
        sNav.route = next;
        cNav.sync();
      },
      win: hNav.win,
    });
    cNav.sync();
    hNav.click(() => { sNav.route = "send"; cNav.sync(); });
    dirty2 = true;
    hNav.click(() => { sNav.menuOpen = true; cNav.sync(); });
    expect(hNav.cursor).toBe(2);

    // Jump back two entries to Home (0): menu closes, bounces to Send (1), discard dialog opens!
    hNav.win.history.go(-2);
    expect(sNav.menuOpen).toBe(false);
    expect(sNav.route).toBe("send");
    expect(sNav.overlayCount).toBe(1);
    expect(discardOpens2).toBe(1);
    expect(hNav.cursor).toBe(1);

    // Confirm Leave -> resumes cleanly to Home (0).
    hNav.click(() => {
      dirty2 = false;
      sNav.overlayCount = 0;
      sNav.route = "home";
      cNav.sync();
    });
    expect(sNav.route).toBe("home");
    expect(hNav.cursor).toBe(0);
    cNav.destroy();
  });
});
