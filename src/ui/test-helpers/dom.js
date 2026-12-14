import { vi } from "vitest";
import { fakeEvent, isShown, settle, typeInto } from "../testing/fakeDom.js";

// Count event-loop turns explicitly where a render starts another asynchronous read.
export async function flush(turns = 5) {
  for (let i = 0; i < turns; i++) await settle();
}

export function click(button) {
  button.click();
  return settle();
}

export function type(input, value) {
  typeInto(input, value);
  return settle();
}

export function visibility(doc, state) {
  doc.visibilityState = state;
  doc.dispatchEvent(fakeEvent("visibilitychange"));
}

// All three events must mask recovery words synchronously.
export const pageDepartures = (dom) => [
  () => visibility(dom.document, "hidden"),
  () => dom.window.dispatchEvent(fakeEvent("pagehide")),
  () => dom.window.dispatchEvent(fakeEvent("blur")),
];

export const mainButton = (root) => root.querySelectorAll("button.btn-primary, button.btn-destructive").find(isShown);
export const messages = (send, type) => send.mock.calls.map(([message]) => message).filter((m) => m.type === type);

export function restoreDom() {
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

// A figure exactly as written: not inside a longer number, not signed or bounded unless written so, and not followed by
// more digits, letters or a decimal part (1.0025 ≠ 11.0025, 0.005 ≠ −0.005, 2,000,000 ≠ 2,000,000.5, BNB ≠ BNBX).
export const exactly = (text) => new RegExp(`(?<![\\d.,+\\-−<>≤≥~])(?<![+\\-−<>≤≥~]\\s)${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\dA-Za-z]|[.,]\\d)`);
