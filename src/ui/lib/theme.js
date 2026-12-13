// Applies Settings' Appearance to the page: <html data-theme="light|dark">,
// which public/ui.css reads, kept in step with the system's own choice while
// it's System, and with the other pages through the localStorage mirror that
// public/theme-init.js reads before each page paints.

import { THEME_STORAGE_KEY, normalizeTheme, resolveTheme } from "../../shared/theme.js";

const DARK_QUERY = "(prefers-color-scheme: dark)";

function systemDark(win) {
  try {
    return Boolean(win?.matchMedia?.(DARK_QUERY)?.matches);
  } catch {
    return false;
  }
}

/**
 * The choice kept on this device for the pages, else System.
 * @param {Window} [win]
 * @returns {"system" | "light" | "dark"}
 */
export function readThemeMirror(win = globalThis) {
  try {
    return normalizeTheme(win?.localStorage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function writeThemeMirror(pref, win) {
  try {
    if (win?.localStorage?.getItem(THEME_STORAGE_KEY) !== pref) win?.localStorage?.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // No storage: this page still shows it.
  }
}

/**
 * Shows a choice on the page, and keeps it for the next page to paint with.
 * @param {unknown} pref - "system" | "light" | "dark"
 * @param {{ doc?: Document, win?: Window, mirror?: boolean }} [opts]
 * @returns {"light" | "dark"} the look shown
 */
export function applyTheme(pref, { doc = globalThis.document, win = globalThis, mirror = true } = {}) {
  const chosen = normalizeTheme(pref);
  const look = resolveTheme(chosen, systemDark(win));
  const root = doc?.documentElement;
  if (root) {
    if (root.getAttribute?.("data-theme") !== look) root.setAttribute?.("data-theme", look);
    if (root.getAttribute?.("data-theme-pref") !== chosen) root.setAttribute?.("data-theme-pref", chosen);
  }
  if (mirror) writeThemeMirror(chosen, win);
  return look;
}

/** The choice the page shows now. */
export function currentThemePref(doc = globalThis.document, win = globalThis) {
  const shown = doc?.documentElement?.getAttribute?.("data-theme-pref");
  return shown ? normalizeTheme(shown) : readThemeMirror(win);
}

let installed = false;

/**
 * Applies the kept choice, then follows the system while it's System, and
 * another page's change through the mirror. Once per page.
 * @param {{ doc?: Document, win?: Window }} [opts]
 */
export function installTheme({ doc = globalThis.document, win = globalThis } = {}) {
  applyTheme(readThemeMirror(win), { doc, win, mirror: false });
  if (installed) return;
  installed = true;
  try {
    const mq = win?.matchMedia?.(DARK_QUERY);
    const follow = () => {
      if (currentThemePref(doc, win) === "system") applyTheme("system", { doc, win, mirror: false });
    };
    if (typeof mq?.addEventListener === "function") mq.addEventListener("change", follow);
    else mq?.addListener?.(follow);
  } catch {
    // ignore
  }
  try {
    win?.addEventListener?.("storage", (event) => {
      if (event?.key === THEME_STORAGE_KEY) applyTheme(event.newValue, { doc, win, mirror: false });
    });
  } catch {
    // ignore
  }
}

/**
 * The choice Settings has, as the wallet read it: shown, and kept for the
 * next page, where it isn't already.
 * @param {unknown} pref
 */
export function syncThemeSetting(pref, opts) {
  if (pref === undefined || pref === null) return;
  const chosen = normalizeTheme(pref);
  if (chosen !== currentThemePref(opts?.doc, opts?.win) || readThemeMirror(opts?.win) !== chosen) applyTheme(chosen, opts);
}
