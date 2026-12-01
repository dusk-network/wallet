import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLICK_GUARD_MS, guarded, screenShown } from "./clickGuard.js";
import { fakeEvent, installFakeDom, pastClickGuard } from "../testing/fakeDom.js";

let dom;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
  dom = installFakeDom();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("clickGuard", () => {
  it("ignores clicks within CLICK_GUARD_MS of screenShown and allows clicks after", () => {
    const onClick = vi.fn(() => "ok");
    const handler = guarded(onClick);

    screenShown();
    const early = fakeEvent("click", { isTrusted: true });
    expect(handler(early)).toBeUndefined();
    expect(early.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    pastClickGuard();
    const ok = fakeEvent("click", { isTrusted: true });
    expect(handler(ok)).toBe("ok");
    expect(ok.defaultPrevented).toBe(false);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("preserves programmatic Enter-to-submit clicks (isTrusted: false) after CLICK_GUARD_MS while blocking them during cooldown", () => {
    const onClick = vi.fn(() => "submitted");
    const handler = guarded(onClick);

    // Mirrors send-password Enter, Type MAX Enter, and submitOnGasEnter calling approveBtn.click()
    screenShown();
    const earlyEnterClick = fakeEvent("click", { isTrusted: false });
    expect(handler(earlyEnterClick)).toBeUndefined();
    expect(earlyEnterClick.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    pastClickGuard();
    const afterCooldown = fakeEvent("click", { isTrusted: false });
    expect(handler(afterCooldown)).toBe("submitted");
    expect(afterCooldown.defaultPrevented).toBe(false);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it.each(["focus", "pageshow", "resize"])(
    "re-arms the guard when window receives %s",
    (eventName) => {
      const onClick = vi.fn();
      const handler = guarded(onClick);

      screenShown();
      pastClickGuard();

      dom.window.dispatchEvent(fakeEvent(eventName));
      const blocked = fakeEvent("click", { isTrusted: true });
      handler(blocked);
      expect(blocked.defaultPrevented).toBe(true);
      expect(onClick).not.toHaveBeenCalled();

      vi.setSystemTime(Date.now() + CLICK_GUARD_MS);
      handler(fakeEvent("click", { isTrusted: true }));
      expect(onClick).toHaveBeenCalledTimes(1);
    }
  );

  it("re-arms the guard when visualViewport resizes (mobile virtual keyboard layout shift)", () => {
    const vvListeners = [];
    dom.window.visualViewport = {
      addEventListener(type, fn) {
        vvListeners.push({ type, fn });
      },
    };
    const onClick = vi.fn();
    const handler = guarded(onClick);

    screenShown();
    pastClickGuard();

    for (const l of vvListeners) {
      if (l.type === "resize") l.fn(fakeEvent("resize"));
    }
    const blocked = fakeEvent("click", { isTrusted: true });
    handler(blocked);
    expect(blocked.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + CLICK_GUARD_MS);
    handler(fakeEvent("click", { isTrusted: true }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("re-arms on visibilitychange when returning to visible, but not when going hidden", () => {
    const onClick = vi.fn();
    const handler = guarded(onClick);

    screenShown();
    pastClickGuard();

    dom.document.hidden = true;
    dom.document.visibilityState = "hidden";
    dom.document.dispatchEvent(fakeEvent("visibilitychange"));
    handler(fakeEvent("click", { isTrusted: true }));
    expect(onClick).toHaveBeenCalledTimes(1);

    dom.document.hidden = false;
    dom.document.visibilityState = "visible";
    dom.document.dispatchEvent(fakeEvent("visibilitychange"));

    const blocked = fakeEvent("click", { isTrusted: true });
    handler(blocked);
    expect(blocked.defaultPrevented).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + CLICK_GUARD_MS);
    handler(fakeEvent("click", { isTrusted: true }));
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("attaches window/document/visualViewport listeners only once per document", () => {
    const vvListeners = [];
    dom.window.visualViewport = {
      addEventListener(type, fn) {
        vvListeners.push({ type, fn });
      },
    };
    screenShown();
    const windowCount = dom.window._listeners.length;
    const docCount = dom.document._listeners.length;
    const vvCount = vvListeners.length;

    screenShown();
    screenShown();

    expect(dom.window._listeners.length).toBe(windowCount);
    expect(dom.document._listeners.length).toBe(docCount);
    expect(vvListeners.length).toBe(vvCount);
  });
});
