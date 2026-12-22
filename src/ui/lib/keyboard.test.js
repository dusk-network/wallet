import { afterEach, describe, expect, it, vi } from "vitest";
import { installKeyboardRoom } from "./keyboard.js";
import { fakeEvent, installFakeDom } from "../testing/fakeDom.js";
import { restoreDom } from "../test-helpers/dom.js";

afterEach(() => {
  vi.useRealTimers();
  restoreDom();
});

function makePhoneEnv({ width, height, orientation }) {
  const dom = installFakeDom();
  const root = dom.document.documentElement;
  root.clientHeight = height;
  Object.assign(dom.window, {
    document: dom.document,
    innerWidth: width,
    innerHeight: height,
    navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1" },
    screen: { orientation: { type: orientation } },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
  });
  const input = dom.document.createElement("input");
  input.setAttribute("type", "password");
  const button = dom.document.createElement("button");
  dom.document.body.append(input, button);
  installKeyboardRoom({ win: dom.window });
  return { dom, root, input, button };
}

describe("keyboard room sideways handling", () => {
  it("never marks a portrait viewport sideways even when host screen.orientation reports landscape", () => {
    const { dom, root, input } = makePhoneEnv({ width: 390, height: 664, orientation: "landscape-primary" });
    input.focus();
    dom.document.dispatchEvent(fakeEvent("focusin", { target: input }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(false);

    // Turning to a genuinely landscape viewport with the same host orientation DOES mark sideways.
    dom.window.innerWidth = 844;
    dom.window.innerHeight = 390;
    root.clientHeight = 390;
    dom.document.dispatchEvent(fakeEvent("focusin", { target: input }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
  });

  it("defers clearing data-typing-sideways across pointerdown -> focusout until after pointerup/click", () => {
    vi.useFakeTimers();
    const { dom, root, input, button } = makePhoneEnv({ width: 844, height: 390, orientation: "landscape-primary" });

    input.focus();
    dom.document.dispatchEvent(fakeEvent("focusin", { target: input }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);

    // Tapping a button blurs the input before mouseup/click; layout must stay put until the tap finishes.
    dom.document.dispatchEvent(fakeEvent("pointerdown", { target: button }));
    button.focus();
    dom.document.dispatchEvent(fakeEvent("focusout", { target: input, relatedTarget: button }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);

    dom.window.dispatchEvent(fakeEvent("pointerup", { target: button }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
    dom.window.dispatchEvent(fakeEvent("click", { target: button }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(root.hasAttribute("data-typing-sideways")).toBe(false);

    // Touch order (WebKit/iOS): pointerdown -> pointerup -> mousedown -> focusout -> click.
    input.focus();
    dom.document.dispatchEvent(fakeEvent("focusin", { target: input }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);

    dom.document.dispatchEvent(fakeEvent("pointerdown", { target: button }));
    dom.window.dispatchEvent(fakeEvent("pointerup", { target: button }));
    // Compatibility mouse/focusout arrives asynchronously after pointerup; must stay deferred until click.
    vi.advanceTimersByTime(50);
    button.focus();
    dom.document.dispatchEvent(fakeEvent("focusout", { target: input, relatedTarget: button }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
    dom.window.dispatchEvent(fakeEvent("click", { target: button }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(root.hasAttribute("data-typing-sideways")).toBe(false);

    // If no click ever follows pointerup (e.g. a cancelled drag), the fallback timer still clears.
    input.focus();
    dom.document.dispatchEvent(fakeEvent("focusin", { target: input }));
    dom.document.dispatchEvent(fakeEvent("pointerdown", { target: button }));
    dom.window.dispatchEvent(fakeEvent("pointerup", { target: button }));
    button.focus();
    dom.document.dispatchEvent(fakeEvent("focusout", { target: input, relatedTarget: button }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
    vi.advanceTimersByTime(500);
    expect(root.hasAttribute("data-typing-sideways")).toBe(false);

    // A non-pointer blur (e.g. dismissing the keyboard) still clears synchronously.
    input.focus();
    dom.document.dispatchEvent(fakeEvent("focusin", { target: input }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(true);
    input.blur();
    dom.document.dispatchEvent(fakeEvent("focusout", { target: input, relatedTarget: null }));
    expect(root.hasAttribute("data-typing-sideways")).toBe(false);
  });
});
