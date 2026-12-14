import { safeBigInt } from "../../shared/amount.js";
import { h } from "../lib/dom.js";
import { guarded } from "../lib/clickGuard.js";
import { reviewActions, submitOnGasEnter } from "../components/FormControls.js";
import { payGuard, reviewGas } from "../components/NetworkGas.js";
import { subnav } from "../components/Subnav.js";
import { sendFromReview } from "./views/sent.js";

// Drafts currently going through beforeSend() or sendFromReview(). Keyed on
// the draft object (not a single rendered closure) so a background redraw while
// checking terms or asking the send password keeps Confirm disabled on the
// redrawn Review too, and activeDraw re-evaluates whichever Review is mounted
// if submission aborts back to Review (e.g. send-password prompt cancelled).
const submittingDrafts = new WeakSet();
const activeDraw = new WeakMap();
const reviewState = new WeakMap();

/**
 * Invalidates any in-flight Review check/send for `state` (for example when
 * pressing Back or opening a "Leave this payment?" prompt), so a pending
 * async check cannot open a password dialog or send after leaving.
 * @param {object} state
 * @param {{ clearDraft?: boolean }} [opts]
 */
export function invalidateReview(state, { clearDraft = false } = {}) {
  const cur = reviewState.get(state);
  reviewState.set(state, {
    draft: clearDraft ? null : (cur?.draft ?? null),
    epoch: (cur?.epoch ?? 0) + 1,
  });
}

/**
 * What every Review shares, Send's, Staking's, Sozu's, Shield's and a token's:
 * its Back, its fee (the network's gas price by default, Custom fee for gas of
 * your own), whether the balance covers it, and Confirm, which ignores a click
 * for a moment once the Review is up (clickGuard.js), sends once, and keeps
 * the gas it went with on the draft. Back returns to the form with the draft,
 * so a Review has no Cancel.
 *
 * @param {object} opts
 * @param {object} opts.state
 * @param {object} opts.actions
 * @param {object} opts.ov
 * @param {object} opts.draft - what's reviewed; `gas` is kept on it
 * @param {string} opts.formRoute - where Back goes
 * @param {string} opts.confirmText
 * @param {object} opts.gas - the transaction's, for reviewGas
 * @param {{ availableLux: bigint | null, sendsLux?: bigint, shielded?: boolean }} opts.pays - for payGuard
 * @param {() => boolean} [opts.ready] - whether all but the balance and the gas lets it go
 * @param {() => boolean} [opts.onPress] - asked as Confirm is pressed, before its gas is read: false goes no further
 * @param {() => Promise<boolean>} [opts.beforeSend] - asked once its gas is on the draft: false sends nothing
 * @param {(editor: HTMLElement) => object} [opts.emptyGas] - the gas counted for fields left empty, where it isn't the
 *   wallet's default for the transaction
 * @param {(gas: object | undefined, capGas: object | null) => object} opts.send - what goes to sendFromReview, for the
 *   gas set (undefined for the wallet's own) and the gas its fee is at most counted by
 * @returns {{ nav: HTMLElement, gasEditor: HTMLElement, sayError: (text?: string) => void, end: (...reasons: Array<HTMLElement | null>) => HTMLElement }}
 *   `sayError`: why it can't go, above Confirm; `end`: Confirm, under what holds it
 */
export function txReview({ state, actions, ov, draft, formRoute, confirmText, gas, pays, ready = () => true, onPress, beforeSend, emptyGas, send }) {
  const confirmBtn = h("button", { class: "btn-primary", text: confirmText });
  const { defaultGas, editor, error, sayError, readGas } = reviewGas({ ...gas, ov, actions, gas: draft.gas });
  const ownRoute = state.route;
  const prevReview = reviewState.get(state);
  const epoch = prevReview ? (prevReview.draft === draft ? prevReview.epoch : prevReview.epoch + 1) : 1;
  reviewState.set(state, { draft, epoch });
  let superseded = false;
  const canSend = () => !superseded && state.route === ownRoute && !submittingDrafts.has(draft) && ready();
  // What pays covers it, with the fee as Custom fee changes it.
  const pay = payGuard({ ...pays, editor, button: confirmBtn, ready: canSend });
  activeDraw.set(draft, pay.draw);

  confirmBtn.addEventListener("click", guarded(async () => {
    if (!canSend() || !pay.covered()) return;
    if (onPress && !onPress()) return;
    const set = readGas();
    if (set === false) return;
    const startContext = state.context;
    const pressEpoch = reviewState.get(state)?.epoch ?? epoch;
    const stillThisReview = () => {
      const cur = reviewState.get(state);
      return state.route === ownRoute && state.context === startContext && cur?.draft === draft && cur?.epoch === pressEpoch;
    };
    submittingDrafts.add(draft);
    confirmBtn.disabled = true;
    let abortedBeforeSend = false;
    let sentOk = false;
    let released = false;
    const releaseDraft = () => {
      if (released) return;
      released = true;
      submittingDrafts.delete(draft);
      activeDraw.get(draft)?.();
    };
    try {
      // On this Review's own draft, so Back and forward keeps it.
      draft.gas = set;
      const capGas = set ?? (emptyGas ? emptyGas(editor) : defaultGas);
      if (beforeSend && !(await beforeSend())) {
        // Callers returning false are replacing or leaving this Review: keep the
        // old Confirm locked until its replacement is drawn.
        abortedBeforeSend = true;
        return;
      }
      if (!stillThisReview()) {
        abortedBeforeSend = true;
        return;
      }
      const { message, summary, ...rest } = send(set || undefined, capGas);
      const sent = await sendFromReview({
        state,
        actions,
        message: { type: "DUSK_UI_SEND_TX", ...message },
        summary: { ...summary, feeCapLux: (safeBigInt(capGas?.limit, 0n) * safeBigInt(capGas?.price, 0n)).toString() },
        stillOnReview: stillThisReview,
        afterPassword: beforeSend
          ? async () => {
              if (await beforeSend()) return true;
              abortedBeforeSend = true;
              return false;
            }
          : undefined,
        onSettled: () => {
          superseded = true;
          releaseDraft();
        },
        ...rest,
      });
      sentOk = Boolean(sent);
    } finally {
      if (abortedBeforeSend || sentOk) superseded = true;
      releaseDraft();
    }
  }));
  submitOnGasEnter(editor, confirmBtn, { ready: () => canSend() && pay.covered() });

  return {
    nav: subnav({
      title: "Review",
      onBack: () => {
        invalidateReview(state, { clearDraft: true });
        state.route = formRoute;
        actions?.render?.().catch(() => {});
      },
    }),
    gasEditor: editor,
    sayError,
    end: (...reasons) => reviewActions(confirmBtn, ...reasons, error, pay.el),
  };
}
