// Whether a screen is drawn with the full view's desktop layout: the full
// view (Web, the app on a desktop, the extension's expanded tab) as wide as
// its top bar shows (ui.css, 861 px). The popup, the approval window and a
// phone keep their single column.

export const DESKTOP_QUERY = "(min-width: 861px)";

/**
 * @param {{ doc?: Document, win?: Window }} [opts]
 * @returns {boolean}
 */
export function isDesktopShell({ doc = globalThis.document, win = globalThis } = {}) {
  try {
    if (!doc?.body?.classList?.contains?.("page--full")) return false;
    return Boolean(win?.matchMedia?.(DESKTOP_QUERY)?.matches);
  } catch {
    return false;
  }
}

/**
 * Calls `onChange` as the window crosses into or out of the desktop layout,
 * for the screen to be drawn again in the other one.
 * @param {() => void} onChange
 * @param {{ win?: Window }} [opts]
 */
export function onDesktopShellChange(onChange, { win = globalThis } = {}) {
  try {
    const mq = win?.matchMedia?.(DESKTOP_QUERY);
    if (typeof mq?.addEventListener === "function") mq.addEventListener("change", () => onChange());
    else mq?.addListener?.(() => onChange());
  } catch {
    // ignore
  }
}

/**
 * A desktop rail's folded state, kept per viewer on this device.
 * @param {string} key
 * @returns {boolean}
 */
export function railFolded(key) {
  try {
    return globalThis.localStorage?.getItem(`dusk_rail_${key}`) === "1";
  } catch {
    return false;
  }
}

/** Keeps a rail's folded state for next time. */
export function setRailFolded(key, folded) {
  try {
    if (folded) globalThis.localStorage?.setItem(`dusk_rail_${key}`, "1");
    else globalThis.localStorage?.removeItem(`dusk_rail_${key}`);
  } catch {
    // ignore
  }
}
