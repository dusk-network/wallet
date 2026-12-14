import { fingerprintPassword, fingerprintStatus, showKeyboard } from "../../platform/fingerprint.js";
import { h } from "../lib/dom.js";

/** Whether the wallet refused the password itself: a wrong one, or one that has to wait. It's said under its field. */
export const passwordRefusal = (message) => /^Incorrect password$|^Too many attempts/.test(String(message ?? ""));

/** Whether `field` (unlockPasswordField) has a password in it; where it doesn't, it says so and takes the focus. */
export function passwordTyped(field) {
  if (field.input.value) return true;
  field.error.show("Enter your password.");
  field.input.focus();
  return false;
}

/**
 * Use fingerprint, in place of the password typed in `input`, hidden till the
 * screen finds it on. `ask` brings up its prompt: the password it kept goes to
 * `use`; without one, the password, with the keyboard up, which the app's
 * focus alone doesn't bring.
 * @param {object} opts
 * @param {HTMLInputElement} opts.input
 * @param {string} [opts.title] - what the prompt says it's for
 * @param {() => boolean} opts.busy - no prompt while this says so
 * @param {() => void} [opts.onAsk] - as the prompt comes up
 * @param {(password: string) => any} opts.use
 * @param {(reason?: string) => void} [opts.onRefused] - why there's no password (fingerprint.js)
 * @returns {{ el: HTMLButtonElement, ask: () => Promise<any> }}
 */
export function fingerprintButton({ input, title, busy, onAsk, use, onRefused }) {
  const ask = async () => {
    if (busy()) return;
    onAsk?.();
    const answer = await fingerprintPassword({ title });
    if (!input.isConnected) return;
    if (answer.ok && answer.secret) return use(answer.secret);
    if (answer.reason === "invalidated" || answer.reason === "off") el.hidden = true;
    onRefused?.(answer.reason);
    input.focus();
    showKeyboard().catch(() => {});
  };
  const el = h("button", { class: "btn-outline btn-full", type: "button", text: "Use fingerprint", hidden: true, onclick: ask });
  return { el, ask };
}

/**
 * The button of a screen that does something with the password: once at a time,
 * its fields and buttons off meanwhile, what's typed gone once it's used, and a
 * refusal of the password said under its field, anything else under the form.
 *
 * @param {object} opts
 * @param {object} opts.state - the popup's, for the context it was asked in
 * @param {string} [opts.style] - the button's class
 * @param {string} [opts.text] - what the button says, and `busyText` while the wallet works on it
 * @param {string} opts.busyText
 * @param {{ input: HTMLInputElement, error: { show: Function } }} opts.pwd
 * @param {{ show: Function }} opts.err - the form's own error line
 * @param {Array<{ input: HTMLInputElement, error: { show: Function } }>} [opts.fields] - every password box
 * @param {() => boolean} [opts.check] - whether what's typed will do; it says what won't
 * @param {string} [opts.fingerprint] - what a fingerprint's prompt says, where one can stand in for the password
 * @param {(password: string) => Promise<any>} opts.ask - the wallet's answer
 * @param {boolean} [opts.keepRefused] - a refusal leaves what was typed, to put right
 * @param {string} opts.failed - what's said of a refusal without words
 * @param {(message: string) => string} [opts.refusal] - the words for the password's own refusal
 * @param {HTMLElement} [opts.page] - where the screen stays up after it: nothing's done once it's gone, or another
 *   wallet's open
 * @param {(answer: any, password: string) => any} opts.done
 * @returns {{ btn: HTMLButtonElement, fingerBtn: HTMLButtonElement | null, busy: () => boolean }} `busy`: under way,
 *   which the popup keeps the form through
 */
export function passwordAction({
  state,
  style = "btn-primary",
  text,
  busyText,
  pwd,
  err,
  fields = [pwd],
  check = () => passwordTyped(pwd),
  fingerprint,
  ask,
  keepRefused = false,
  failed,
  refusal = (message) => message,
  page,
  done,
}) {
  let busy = false;
  let asked = null;
  const use = async (password) => {
    if (busy) return;
    busy = true;
    asked = state.context;
    const said = btn.textContent;
    const hold = (on) => {
      for (const el of [btn, finger?.el, ...fields.map((field) => field.input)]) if (el) el.disabled = on;
      btn.textContent = on ? busyText : said;
    };
    const wipe = () => {
      for (const field of fields) field.input.value = "";
    };
    hold(true);
    try {
      const answer = await ask(password);
      if (!keepRefused) wipe();
      if (answer?.error) throw new Error(answer.error.message ?? failed);
      wipe();
      if (page) {
        busy = false;
        if (!page.isConnected || state.context !== asked) return;
      }
      await done(answer, password);
    } catch (e) {
      const message = e?.message ?? String(e);
      if (passwordRefusal(message)) pwd.error.show(refusal(message));
      else err.show(message);
      busy = false;
      hold(false);
    }
  };
  const btn = h("button", {
    class: `${style} btn-full`,
    type: "button",
    text,
    onclick: () => {
      err.show("");
      for (const field of fields) field.error.show("");
      if (check()) return use(pwd.input.value);
    },
  });
  const finger = fingerprint ? fingerprintButton({ input: pwd.input, title: fingerprint, busy: () => busy, onAsk: () => err.show(""), use }) : null;
  if (finger) {
    fingerprintStatus()
      .then(({ on }) => {
        if (on && pwd.input.isConnected) finger.el.hidden = false;
      })
      .catch(() => {});
  }
  return { btn, fingerBtn: finger?.el ?? null, busy: () => busy && (!page || state.context === asked) };
}
