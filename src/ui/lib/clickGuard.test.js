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

  it("rejects press-and-hold clicks (mousedown or Space) started inside the cooldown and released after", () => {
    const onClick = vi.fn(() => "approved");
    const handler = guarded(onClick);

    screenShown();
    vi.setSystemTime(Date.now() + 20);
    dom.document.dispatchEvent(fakeEvent("mousedown"));

    // Released well past CLICK_GUARD_MS: still rejected because press began during cooldown.
    vi.setSystemTime(Date.now() + CLICK_GUARD_MS + 200);
    const heldMouse = fakeEvent("click", { isTrusted: true });
    expect(handler(heldMouse)).toBeUndefined();
    expect(heldMouse.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    // Same for Space press-and-hold starting during cooldown.
    screenShown();
    vi.setSystemTime(Date.now() + 10);
    dom.document.dispatchEvent(fakeEvent("keydown", { key: " ", repeat: false }));
    vi.setSystemTime(Date.now() + CLICK_GUARD_MS + 200);
    const heldSpace = fakeEvent("click", { isTrusted: true });
    expect(handler(heldSpace)).toBeUndefined();
    expect(heldSpace.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    // Fresh press after cooldown succeeds.
    dom.document.dispatchEvent(fakeEvent("mousedown"));
    expect(handler(fakeEvent("click", { isTrusted: true }))).toBe("approved");
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("rejects press-and-hold started before a focus/resize re-arm and held-Enter auto-repeat", () => {
    const onClick = vi.fn(() => "approved");
    const handler = guarded(onClick);

    screenShown();
    pastClickGuard();

    // Pointer press begins before resize re-arms the guard, then releases after cooldown.
    dom.document.dispatchEvent(fakeEvent("pointerdown"));
    vi.setSystemTime(Date.now() + 30);
    dom.window.dispatchEvent(fakeEvent("resize"));
    vi.setSystemTime(Date.now() + CLICK_GUARD_MS + 100);
    const acrossRearm = fakeEvent("click", { isTrusted: true });
    expect(handler(acrossRearm)).toBeUndefined();
    expect(acrossRearm.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    // Held Enter auto-repeat crossing the cooldown boundary must never approve.
    screenShown();
    vi.setSystemTime(Date.now() + 10);
    dom.document.dispatchEvent(fakeEvent("keydown", { key: "Enter", repeat: false }));
    expect(handler(fakeEvent("click", { isTrusted: true }))).toBeUndefined();
    vi.setSystemTime(Date.now() + CLICK_GUARD_MS + 10);
    dom.document.dispatchEvent(fakeEvent("keydown", { key: "Enter", repeat: true }));
    const repeatClick = fakeEvent("click", { isTrusted: true });
    expect(handler(repeatClick)).toBeUndefined();
    expect(repeatClick.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    // Releasing Enter and pressing freshly after cooldown succeeds.
    dom.document.dispatchEvent(fakeEvent("keyup", { key: "Enter" }));
    dom.document.dispatchEvent(fakeEvent("keydown", { key: "Enter", repeat: false }));
    expect(handler(fakeEvent("click", { isTrusted: true }))).toBe("approved");
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("rejects mobile touch press-and-hold even when compatibility mousedown fires on touchend", () => {
    const onClick = vi.fn(() => "approved");
    const handler = guarded(onClick);

    // 1. Touch press starts inside cooldown (150ms), lifts at 615ms; browser fires
    //    compatibility mousedown right before click (with sourceCapabilities.firesTouchEvents).
    screenShown();
    vi.setSystemTime(Date.now() + 150);
    dom.document.dispatchEvent(fakeEvent("pointerdown", { pointerType: "touch" }));
    dom.document.dispatchEvent(fakeEvent("touchstart"));

    vi.setSystemTime(Date.now() + 465);
    dom.document.dispatchEvent(fakeEvent("mousedown", { sourceCapabilities: { firesTouchEvents: true } }));
    const touchHoldClick = fakeEvent("click", { isTrusted: true });
    expect(handler(touchHoldClick)).toBeUndefined();
    expect(touchHoldClick.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    // 2. Touch press starts before a resize re-arm, lifts >500ms after re-arm, and
    //    compatibility mousedown arrives WITHOUT sourceCapabilities (Safari/Firefox Mobile).
    screenShown();
    pastClickGuard();
    dom.document.dispatchEvent(fakeEvent("pointerdown", { pointerType: "touch" }));
    vi.setSystemTime(Date.now() + 50);
    dom.window.dispatchEvent(fakeEvent("resize"));
    vi.setSystemTime(Date.now() + CLICK_GUARD_MS + 150);
    dom.document.dispatchEvent(fakeEvent("mousedown"));
    const acrossRearmTouch = fakeEvent("click", { isTrusted: true });
    expect(handler(acrossRearmTouch)).toBeUndefined();
    expect(acrossRearmTouch.defaultPrevented).toBe(true);
    expect(onClick).not.toHaveBeenCalled();

    // 3. Fresh touch tap after cooldown succeeds, and a subsequent mouse click also succeeds.
    dom.document.dispatchEvent(fakeEvent("click")); // clears previous rejected press on bubble
    dom.document.dispatchEvent(fakeEvent("pointerdown", { pointerType: "touch" }));
    dom.document.dispatchEvent(fakeEvent("touchstart"));
    dom.document.dispatchEvent(fakeEvent("mousedown", { sourceCapabilities: { firesTouchEvents: true } }));
    expect(handler(fakeEvent("click", { isTrusted: true }))).toBe("approved");
    expect(onClick).toHaveBeenCalledTimes(1);

    dom.document.dispatchEvent(fakeEvent("pointerdown", { pointerType: "mouse" }));
    dom.document.dispatchEvent(fakeEvent("mousedown"));
    expect(handler(fakeEvent("click", { isTrusted: true }))).toBe("approved");
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});
