import { safeBigInt } from "../../shared/amount.js";

// Drafts currently going through beforeSend() or sendFromReview(). Keyed on
// the draft object (not a single rendered closure) so a background redraw while
// checking terms or asking the send password keeps Confirm and the gas editor
// locked on the redrawn Review too, without a deferred unmounted redraw
// clobbering the currently mounted view's draw/focus callbacks.
const submittingDrafts = new WeakSet();
const submittingGas = new WeakMap();
const activeViews = new WeakMap();
const reviewState = new WeakMap();

export const submittedGas = (draft) => (draft ? submittingGas.get(draft) : undefined);

function pruneViews(views) {
  const list = [...views];
  const lastConnected = list.findLastIndex((v) => v.connected());
  for (let i = 0; i < lastConnected; i++) {
    if (!list[i].connected()) views.delete(list[i]);
  }
}

function syncDraft(draft) {
  const views = activeViews.get(draft);
  if (!views) return;
  pruneViews(views);
  for (const view of views) view.draw();
}

function restoreFocus(draft) {
  const views = activeViews.get(draft);
  if (!views) return;
  [...views].reverse().find((v) => v.connected())?.focus?.();
}

/**
 * Invalidates any in-flight Review check/send for `state` (for example when
 * pressing Back or opening a "Leave this payment?" prompt), so a pending
 * async check cannot open a password dialog or send after leaving.
 * @param {object} state
 * @param {{ clearDraft?: boolean }} [opts]
 */
export function invalidateReview(state, { clearDraft = false } = {}) {
  const draft = clearDraft ? null : reviewState.get(state)?.draft;
  reviewState.set(state, { draft });
}

// Object identity is the review epoch. A redraw of the same draft keeps it.
// A different draft or an explicit invalidation always gets a new one, even
// if Back later returns to the very same draft and route.
export function reviewSession({ state, actions, draft, ready, onPress, beforeSend, send, readGas, capFor, covered, draw, focus, connected, submit }) {
  const ownRoute = state.route;
  if (reviewState.get(state)?.draft !== draft) reviewState.set(state, { draft });
  let superseded = false;
  const submitting = () => submittingDrafts.has(draft);
  const canSend = () => !superseded && state.route === ownRoute && !submitting() && ready();
  let views = activeViews.get(draft);
  if (!views) activeViews.set(draft, (views = new Set()));
  pruneViews(views);
  views.add({ draw, focus, connected: connected ?? (() => true) });

  async function confirm() {
    if (!canSend() || !covered()) return;
    if (onPress && !onPress()) return;
    const set = readGas();
    if (set === false) return;
    const context = state.context;
    const epoch = reviewState.get(state);
    const stillOnReview = () =>
      state.route === ownRoute && state.context === context && epoch.draft === draft && reviewState.get(state) === epoch;

    const capGas = capFor(set);
    submittingDrafts.add(draft);
    submittingGas.set(draft, set ?? { limit: "", price: "" });
    let released = false;
    const releaseDraft = () => {
      // Settlement may already have released this draft for another send.
      if (released) return;
      released = true;
      submittingDrafts.delete(draft);
      submittingGas.delete(draft);
      syncDraft(draft);
    };
    try {
      syncDraft(draft);
      // On this Review's own draft, so Back and forward keeps it.
      draft.gas = set;
      if ((beforeSend && !(await beforeSend())) || !stillOnReview()) {
        // The check is replacing or leaving Review. Keep the old button off.
        superseded = true;
        return;
      }
      const { message, summary, ...rest } = send(set || undefined, capGas);
      const sent = await submit({
        state,
        actions,
        message: { type: "DUSK_UI_SEND_TX", ...message },
        summary: { ...summary, feeCapLux: (safeBigInt(capGas?.limit, 0n) * safeBigInt(capGas?.price, 0n)).toString() },
        stillOnReview,
        afterPassword: beforeSend
          ? async () => {
              if (await beforeSend()) return true;
              superseded = true;
              return false;
            }
          : undefined,
        onSettled: () => {
          superseded = true;
          releaseDraft();
        },
        ...rest,
      });
      if (sent) superseded = true;
    } finally {
      releaseDraft();
      if (!superseded && stillOnReview()) {
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (!active || active === document.body || active.isConnected === false) {
          restoreFocus(draft);
        }
      }
    }
  }

  return { canSend, confirm, submitting };
}
