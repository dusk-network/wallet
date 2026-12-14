import { fingerprintStatus, turnFingerprintOff } from "../../platform/fingerprint.js";
import { h } from "../lib/dom.js";
import { openDialog } from "./ConfirmDialog.js";
import { currentPassword, fieldLabel } from "./FormControls.js";
import { fingerprintButton, passwordTyped } from "./PasswordAction.js";
import { sendPasswordRefusal, sendPasswordWhy } from "../lib/passwordForm.js";

export { sendPasswordRefusal, sendPasswordWhy };

let closeOpen = null;

/** Ends a dialog still open, as nothing was given: a lock or a switch took it. */
export const cancelSendPassword = () => closeOpen?.(null);

/**
 * Asks for the password over whatever shows, in front of the screen's redraws:
 * Enter gives it, Escape cancels, and what's typed goes with the dialog. With
 * fingerprint unlock on (the app on a phone), a fingerprint answers it: its
 * prompt comes up as the dialog opens, Use fingerprint asks again, and the
 * password stays, the prompt's Use password bringing up the keyboard.
 *
 * @param {object} opts
 * @param {string} opts.limit - the amount chosen, in lux
 * @param {boolean} [opts.always] - it can't be counted in DUSK
 * @param {(password: string) => Promise<string>} opts.check - what the wallet
 *   gives for a right one; it throws for a wrong one, which stays to try again
 * @returns {Promise<string | null>} what `check` gave, or null when it wasn't given
 */
export function askSendPassword({ limit, always = false, check }) {
  cancelSendPassword();
  return new Promise((resolve) => {
    const { input, error } = currentPassword({ onEnter: () => submit() });
    let busy = false;
    let closed = false;
    const finish = (answer) => {
      closed = true;
      closeOpen = null;
      input.value = "";
      close();
      resolve(answer);
    };
    const cancel = h("button", { class: "btn-outline", type: "button", text: "Cancel", "data-back": "", onclick: () => finish(null) });
    const confirmBtn = h("button", { class: "btn-primary", type: "button", text: "Confirm", onclick: () => submit() });
    // The password typed, or the one a fingerprint gave (`kept`).
    const submit = async (kept = "") => {
      if (busy) return;
      if (!kept && !passwordTyped({ input, error })) return;
      busy = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = "Checking…";
      try {
        finish(await check(kept || input.value));
      } catch (e) {
        input.value = "";
        // The password the fingerprint kept is an old one: it's off now.
        if (kept && /^Incorrect password$/.test(String(e?.message ?? ""))) {
          await turnFingerprintOff().catch(() => {});
          fingerBtn.hidden = true;
          error.show("Your password changed, so fingerprint unlock is off. Enter your password.");
        } else {
          error.show(sendPasswordRefusal(e?.message));
        }
        input.focus();
      } finally {
        busy = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = "Confirm";
      }
    };
    const { el: fingerBtn, ask: byFingerprint } = fingerprintButton({ input, title: "Confirm this send", busy: () => busy || closed, use: submit });
    const title = h("h2", { class: "send-password__title", id: "send-password-title", text: "Enter your password" });
    const modal = h("div", { class: "send-password", role: "dialog", "aria-modal": "true", "aria-labelledby": "send-password-title" }, [
      title,
      h("p", { class: "settings-note", text: sendPasswordWhy({ limit, always }) }),
      fieldLabel(input, "Password"),
      input,
      error.el,
      fingerBtn,
      h("div", { class: "send-password__actions" }, [cancel, confirmBtn]),
    ]);
    closeOpen = finish;
    const close = openDialog(modal, [input, fingerBtn, cancel, confirmBtn], () => {
      if (!busy) finish(null);
    });
    fingerprintStatus()
      .then(({ on }) => {
        if (!on || closed) return;
        fingerBtn.hidden = false;
        byFingerprint();
      })
      .catch(() => {});
  });
}
