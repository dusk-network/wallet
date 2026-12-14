import { h } from "../lib/dom.js";
import { guarded } from "../lib/clickGuard.js";
import { reviewActions, submitOnGasEnter } from "../components/FormControls.js";
import { payGuard, reviewGas } from "../components/NetworkGas.js";
import { kv } from "../components/KvRow.js";
import { withReviewWallet } from "../components/ProfileName.js";
import { subnav } from "../components/Subnav.js";
import { sendFromReview } from "./views/sent.js";
import { invalidateReview, reviewSession, submittedGas } from "./reviewSession.js";

export { invalidateReview };

export function reviewHead(kind, amount, unit, ...lines) {
  return h("div", { class: "review-head" }, [
    h("div", { class: "review-kind", text: kind }),
    h("div", { class: "balance-amount" }, [amount, unit ? h("span", { class: "balance-unit", text: ` ${unit}` }) : null]),
    ...lines,
  ]);
}

export function reviewProfile(label, name, review, rail) {
  return kv(label, h("span", {}, [withReviewWallet(name, review), h("span", { class: "kv-muted", text: ` · ${rail}` })]));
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
  const { defaultGas, editor, error, sayError, readGas } = reviewGas({ ...gas, ov, actions, gas: submittedGas(draft) ?? draft.gas });
  let pay;
  let submitting = () => false;
  const sync = () => {
    pay?.draw();
    editor.disabled = submitting();
  };
  const session = reviewSession({
    state, actions, draft, ready, onPress, beforeSend, send, readGas,
    capFor: (set) => set ?? (emptyGas ? emptyGas(editor) : editor.networkGas ?? defaultGas),
    covered: () => pay.covered(),
    draw: sync,
    connected: () => confirmBtn.isConnected !== false,
    focus: () => {
      if (!confirmBtn.disabled && confirmBtn.isConnected !== false) confirmBtn.focus();
    },
    submit: sendFromReview,
  });
  submitting = session.submitting;
  const { canSend, confirm } = session;
  // What pays covers it, with the fee as Custom fee changes it.
  pay = payGuard({ ...pays, editor, button: confirmBtn, ready: canSend });
  editor.disabled = submitting();
  confirmBtn.addEventListener("click", guarded(confirm));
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
