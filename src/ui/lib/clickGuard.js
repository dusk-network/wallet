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

// When the current pointer or activation-key press began, by document. A click
// whose press started inside the cooldown (mouse/Space press-and-hold) or from
// a held key auto-repeat must not approve on release after CLICK_GUARD_MS.
const lastPress = new WeakMap();

const isActivationKey = (key) => key === "Enter" || key === " ";

function mark(doc) {
  if (doc) shownAt.set(doc, Date.now());
}

function watchOnce(doc) {
  if (!doc || shownAt.has(doc)) return;
  const rearm = () => mark(doc);
  doc.addEventListener?.("visibilitychange", () => {
    if (!doc.hidden && doc.visibilityState !== "hidden") rearm();
  });
  const recordPointerPress = (event) => {
    const prev = lastPress.get(doc);
    if (event?.type === "mousedown") {
      // Touch browsers emit a compatibility mousedown AFTER touchend right before
      // click; never let it overwrite the earlier pointerdown/touchstart time.
      if (event.sourceCapabilities?.firesTouchEvents || prev?.source === "touch") return;
    }
    const source =
      event?.type === "touchstart" || event?.pointerType === "touch" ? "touch" : "pointer";
    // Keep the earliest press start when touchstart immediately follows pointerdown.
    if (source === "touch" && event?.type === "touchstart" && prev?.source === "touch" && Date.now() - prev.at < 50) {
      return;
    }
    lastPress.set(doc, { at: Date.now(), repeat: false, source });
  };
  doc.addEventListener?.("pointerdown", recordPointerPress, true);
  doc.addEventListener?.("touchstart", recordPointerPress, true);
  doc.addEventListener?.("mousedown", recordPointerPress, true);
  doc.addEventListener?.(
    "keydown",
    (event) => {
      if (!isActivationKey(event?.key)) return;
      lastPress.set(
        doc,
        event.repeat
          ? { at: Number.NEGATIVE_INFINITY, repeat: true }
          : { at: Date.now(), repeat: false }
      );
    },
    true
  );
  // Clear a completed non-repeat press after target/bubble click handlers have
  // checked it, and clear a held-Enter repeat once the key is released.
  doc.addEventListener?.("click", () => {
    const press = lastPress.get(doc);
    if (press && !press.repeat) lastPress.delete(doc);
  });
  doc.addEventListener?.("keyup", (event) => {
    if (event?.key !== "Enter") return;
    const press = lastPress.get(doc);
    if (press?.repeat) lastPress.delete(doc);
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
 * its screen appearing, regaining focus, returning to visibility, or resizing,
 * as well as clicks whose press started inside the cooldown or via key repeat.
 * @param {(event: Event) => unknown} onClick
 */
export function guarded(onClick) {
  return function guardedClick(event) {
    const doc = globalThis.document;
    const start = shownAt.get(doc) ?? Number.NEGATIVE_INFINITY;
    const press = lastPress.get(doc);
    if (
      Date.now() - start < CLICK_GUARD_MS ||
      (press && (press.repeat || press.at - start < CLICK_GUARD_MS))
    ) {
      event?.preventDefault?.();
      return undefined;
    }
    return onClick.call(this, event);
  };
}
