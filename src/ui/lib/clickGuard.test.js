import { restoreDom, visibility } from "../test-helpers/dom.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLICK_GUARD_MS, guarded, screenShown } from "./clickGuard.js";
import { fakeEvent, installFakeDom, pastClickGuard } from "../testing/fakeDom.js";

let dom;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
  dom = installFakeDom();
});

afterEach(restoreDom);

describe("clickGuard", () => {
  const advance = (ms) => vi.setSystemTime(Date.now() + ms);
  const press = (type, props) => dom.document.dispatchEvent(fakeEvent(type, props));
  const resize = () => dom.window.dispatchEvent(fakeEvent("resize"));

  function guard(isTrusted = true) {
    const onClick = vi.fn(() => "approved");
    const handler = guarded(onClick);
    let approvals = 0;
    function check(allowed) {
      const event = fakeEvent("click", { isTrusted });
      expect(handler(event)).toBe(allowed ? "approved" : undefined);
      expect(event.defaultPrevented).toBe(!allowed);
      if (allowed) approvals++;
      expect(onClick).toHaveBeenCalledTimes(approvals);
    }
    return { blocked: () => check(false), approved: () => check(true) };
  }

  // Enter in Send password, Type MAX and the gas editor all call button.click().
  it.each([true, false])("holds both pointer and programmatic clicks until the boundary (trusted %s)", (trusted) => {
    const { blocked, approved } = guard(trusted);
    screenShown();
    blocked();
    advance(CLICK_GUARD_MS - 1);
    blocked();
    advance(1);
    approved();
  });

  function viewport() {
    const listeners = [];
    dom.window.visualViewport = { addEventListener: (type, fn) => listeners.push({ type, fn }) };
    return listeners;
  }

  it.each(["focus", "pageshow", "resize", "visualViewport"])("re-arms on %s", (source) => {
    const listeners = viewport();
    const { blocked, approved } = guard();
    screenShown();
    pastClickGuard();
    if (source === "visualViewport") {
      for (const { type, fn } of listeners) if (type === "resize") fn(fakeEvent(type));
    } else dom.window.dispatchEvent(fakeEvent(source));
    blocked();
    pastClickGuard();
    approved();
  });

  it("re-arms on returning to visible, but not when going hidden", () => {
    const { blocked, approved } = guard();
    screenShown();
    pastClickGuard();
    dom.document.hidden = true;
    visibility(dom.document, "hidden");
    approved();
    dom.document.hidden = false;
    visibility(dom.document, "visible");
    blocked();
    pastClickGuard();
    approved();
  });

  it("attaches window/document/visualViewport listeners only once per document", () => {
    const listeners = viewport();
    const counts = () => [dom.window._listeners.length, dom.document._listeners.length, listeners.length];
    screenShown();
    const first = counts();
    expect(first.every(Boolean)).toBe(true);
    screenShown();
    screenShown();
    expect(counts()).toEqual(first);
  });

  it("rejects press-and-hold clicks (mousedown or Space) started inside the cooldown and released after", () => {
    const { blocked, approved } = guard();

    screenShown();
    advance(20);
    press("mousedown");

    // Released well past CLICK_GUARD_MS: still rejected because press began during cooldown.
    advance(CLICK_GUARD_MS + 200);
    blocked();

    // Same for Space press-and-hold starting during cooldown.
    screenShown();
    advance(10);
    press("keydown", { key: " ", repeat: false });
    advance(CLICK_GUARD_MS + 200);
    blocked();

    // Fresh press after cooldown succeeds.
    press("mousedown");
    approved();
  });

  it("rejects press-and-hold started before a focus/resize re-arm and held-Enter auto-repeat", () => {
    const { blocked, approved } = guard();

    screenShown();
    pastClickGuard();

    // Pointer press begins before resize re-arms the guard, then releases after cooldown.
    press("pointerdown");
    advance(30);
    resize();
    advance(CLICK_GUARD_MS + 100);
    blocked();

    // Held Enter auto-repeat crossing the cooldown boundary must never approve.
    screenShown();
    advance(10);
    press("keydown", { key: "Enter", repeat: false });
    blocked();
    advance(CLICK_GUARD_MS + 10);
    press("keydown", { key: "Enter", repeat: true });
    blocked();

    // Releasing Enter and pressing freshly after cooldown succeeds.
    press("keyup", { key: "Enter" });
    press("keydown", { key: "Enter", repeat: false });
    approved();
  });

  it("rejects mobile touch press-and-hold even when compatibility mousedown fires on touchend", () => {
    const { blocked, approved } = guard();

    // 1. Touch press starts inside cooldown (150ms), lifts at 615ms; browser fires
    //    compatibility mousedown right before click (with sourceCapabilities.firesTouchEvents).
    screenShown();
    advance(150);
    press("pointerdown", { pointerType: "touch" });
    press("touchstart");

    advance(465);
    press("mousedown", { sourceCapabilities: { firesTouchEvents: true } });
    blocked();

    // 2. Touch press starts before a resize re-arm, lifts >500ms after re-arm, and
    //    compatibility mousedown arrives WITHOUT sourceCapabilities (Safari/Firefox Mobile).
    screenShown();
    pastClickGuard();
    press("pointerdown", { pointerType: "touch" });
    advance(50);
    resize();
    advance(CLICK_GUARD_MS + 150);
    press("mousedown");
    blocked();

    // 3. Fresh touch tap after cooldown succeeds, and a subsequent mouse click also succeeds.
    press("click"); // clears previous rejected press on bubble
    press("pointerdown", { pointerType: "touch" });
    press("touchstart");
    press("mousedown", { sourceCapabilities: { firesTouchEvents: true } });
    approved();

    press("pointerdown", { pointerType: "mouse" });
    press("mousedown");
    approved();
  });
});
