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

export const mainButton = (root) => root.querySelectorAll("button.btn-primary, button.btn-destructive").find(isShown);
export const messages = (send, type) => send.mock.calls.map(([message]) => message).filter((m) => m.type === type);

export function memoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear(),
  };
}

export function restoreDom() {
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

// A figure exactly as written: not inside a longer number, not signed or bounded unless written so, and not followed by
// more digits, letters or a decimal part (1.0025 ≠ 11.0025, 0.005 ≠ −0.005, 2,000,000 ≠ 2,000,000.5, BNB ≠ BNBX).
export const exactly = (text) => new RegExp(`(?<![\\d.,+\\-−<>≤≥~])(?<![+\\-−<>≤≥~]\\s)${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\dA-Za-z]|[.,]\\d)`);
