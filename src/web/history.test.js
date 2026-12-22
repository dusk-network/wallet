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

  const fire = (type, fn) => {
    userActive = true;
    for (const listener of docListeners.get(type) ?? []) listener({});
    try {
      fn?.();
    } finally {
      userActive = false;
    }
  };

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
        get isActive() { return userActive; },
        get hasBeenActive() { return true; },
      },
    },
    location: {
      get href() { return entries[cursor].url; },
      get pathname() { return new URL(entries[cursor].url).pathname; },
      get search() { return new URL(entries[cursor].url).search; },
      get hash() { return new URL(entries[cursor].url).hash; },
    },
    history: {
      get state() { return entries[cursor].state; },
      get length() { return entries.length; },
      pushState(state, _title, nextUrl) {
        if (throwOnPush) throw new DOMException("History push blocked", "SecurityError");
        entries.splice(cursor + 1);
        entries.push({ state, url: new URL(nextUrl ?? entries[cursor].url, entries[cursor].url).href });
        cursor = entries.length - 1;
      },
      replaceState(state, _title, nextUrl) {
        entries[cursor] = { state, url: new URL(nextUrl ?? entries[cursor].url, entries[cursor].url).href };
      },
      go(delta) {
        const next = cursor + delta;
        if (next < 0 || next >= entries.length) return;
        const deliver = () => {
          cursor = next;
          const ev = { state: entries[cursor].state };
          for (const fn of [...popListeners]) fn(ev);
        };
        if (asyncPopstate) pendingPops.push(deliver);
        else deliver();
      },
    },
    addEventListener(type, fn) { if (type === "popstate") popListeners.add(fn); },
    removeEventListener(type, fn) { if (type === "popstate") popListeners.delete(fn); },
  };

  return {
    win,
    entries,
    get cursor() { return cursor; },
    get pendingPopCount() { return pendingPops.length; },
    setThrowOnPush(flag) { throwOnPush = Boolean(flag); },
    flushPopstate() { while (pendingPops.length) pendingPops.shift()(); },
    click: (fn) => fire("click", fn),
    input: (fn) => fire("input", fn),
    back: () => win.history.go(-1),
    forward: () => win.history.go(1),
  };
}

function makeEnv({
  url = "https://apps.dusk.network/wallet/",
  route = "home",
  screen: screenExtra = {},
  screenKey,
  backStep = () => null,
  asks,
  onNavigate,
  asyncPopstate = false,
} = {}) {
  const h = makeBrowserHarness(url, { asyncPopstate });
  const navigated = [];
  const screen = {
    route,
    hasVault: true,
    isUnlocked: true,
    context: { id: 1 },
    waitingLink: false,
    overlayCount: 0,
    menuOpen: false,
    subScreen: false,
    ...screenExtra,
    get screenKey() {
      return screenKey ? screenKey(this) : `${this.route}|${this.overlayCount}|${this.menuOpen ? 1 : 0}`;
    },
  };
  let ctrl;
  ctrl = installWebHistory({
    base: "/wallet/",
    getScreen: () => screen,
    backStep: () => backStep(screen, ctrl),
    asks: asks ? () => asks(screen) : undefined,
    onNavigate: (next) => {
      navigated.push(next);
      if (onNavigate) onNavigate(next, screen, ctrl);
      else {
        screen.route = next;
        ctrl.sync();
      }
    },
    win: h.win,
  });
  const go = (nextRoute) => h.click(() => { screen.route = nextRoute; ctrl.sync(); });
  return { h, screen, ctrl, navigated, go };
}

const wait = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe("web/history", () => {
  it("pushes clean bookmarkable URLs on user navigation and supports Back + Forward across top-level tabs", () => {
    const { h, screen, ctrl, go } = makeEnv();
    ctrl.sync();
    expect(h.win.location.pathname).toBe("/wallet/dashboard");
    expect(h.win.document.title).toBe("Dashboard · Dusk Wallet");
    expect(h.entries).toHaveLength(1);

    go("activity");
    expect(h.win.location.pathname).toBe("/wallet/dashboard/transactions");
    expect(h.win.document.title).toBe("Activity · Dusk Wallet");
    expect(h.entries).toHaveLength(2);

    go("send");
    expect(h.win.location.pathname).toBe("/wallet/dashboard/send");
    expect(h.win.document.title).toBe("Send · Dusk Wallet");
    expect(h.entries).toHaveLength(3);
    expect(Object.keys(h.win.history.state).sort()).toEqual(["depth", "duskWeb", "flowId", "index", "route"]);

    h.back();
    expect(screen.route).toBe("activity");
    expect(h.win.location.pathname).toBe("/wallet/dashboard/transactions");
    h.back();
    expect(screen.route).toBe("home");
    expect(h.win.location.pathname).toBe("/wallet/dashboard");
    h.forward();
    expect(screen.route).toBe("activity");
    h.forward();
    expect(screen.route).toBe("send");
    expect(h.win.location.pathname).toBe("/wallet/dashboard/send");
    ctrl.destroy();
  });

  it("replaces confirm -> sent and refuses to resurrect dead confirm/review flows on Forward or after lock", () => {
    const { h, screen, ctrl, navigated, go } = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard/send",
      route: "send",
      backStep: (s, c) => (s.route === "confirm" ? () => { s.route = "send"; c.sync(); } : null),
    });
    ctrl.sync();
    go("confirm");
    expect(h.entries).toHaveLength(2);
    const confirmFlowId = h.win.history.state.flowId;
    expect(confirmFlowId).toBeTruthy();
    expect(h.win.location.pathname).toBe("/wallet/dashboard/send");

    go("sent");
    expect(h.entries).toHaveLength(2);
    expect(h.win.history.state.flowId).not.toBe(confirmFlowId);

    go("activity");
    expect(h.entries).toHaveLength(3);

    h.back();
    expect(screen.route).toBe("home");
    expect(h.win.history.state.flowId).toBeNull();
    expect(navigated).not.toContain("confirm");
    ctrl.destroy();
  });

  it("refuses Forward onto a dead confirm entry after lock or across page reloads (distinct loadPrefix)", () => {
    const { h, screen, ctrl: c1, navigated, go } = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard/send",
      route: "send",
      backStep: (s, c) => (s.route === "confirm" ? () => { s.route = "send"; c.sync(); } : null),
    });
    c1.sync();
    go("confirm");
    expect(h.entries).toHaveLength(2);
    expect(h.win.history.state.flowId).toBeTruthy();
    h.back();
    expect(screen.route).toBe("send");
    expect(h.cursor).toBe(0);
    c1.destroy();

    let c2;
    c2 = installWebHistory({
      base: "/wallet/",
      getScreen: () => screen,
      backStep: () => null,
      onNavigate: (next) => { navigated.push(next); screen.route = next; c2.sync(); },
      win: h.win,
    });
    c2.sync();
    h.forward();
    expect(screen.route).toBe("send");
    expect(h.win.history.state.flowId).toBeNull();
    expect(navigated).not.toContain("confirm");
    c2.destroy();
  });

  it("keeps guarded asks() screen in place on Back, preserves Forward stack, and handles direct-entry Send Leave without duplicate home entry", async () => {
    const backClicked = vi.fn();
    let asksFlag = false;
    const { h, screen, ctrl, go } = makeEnv({
      backStep: (s) => (s.route === "send" ? backClicked : null),
      asks: () => asksFlag,
    });
    ctrl.sync();
    go("send");
    go("options");
    h.back();
    expect(h.cursor).toBe(1);
    expect(screen.route).toBe("send");

    asksFlag = true;
    h.back();
    expect(backClicked).toHaveBeenCalledTimes(1);
    expect([h.cursor, screen.route, h.entries.length]).toEqual([1, "send", 3]);

    h.forward();
    expect(backClicked).toHaveBeenCalledTimes(2);
    expect([h.cursor, screen.route]).toEqual([1, "send"]);

    asksFlag = false;
    h.forward();
    expect([screen.route, h.cursor]).toEqual(["options", 2]);
    ctrl.destroy();

    let directAsks = false;
    const directLeave = vi.fn();
    const d = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard/send",
      route: "send",
      backStep: (s, c) =>
        s.route === "send"
          ? () => {
              directLeave();
              directAsks = false;
              s.route = "home";
              c.sync();
            }
          : null,
      asks: () => directAsks,
    });
    d.ctrl.sync();
    expect(d.h.entries).toHaveLength(1);
    d.h.input(() => { directAsks = true; });
    await wait(10);
    expect([d.h.entries.length, d.h.cursor]).toEqual([2, 1]);
    d.h.back();
    expect(directLeave).toHaveBeenCalledTimes(1);
    expect([d.screen.route, d.h.win.location.pathname, d.h.entries.length]).toEqual(["home", "/wallet/dashboard", 2]);
    d.ctrl.destroy();
  });

  it("retains click gesture across async render delays so pushState still records browser history", async () => {
    const { h, screen, ctrl } = makeEnv({ onNavigate: (next, s) => { s.route = next; } });
    ctrl.sync();
    h.click(() => {});
    await wait(25);
    screen.route = "send";
    ctrl.sync();
    expect([h.entries.length, h.win.location.pathname]).toEqual([2, "/wallet/dashboard/send"]);

    screen.route = "home";
    ctrl.sync();
    expect([h.entries.length, h.win.location.pathname]).toEqual([2, "/wallet/dashboard"]);
    ctrl.destroy();
  });

  it("evicts sub-flow B when stepping Back to sub-flow A so Forward replaces cleanly with parent instead of desyncing", () => {
    const { h, screen, ctrl, go } = makeEnv({
      url: "https://apps.dusk.network/wallet/settings",
      route: "options",
      backStep: (s, c) => {
        if (s.route === "wallet_add_phrase") return () => { s.route = "wallet_add"; c.sync(); };
        if (s.route === "wallet_add") return () => { s.route = "options"; c.sync(); };
        return null;
      },
    });
    ctrl.sync();
    go("wallet_add");
    go("wallet_add_phrase");
    expect(h.entries).toHaveLength(3);
    h.back();
    expect([screen.route, h.cursor]).toEqual(["wallet_add", 1]);
    h.forward();
    expect([h.cursor, screen.route, h.win.history.state.flowId, h.win.location.pathname]).toEqual([2, "options", null, "/wallet/settings"]);
    ctrl.destroy();
  });

  it("pops pushed sub-flow and dialog entries on in-app Back/Cancel so Browser Back never goes dead", () => {
    const { h, screen, ctrl, go } = makeEnv({
      backStep: (s, c) => {
        if (s.overlayCount > 0) return () => { s.overlayCount = 0; c.sync(); };
        if (s.route === "wallet_add_phrase") return () => { s.route = "wallet_add"; c.sync(); };
        if (s.route === "wallet_add" || s.route === "change_password") return () => { s.route = "options"; c.sync(); };
        return null;
      },
    });
    ctrl.sync();
    go("options");
    go("change_password");
    expect(h.cursor).toBe(2);
    go("options");
    expect(h.cursor).toBe(1);

    for (let i = 0; i < 2; i++) {
      h.click(() => { screen.overlayCount = 1; ctrl.sync(); });
      expect(h.cursor).toBe(2);
      h.click(() => { screen.overlayCount = 0; ctrl.sync(); });
      expect(h.cursor).toBe(1);
    }

    go("wallet_add");
    go("wallet_add_phrase");
    expect(h.cursor).toBe(3);
    go("wallet_add");
    expect(h.cursor).toBe(2);
    go("options");
    expect(h.cursor).toBe(1);

    h.back();
    expect([h.cursor, screen.route, h.win.location.pathname]).toEqual([0, "home", "/wallet/dashboard"]);
    ctrl.destroy();
  });

  it("pops pushed sub-flows cleanly when leaving to a different top-level route (Home -> Add wallet -> Back -> Home, and Settings -> Add wallet -> phrase -> Finish -> Home)", async () => {
    const { h, screen, ctrl, go } = makeEnv();
    const origGo = h.win.history.go;
    h.win.history.go = (delta) => setTimeout(() => origGo(delta), 0);

    ctrl.sync();
    go("wallet_add");
    expect(h.cursor).toBe(1);
    go("home");
    await wait();
    expect([h.cursor, h.win.location.pathname]).toEqual([0, "/wallet/dashboard"]);

    go("options");
    for (const step of ["wallet_add", "wallet_add_phrase", "wallet_add_confirm"]) go(step);
    expect(h.cursor).toBe(4);
    go("home");
    await wait();
    expect(h.cursor).toBe(2);
    expect(h.entries.map((e) => e.state?.route)).toEqual(["home", "options", "home"]);
    expect(h.win.location.pathname).toBe("/wallet/dashboard");

    h.back();
    await wait();
    expect([h.cursor, screen.route]).toEqual([1, "options"]);
    h.back();
    await wait();
    expect([h.cursor, screen.route]).toEqual([0, "home"]);
    ctrl.destroy();
  });

  it("tracks same-route sub-screens (e.g. Stake -> Native staking), handles multi-entry Back jumps from Review to Dashboard, and updates target route on Back while locked", () => {
    const { h, screen, ctrl, go } = makeEnv({
      screen: { subName: "" },
      screenKey: (s) => `${s.route}|${s.subName}|${s.overlayCount}`,
      backStep: (s, c) => {
        if (s.subScreen) return () => { s.subScreen = false; s.subName = ""; c.sync(); };
        if (s.route === "confirm") return () => { s.route = "send"; c.sync(); };
        return null;
      },
      onNavigate: (next, s, c) => { s.route = next; s.subScreen = false; s.subName = ""; c.sync(); },
    });
    ctrl.sync();
    go("stake");
    h.click(() => { screen.subScreen = true; screen.subName = "native"; ctrl.sync(); });
    expect(h.cursor).toBe(2);
    expect(h.win.history.state.flowId).toBeTruthy();

    h.back();
    expect([h.cursor, screen.route, screen.subScreen]).toEqual([1, "stake", false]);

    h.back();
    go("send");
    go("confirm");
    h.win.history.go(-2);
    expect([h.cursor, screen.route, h.win.location.pathname]).toEqual([0, "home", "/wallet/dashboard"]);

    go("activity");
    go("send");
    screen.isUnlocked = false;
    screen.context = { id: 2 };
    ctrl.sync();
    h.back();
    expect([h.cursor, h.win.location.pathname, screen.route]).toEqual([1, "/wallet/dashboard/transactions", "activity"]);
    ctrl.destroy();
  });

  it("syncs DOM-only menu/dialog opens and dismissals on click without setApp(), and unwinds multi-entry Back jumps onto live sub-flows across async renders", async () => {
    const { h, screen, ctrl, go } = makeEnv({
      url: "https://apps.dusk.network/wallet/settings",
      route: "options",
      backStep: (s, c) => {
        if (s.menuOpen) return () => { s.menuOpen = false; };
        if (s.route === "wallet_add_confirm") return () => setTimeout(() => { s.route = "wallet_add_phrase"; c.sync(); }, 5);
        if (s.route === "wallet_add_phrase") return () => setTimeout(() => { s.route = "wallet_add"; c.sync(); }, 5);
        if (s.route === "wallet_add") return () => setTimeout(() => { s.route = "options"; c.sync(); }, 5);
        return null;
      },
    });
    ctrl.sync();
    h.click(() => { screen.menuOpen = true; });
    await wait();
    expect(h.cursor).toBe(1);
    h.back();
    expect([h.cursor, screen.menuOpen]).toEqual([0, false]);

    h.click(() => { screen.menuOpen = true; });
    await wait();
    h.click(() => { screen.menuOpen = false; });
    await wait();
    expect(h.cursor).toBe(0);

    for (const step of ["wallet_add", "wallet_add_phrase", "wallet_add_confirm"]) go(step);
    expect(h.cursor).toBe(3);
    h.win.history.go(-2);
    await wait(40);
    expect([h.cursor, screen.route]).toEqual([1, "wallet_add"]);
    ctrl.destroy();
  });

  it("waits for async DOM mount when Back handler mutates route synchronously, and preserves direct-entry Send discard guard across menu open/dismiss", async () => {
    const a = makeEnv({
      url: "https://apps.dusk.network/wallet/settings",
      route: "options",
      screen: { mountedRoute: "options" },
      backStep: (s, c) => {
        if (s.mountedRoute === "wallet_add_confirm") {
          return () => { s.route = "wallet_add_phrase"; setTimeout(() => { s.mountedRoute = "wallet_add_phrase"; c.sync(); }, 5); };
        }
        if (s.mountedRoute === "wallet_add_phrase") {
          return () => { s.route = "wallet_add"; setTimeout(() => { s.mountedRoute = "wallet_add"; c.sync(); }, 5); };
        }
        return null;
      },
      onNavigate: (next, s, c) => { s.route = next; s.mountedRoute = next; c.sync(); },
    });
    a.ctrl.sync();
    for (const step of ["wallet_add", "wallet_add_phrase", "wallet_add_confirm"]) {
      a.h.click(() => { a.screen.route = step; a.screen.mountedRoute = step; a.ctrl.sync(); });
    }
    a.h.win.history.go(-2);
    await wait(40);
    expect([a.h.cursor, a.screen.route, a.screen.mountedRoute]).toEqual([1, "wallet_add", "wallet_add"]);
    a.ctrl.destroy();

    let hasTyped = false;
    const discardConfirm = vi.fn();
    const b = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard/send",
      route: "send",
      backStep: (s) => (s.menuOpen ? () => { s.menuOpen = false; } : discardConfirm),
      asks: (s) => !s.menuOpen && s.overlayCount === 0 && hasTyped,
    });
    b.ctrl.sync();
    b.h.input(() => { hasTyped = true; });
    await wait();
    expect(b.h.cursor).toBe(1);

    b.h.click(() => { b.screen.menuOpen = true; });
    await wait();
    expect(b.h.cursor).toBe(2);
    b.h.click(() => { b.screen.menuOpen = false; });
    await wait();
    expect(b.h.cursor).toBe(1);

    b.h.back();
    expect(discardConfirm).toHaveBeenCalledTimes(1);
    expect(b.h.cursor).toBe(1);

    b.screen.overlayCount = 1;
    b.ctrl.sync();
    b.h.click(() => { b.screen.overlayCount = 0; b.ctrl.sync(); });
    expect(b.h.cursor).toBe(1);
    b.h.back();
    expect(discardConfirm).toHaveBeenCalledTimes(2);
    expect(b.h.cursor).toBe(1);
    b.ctrl.destroy();
  });

  it("handles 400ms delayed async popstate on sub-flow Finish without duplicating entries or bouncing back", async () => {
    const { h, screen, ctrl, navigated, go } = makeEnv({
      url: "https://apps.dusk.network/wallet/settings",
      route: "options",
      asyncPopstate: true,
    });
    ctrl.sync();
    go("wallet_add");
    go("wallet_add_phrase");
    expect([h.entries.length, h.cursor]).toEqual([3, 2]);

    go("home");
    expect(h.pendingPopCount).toBe(1);
    ctrl.sync();
    await wait(400);
    expect(h.entries).toHaveLength(3);
    expect(navigated).toEqual([]);

    h.flushPopstate();
    expect([h.entries.length, h.cursor, screen.route, h.win.location.pathname]).toEqual([2, 1, "home", "/wallet/dashboard"]);
    expect(navigated).toEqual([]);
    ctrl.destroy();
  });

  it("handles Leave after guarded Back without duplicating Home, unwinds no-vault onboarding & same-route multi-entry Back, and ignores failed pushState", async () => {
    let dirty1 = false;
    const e1 = makeEnv({
      backStep: (s) => (s.route === "send" ? () => { s.overlayCount = 1; } : null),
      asks: (s) => s.route === "send" && dirty1 && s.overlayCount === 0,
    });
    e1.ctrl.sync();
    e1.go("send");
    dirty1 = true;
    e1.h.back();
    expect([e1.h.cursor, e1.screen.overlayCount]).toEqual([1, 1]);
    e1.h.click(() => { dirty1 = false; e1.screen.overlayCount = 0; e1.screen.route = "home"; e1.ctrl.sync(); });
    expect([e1.h.cursor, e1.h.entries[0].state.route]).toEqual([0, "home"]);
    e1.ctrl.destroy();

    let dirty2 = false;
    const e2 = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard/send",
      route: "send",
      asks: () => dirty2,
      onNavigate: () => {},
    });
    e2.ctrl.sync();
    e2.h.setThrowOnPush(true);
    e2.h.input(() => { dirty2 = true; });
    await wait();
    expect([e2.h.entries.length, e2.h.win.history.state.guard]).toEqual([1, undefined]);
    e2.h.setThrowOnPush(false);
    e2.h.input(() => {});
    await wait();
    expect([e2.h.entries.length, e2.h.win.history.state.guard]).toEqual([2, true]);
    e2.ctrl.destroy();

    const e3 = makeEnv({
      route: "onboard_welcome",
      screen: { hasVault: false, isUnlocked: false },
      backStep: (s, c) => {
        if (s.route === "onboard_create_phrase") return () => { s.route = "onboard_create_password"; c.sync(); };
        if (s.route === "onboard_create_password") return () => { s.route = "onboard_welcome"; c.sync(); };
        return null;
      },
      onNavigate: () => {},
    });
    e3.ctrl.sync();
    e3.go("onboard_create_password");
    e3.go("onboard_create_phrase");
    e3.h.win.history.go(-2);
    expect([e3.h.cursor, e3.screen.route]).toEqual([0, "onboard_welcome"]);
    e3.ctrl.destroy();

    const e4 = makeEnv({
      screenKey: (s) => `${s.route}|${s.subScreen ? "native" : "overview"}|${s.menuOpen}`,
      backStep: (s, c) => {
        if (s.menuOpen) return () => { s.menuOpen = false; };
        if (s.route === "stake" && s.subScreen) return () => { s.subScreen = false; c.sync(); };
        return null;
      },
    });
    e4.ctrl.sync();
    e4.go("stake");
    e4.h.click(() => { e4.screen.subScreen = true; e4.ctrl.sync(); });
    e4.h.click(() => { e4.screen.menuOpen = true; e4.ctrl.sync(); });
    e4.h.win.history.go(-2);
    expect([e4.h.cursor, e4.screen.route, e4.screen.menuOpen, e4.screen.subScreen]).toEqual([1, "stake", false, false]);
    e4.ctrl.destroy();
  });

  it("resumes Forward and multi-entry Back browser destinations after confirming Leave on a guarded Send form", () => {
    const makeGuarded = (url, route) => {
      let dirty = false;
      const env = makeEnv({
        url,
        route,
        backStep: (s) => (s.route === "send" ? () => { s.overlayCount = 1; } : null),
        asks: (s) => s.route === "send" && dirty && s.overlayCount === 0,
      });
      const leave = () => env.h.click(() => { dirty = false; env.screen.overlayCount = 0; env.screen.route = "home"; env.ctrl.sync(); });
      return { ...env, setDirty: (v) => { dirty = v; }, leave };
    };

    const g1 = makeGuarded("https://apps.dusk.network/wallet/", "home");
    g1.ctrl.sync();
    g1.go("send");
    g1.go("options");
    g1.h.back();
    g1.setDirty(true);
    g1.h.forward();
    expect([g1.h.cursor, g1.screen.overlayCount]).toEqual([1, 1]);
    g1.leave();
    expect([g1.h.cursor, g1.screen.route]).toEqual([2, "options"]);
    expect(g1.h.entries.map((e) => e.state.route)).toEqual(["home", "send", "options"]);
    g1.ctrl.destroy();

    const g2 = makeGuarded("https://apps.dusk.network/wallet/dashboard/transactions", "activity");
    g2.ctrl.sync();
    g2.go("home");
    g2.go("send");
    g2.setDirty(true);
    g2.h.win.history.go(-2);
    expect([g2.h.cursor, g2.screen.overlayCount]).toEqual([2, 1]);
    g2.leave();
    expect([g2.h.cursor, g2.screen.route]).toEqual([0, "activity"]);
    expect(g2.h.entries.map((e) => e.state.route)).toEqual(["activity", "home", "send"]);
    g2.ctrl.destroy();

    const g3 = makeGuarded("https://apps.dusk.network/wallet/", "home");
    g3.ctrl.sync();
    g3.go("send");
    g3.go("options");
    g3.go("send");
    g3.setDirty(true);
    g3.h.win.history.go(-2);
    expect([g3.h.cursor, g3.screen.overlayCount]).toEqual([3, 1]);
    g3.leave();
    expect([g3.h.cursor, g3.screen.route]).toEqual([1, "send"]);
    g3.ctrl.destroy();
  });

  it("does not navigate to a stale destination if resumed traversal is ignored by the browser before timeout", () => {
    vi.useFakeTimers();
    try {
      let dirty = false;
      const { h, screen, ctrl, navigated, go } = makeEnv({
        backStep: (s) => (s.route === "send" ? () => { s.overlayCount = 1; } : null),
        asks: (s) => s.route === "send" && dirty && s.overlayCount === 0,
      });
      ctrl.sync();
      go("send");
      go("options");
      h.back();
      dirty = true;
      h.forward();

      const origGo = h.win.history.go;
      h.win.history.go = () => {};
      h.click(() => { dirty = false; screen.overlayCount = 0; screen.route = "home"; ctrl.sync(); });
      vi.advanceTimersByTime(1100);
      expect(navigated).not.toContain("options");
      expect([h.cursor, h.win.history.state.route, screen.route]).toEqual([1, "home", "home"]);
      h.win.history.go = origGo;
      ctrl.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("multi-entry Back over an open menu on a dirty direct-entry or navigated Send preserves the guard and opens confirmation", () => {
    const makeMenuGuarded = (url, route) => {
      let dirty = false;
      let opens = 0;
      const env = makeEnv({
        url,
        route,
        backStep: (s) => {
          if (s.menuOpen) return () => { s.menuOpen = false; };
          if (s.overlayCount > 0) return () => { s.overlayCount = 0; };
          if (s.route === "send" && dirty) return () => { opens += 1; s.overlayCount = 1; };
          return null;
        },
        asks: (s) => s.route === "send" && dirty && s.overlayCount === 0 && !s.menuOpen,
        onNavigate: (next, s, c) => { s.menuOpen = false; s.overlayCount = 0; s.route = next; c.sync(); },
      });
      return {
        ...env,
        get opens() { return opens; },
        setDirty: (v) => { dirty = v; },
        leave: () => env.h.click(() => { dirty = false; env.screen.overlayCount = 0; env.screen.route = "home"; env.ctrl.sync(); }),
      };
    };

    const d = makeMenuGuarded("https://apps.dusk.network/wallet/dashboard/send", "send");
    d.ctrl.sync();
    vi.useFakeTimers();
    try {
      d.h.input(() => d.setDirty(true));
      vi.advanceTimersByTime(10);
    } finally {
      vi.useRealTimers();
    }
    expect([d.h.cursor, d.h.win.history.state.guard]).toEqual([1, true]);
    d.h.click(() => { d.screen.menuOpen = true; d.ctrl.sync(); });
    expect(d.h.cursor).toBe(2);

    d.h.win.history.go(-2);
    expect([d.screen.menuOpen, d.screen.overlayCount, d.opens, d.h.cursor, d.h.win.history.state.guard]).toEqual([false, 1, 1, 1, true]);

    d.h.click(() => { d.screen.overlayCount = 0; d.ctrl.sync(); });
    expect([d.h.cursor, d.h.win.history.state.guard]).toEqual([1, true]);
    d.h.back();
    expect([d.opens, d.screen.overlayCount, d.h.cursor]).toEqual([2, 1, 1]);
    d.leave();
    expect([d.screen.route, d.h.cursor, d.h.win.history.state.route]).toEqual(["home", 1, "home"]);
    d.ctrl.destroy();

    const n = makeMenuGuarded("https://apps.dusk.network/wallet/", "home");
    n.ctrl.sync();
    n.go("send");
    n.setDirty(true);
    n.h.click(() => { n.screen.menuOpen = true; n.ctrl.sync(); });
    expect(n.h.cursor).toBe(2);

    n.h.win.history.go(-2);
    expect([n.screen.menuOpen, n.screen.route, n.screen.overlayCount, n.opens, n.h.cursor]).toEqual([false, "send", 1, 1, 1]);
    n.leave();
    expect([n.screen.route, n.h.cursor]).toEqual(["home", 0]);
    n.ctrl.destroy();
  });

  it("updates URL and history.state on in-app Back from locked Settings, and blocks Forward while discard confirmation is open", () => {
    // 1) Locked Settings -> in-app Back to Home (or optionsFrom) updates URL & history.state.route.
    const locked = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard",
      route: "home",
      screen: { isUnlocked: false },
    });
    locked.ctrl.sync();
    expect([locked.h.win.location.pathname, locked.h.win.history.state.route]).toEqual(["/wallet/dashboard", "home"]);

    locked.go("options");
    expect([locked.h.win.location.pathname, locked.h.win.history.state.route]).toEqual(["/wallet/settings", "options"]);

    // In-app Back from locked Settings returns to locked Home -> URL & state MUST move off /settings!
    locked.go("home");
    expect([locked.h.win.location.pathname, locked.h.win.history.state.route]).toEqual(["/wallet/dashboard", "home"]);

    // Locked depth-1 Restore -> in-app Back unwinds back to the base entry cleanly.
    const idxBeforeRestore = locked.h.cursor;
    locked.go("restore");
    expect(locked.h.cursor).toBe(idxBeforeRestore + 1);
    locked.go("home");
    expect([locked.h.cursor, locked.h.win.location.pathname, locked.h.win.history.state.route]).toEqual([idxBeforeRestore, "/wallet/dashboard", "home"]);
    locked.ctrl.destroy();

    // Passive lock (e.g. other-tab lock on Receive -> tx detail at depth 1) MUST preserve
    // both pathname and browser cursor without unwinding!
    const passive = makeEnv({
      url: "https://apps.dusk.network/wallet/dashboard/receive",
      route: "receive",
      asyncPopstate: true,
    });
    passive.ctrl.sync();
    passive.go("tx");
    expect([passive.h.cursor, passive.h.win.location.pathname]).toEqual([1, "/wallet/dashboard"]);
    passive.screen.isUnlocked = false;
    passive.screen.context = { id: 2 };
    passive.ctrl.sync();
    passive.h.flushPopstate();
    expect([passive.h.cursor, passive.h.win.location.pathname, passive.h.win.history.state.flowId]).toEqual([1, "/wallet/dashboard", null]);
    passive.ctrl.destroy();

    // 2) Home(0) -> Send(1) -> Settings(2) -> Back to Send(1) -> edit -> Back opens confirm dialog ->
    //    pressing Forward before answering MUST bounce back to Send(1) without navigating to Settings,
    //    and confirming Leave STILL resumes Home(0) cleanly!
    let dirty = false;
    const fwd = makeEnv({
      backStep: (s) => (s.route === "send" && dirty ? () => { s.overlayCount = 1; } : null),
      asks: (s) => s.route === "send" && dirty && s.overlayCount === 0,
    });
    fwd.ctrl.sync();
    fwd.go("send");
    fwd.go("options");
    fwd.h.back();
    expect([fwd.h.cursor, fwd.screen.route]).toEqual([1, "send"]);

    dirty = true;
    fwd.h.back();
    expect([fwd.h.cursor, fwd.screen.route, fwd.screen.overlayCount]).toEqual([1, "send", 1]);

    // Forward while discard dialog is open MUST NOT navigate to Settings or dismiss/bypass the dialog!
    fwd.h.forward();
    expect([fwd.h.cursor, fwd.screen.route, fwd.screen.overlayCount]).toEqual([1, "send", 1]);
    expect(fwd.navigated).not.toContain("options");

    // Clicking Leave still resumes the original Back destination (Home at index 0).
    fwd.h.click(() => { dirty = false; fwd.screen.overlayCount = 0; fwd.screen.route = "home"; fwd.ctrl.sync(); });
    expect([fwd.h.cursor, fwd.screen.route]).toEqual([0, "home"]);
    fwd.ctrl.destroy();
  });

  it("rewrites /wallet/settings back to /wallet/ after unwinding wallet_reset to onboard_welcome", () => {
    const env = makeEnv({ asyncPopstate: true });
    env.ctrl.sync();
    env.go("options");
    env.go("wallet_reset");
    expect([env.h.cursor, env.h.win.location.pathname, env.h.win.history.state.depth]).toEqual([2, "/wallet/settings", 1]);

    env.screen.hasVault = false;
    env.screen.isUnlocked = false;
    env.screen.route = "onboard_welcome";
    env.ctrl.sync();
    env.h.flushPopstate();

    expect([env.h.cursor, env.h.win.location.pathname, env.h.win.history.state.route, env.h.win.history.state.depth]).toEqual([1, "/wallet/", "", 0]);
    env.ctrl.destroy();
  });
});
