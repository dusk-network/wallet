// A button that sends, stakes, signs or approves ignores a click, and the
// Enter that clicks it, for a moment after its screen appears — or after the
// window regains focus, returns to sight, or changes size: a double-click on
// Review or Next, or on a site that opened, focused, or uncovered an approval
// window, mustn't land on it. It looks as it always does meanwhile, neither
// disabled nor greyed.

export const CLICK_GUARD_MS = 500;

// When the screen on show in a window appeared (or regained focus, returned to
// visibility, or resized), by its document. The popup marks each new screen,
// not a redraw of the same one; an approval window marks each screen it shows.
const shownAt = new WeakMap();

function mark(doc) {
  if (doc) shownAt.set(doc, Date.now());
}

function watchOnce(doc) {
  if (!doc || shownAt.has(doc)) return;
  const rearm = () => mark(doc);
  doc.addEventListener?.("visibilitychange", () => {
    if (!doc.hidden && doc.visibilityState !== "hidden") rearm();
  });
  const win = doc.defaultView ?? globalThis.window;
  if (typeof win?.addEventListener === "function") {
    win.addEventListener("focus", rearm);
    win.addEventListener("pageshow", rearm);
    win.addEventListener("resize", rearm);
  }
  win?.visualViewport?.addEventListener?.("resize", rearm);
}

/** A new screen is up: its confirm waits CLICK_GUARD_MS for a click. */
export function screenShown() {
  const doc = globalThis.document;
  if (!doc) return;
  watchOnce(doc);
  mark(doc);
}

/**
 * `onClick` for a confirm button: ignores any click within CLICK_GUARD_MS of
 * its screen appearing, regaining focus, returning to visibility, or resizing.
 * @param {(event: Event) => unknown} onClick
 */
export function guarded(onClick) {
  return function guardedClick(event) {
    if (Date.now() - (shownAt.get(globalThis.document) ?? Number.NEGATIVE_INFINITY) < CLICK_GUARD_MS) {
      event?.preventDefault?.();
      return undefined;
    }
    return onClick.call(this, event);
  };
}
