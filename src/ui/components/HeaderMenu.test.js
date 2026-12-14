import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeEvent, installFakeDom, press } from "../testing/fakeDom.js";
import { createHeaderMenu } from "./HeaderMenu.js";

let dom;
let body;
let button;
let el;

// A 200 × 100 menu under a button at 350,40, in a 400 × 600 window.
beforeEach(() => {
  dom = installFakeDom();
  body = dom.document.body;
  button = dom.document.createElement("button");
  button.getBoundingClientRect = () => ({ left: 350, right: 390, top: 10, bottom: 40 });
  el = dom.document.createElement("div");
  Object.assign(el, { offsetWidth: 200, offsetHeight: 100 });
  const list = dom.document.createElement("div");
  list.setAttribute("role", "menu");
  for (const checked of ["false", "true"]) {
    const item = dom.document.createElement("button");
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", checked);
    list.appendChild(item);
  }
  el.appendChild(list);
  body.replaceChildren(button, dom.document.createElement("main"));
});
afterEach(() => vi.unstubAllGlobals());

const expanded = () => button.getAttribute("aria-expanded");
const at = () => [el.style.left, el.style.top, el.style.maxHeight || ""];

describe("a header menu", () => {
  it.each([
    ["a click outside it", () => body.querySelector("main").dispatchEvent(fakeEvent("mousedown", { bubbles: true }))],
    ["Escape", () => press(dom.document.activeElement, "Escape")],
    ["Escape with the focus elsewhere", () => dom.document.dispatchEvent(fakeEvent("keydown", { key: "Escape" }))],
    ["Tab", () => press(dom.document.activeElement, "Tab")],
    ["a resize", () => window.dispatchEvent(fakeEvent("resize"))],
  ])("closes on %s, and its button says whether it's open", (_, leave) => {
    const menu = createHeaderMenu();
    menu.show(button, el);
    expect([menu.isOpen, el.isConnected, expanded()]).toEqual([true, true, "true"]);
    expect(dom.document.activeElement).toBe(el.querySelector("[aria-checked=true]"));
    // A press in it, or on its button, which closes it itself, isn't outside.
    el.querySelector("button").dispatchEvent(fakeEvent("mousedown", { bubbles: true }));
    button.dispatchEvent(fakeEvent("mousedown", { bubbles: true }));
    expect(menu.isOpen).toBe(true);
    leave();
    expect([menu.isOpen, el.isConnected, expanded()]).toEqual([false, false, "false"]);
  });

  it("hangs under its button inside the window, and over it where there's no room under", () => {
    const menu = createHeaderMenu();
    menu.show(button, el);
    // Its 260 at least, 8 from the window's edge.
    expect(at()).toEqual(["132px", "48px", ""]);
    menu.close();
    button.getBoundingClientRect = () => ({ left: 20, right: 60, top: 550, bottom: 580 });
    menu.show(button, el);
    expect(at()).toEqual(["20px", "442px", ""]);
  });

  it("stays clear of what the window's edges cover, and scrolls within what they leave", () => {
    const menu = createHeaderMenu({ insets: () => ({ top: 30, right: 40, bottom: 50, left: 10 }) });
    menu.show(button, el);
    expect(at()).toEqual(["92px", "48px", "calc(100vh - 96px)"]);
    menu.close();
    // Room under it but for the bar at the window's bottom.
    button.getBoundingClientRect = () => ({ left: 2, right: 60, top: 420, bottom: 440 });
    menu.show(button, el);
    expect(at()).toEqual(["18px", "312px", "calc(100vh - 96px)"]);
  });
});
