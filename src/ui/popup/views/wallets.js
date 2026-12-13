// Settings' screens for the wallets here: removing one, a new password for all
// of them, and the password again on big sends. Each asks for the password, says
// under its field what's wrong, and goes back to Settings once done.

import { formatLuxForInput, parseDuskToLux, amountForInput } from "../../../shared/amount.js";
import { walletLabel } from "../../../shared/wallets.js";
import { h } from "../../lib/dom.js";
import { HOLD_TO_SHOW_TEXT, holdToShow, onPageAway } from "../../lib/pageAway.js";
import { isFirefoxAndroid } from "../../lib/device.js";
import { shortAddress } from "../../lib/strings.js";
import { decimalInput, fieldError, fieldLabel, formError, newPasswordField, passwordForm, passwordInput, unlockPasswordField } from "../../components/FormControls.js";
import { passwordAction, passwordTyped } from "../../components/PasswordAction.js";
import { PHRASE_WARNING, srpGridEl } from "./onboarding.js";
import { PHRASE_MATCHES_TEXT, createWordCheck, wordsMismatch } from "../../components/WordCheck.js";
import { wordPlaces } from "../../../shared/recoveryWords.js";
import { subnav } from "../../components/Subnav.js";
import { isExtensionRuntime } from "../../../platform/runtime.js";
import { platform } from "../../../platform/index.js";
import { switchContext } from "../context.js";
import { fingerprintStatus, turnFingerprintOff, turnFingerprintOn } from "../../../platform/fingerprint.js";
import { focusOnOpen } from "../../lib/focusOnOpen.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

function passwordField({ label, onEnter }) {
  const input = passwordInput({ autocomplete: "current-password", onEnter });
  const error = fieldError(input);
  input.addEventListener("input", () => error.show(""));
  return { input, error, els: [fieldLabel(input, label), input, error.el] };
}

const backToSettings = (state, actions) => {
  state.route = "options";
  state.walletRemove = null;
  actions?.render?.()?.catch?.(() => {});
};

/**
 * Remove one wallet, as Settings chose it (state.walletRemove, its key): what
 * goes, and the password. The others stay as they are.
 */
export function removeWalletView(ov, { state, actions } = {}) {
  const wallets = Array.isArray(ov?.wallets) ? ov.wallets : [];
  const wallet = wallets.find((w) => w.key === state.walletRemove);
  if (!wallet || wallets.length < 2) {
    state.route = "options";
    state.walletRemove = null;
    return [];
  }
  const name = walletLabel(wallet);
  const account = String(wallet.accounts?.[0] ?? wallet.walletId ?? "");
  // The password the wallets share, named for what it is.
  const pwd = unlockPasswordField({ onEnter: () => btn.click() });
  const err = formError();
  const { btn, busy } = passwordAction({
    state,
    style: "btn-destructive",
    text: "Remove wallet",
    busyText: "Removing…",
    pwd,
    err,
    failed: "Couldn't remove the wallet",
    ask: (password) => {
      // The wallet open now may be the one going: whatever began on it is for nothing.
      if (wallet.active) switchContext(state);
      return actions?.send?.({ type: "DUSK_UI_REMOVE_WALLET", walletKey: wallet.key, password });
    },
    done: () => {
      actions?.showToast?.(`${name} removed.`);
      state.needsRefresh = true;
      backToSettings(state, actions);
    },
  });

  // `busy`: a removal under way, which the popup keeps the form through.
  return Object.assign([
    subnav({ title: "Remove wallet", onBack: () => backToSettings(state, actions) }),
    h("div", { class: "row onboard-form" }, [
      // Which wallet, by its first profile's account too: names can be alike.
      account ? h("p", { class: "settings-profile-line", text: `${name} · ${shortAddress(account)}` }) : null,
      h("p", {
        class: "auth-lead",
        text: `This removes ${name} from this device: its recovery phrase, contacts, activity and connected sites. Your other wallets stay as they are.`,
      }),
      h("p", { class: "settings-note", text: "Your funds stay on Dusk. The recovery phrase brings this wallet back." }),
      ...pwd.els,
      err.el,
      btn,
    ]),
  ], { busy });
}

/** What a reset takes with the wallets: the app has no connected sites. */
export const resetKeptText = () => (platform.capabilities.dapp ? "contacts, names, activity and connected sites" : "contacts, names and activity");

/**
 * Reset, as Settings chose it: every wallet here goes, so the password first,
 * as for removing one, or in the app with fingerprint unlock on, a
 * fingerprint. Locked or not: the wallet checks it against the vault. Only
 * here, where it's done, it says what goes, and that only each wallet's
 * recovery phrase gets the funds back.
 */
export function resetWalletView(ov, { state, actions } = {}) {
  // On standalone web, bind the reset confirmation to the vault revision observed when
  // the form opened so a stale tab cannot erase a replacement vault restored in another tab.
  let resetVaultRevision = "";
  if (IS_WEB_BUILD) {
    const rev = ov?.vaultRevision ?? state?.overview?.vaultRevision;
    if (typeof rev === "string") resetVaultRevision = rev;
  }
  const pwd = unlockPasswordField({ onEnter: () => btn.click() });
  const err = formError();
  // With a fingerprint in place of the password, where it's on: the password it kept.
  const { btn, fingerBtn, busy } = passwordAction({
    state,
    style: "btn-destructive",
    text: "Reset wallet",
    busyText: "Resetting…",
    pwd,
    err,
    fingerprint: "Reset wallet",
    failed: "Wallet reset failed",
    ask: (password) => {
      switchContext(state);
      const payload = { type: "DUSK_UI_RESET_WALLET", password };
      if (IS_WEB_BUILD && resetVaultRevision) payload.expectedVaultRevision = resetVaultRevision;
      return actions?.send?.(payload);
    },
    done: async () => {
      // No wallet, no password to keep for a fingerprint.
      await turnFingerprintOff();
      actions?.showToast?.("Wallet reset. Import again to continue.", 2500);
      state.route = "home";
      state.needsRefresh = true;
      await actions?.render?.({ forceRefresh: true });
    },
  });
  focusOnOpen(pwd.input);

  return Object.assign([
    subnav({ title: "Reset wallet", onBack: () => backToSettings(state, actions) }),
    h("div", { class: "row onboard-form" }, [
      h("p", {
        class: "auth-lead",
        text: `Removes every wallet here, with its ${resetKeptText()}. Funds stay on Dusk; you need each wallet's recovery phrase to get them back.`,
      }),
      ...pwd.els,
      err.el,
      btn,
      fingerBtn,
    ]),
  ], { busy });
}

/**
 * The open wallet's recovery phrase, again, from the app's Settings and from
 * Show my recovery words after a check: the password first, or a fingerprint
 * where it's on; then its words, till the screen is left, hidden with Hide
 * and the moment the page is out of sight, before a switcher or a tab list
 * takes its picture of them (pageAway.js), till Reveal; in Firefox for
 * Android, whose switcher has its picture before the page hears it's
 * leaving, shown only while Hold to show words is held. Nothing of them is
 * kept.
 */
export function recoveryPhraseView(ov, { state, actions } = {}) {
  const pwd = unlockPasswordField({ onEnter: () => btn.click() });
  const err = formError();
  const wallets = Array.isArray(ov?.wallets) ? ov.wallets : [];
  const open = wallets.length > 1 ? wallets.find((w) => w.key === ov?.walletKey) : null;
  const page = h("div", { class: "row onboard-form" });
  const words = (mnemonic) => {
    const hold = isFirefoxAndroid();
    const shown = srpGridEl(mnemonic, { blurred: hold });
    const grid = shown.querySelector(".srp-grid");
    const reveal = (on) => {
      grid?.classList.toggle("srp-grid--blur", !on);
      if (!hold) toggle.textContent = on ? "Hide" : "Reveal";
    };
    const toggle = h("button", { class: "mini-btn", type: "button", text: hold ? HOLD_TO_SHOW_TEXT : "Hide" });
    if (hold) holdToShow(toggle, reveal);
    else toggle.onclick = () => reveal(Boolean(grid?.classList.contains("srp-grid--blur")));
    onPageAway(() => reveal(false), shown);
    return [
      open ? h("p", { class: "settings-profile-line", text: walletLabel(open) }) : null,
      h("p", { class: "auth-lead", text: `This wallet's ${mnemonic.trim().split(/\s+/).length} words, in order.` }),
      h("p", { class: "phrase-warning", text: PHRASE_WARNING }),
      shown,
      h("div", { class: "phrase-tools" }, [toggle]),
      h("button", { class: "btn-primary btn-full", type: "button", text: "Done", onclick: () => backToSettings(state, actions) }),
    ];
  };

  // Read under way, the form stays through redraws, not through another wallet
  // opening, and what comes after one did isn't shown (`page`). Shown, the
  // words go with the next.
  const { btn, fingerBtn, busy } = passwordAction({
    state,
    text: "Show recovery phrase",
    busyText: "Checking…",
    pwd,
    err,
    page,
    fingerprint: "Show recovery phrase",
    failed: "Couldn't read the recovery phrase",
    ask: (password) => actions?.send?.({ type: "DUSK_UI_RECOVERY_PHRASE", password }),
    done: (res) => page.replaceChildren(...words(String(res?.result ?? "")).filter(Boolean)),
  });

  page.replaceChildren(
    ...[
      open ? h("p", { class: "settings-profile-line", text: walletLabel(open) }) : null,
      ...pwd.els,
      err.el,
      btn,
      fingerBtn,
    ].filter(Boolean)
  );
  return Object.assign([subnav({ title: "Recovery phrase", onBack: () => backToSettings(state, actions) }), page], { busy });
}

/**
 * Check your recovery phrase, from Settings: the password first, or a
 * fingerprint where it's on, as for the recovery phrase; then three of the
 * open wallet's words, chosen at random, compared by the wallet. They match,
 * or don't, and that's all a check says: Try again asks the same three, and
 * Show my recovery words opens the recovery phrase, behind the password
 * again. Nothing typed is kept.
 */
export function checkWordsView(ov, { state, actions } = {}) {
  const pwd = unlockPasswordField({ onEnter: () => btn.click() });
  const err = formError();
  const page = h("div", { class: "row onboard-form" });
  const done = h("button", { class: "btn-primary btn-full", type: "button", text: "Done", onclick: () => backToSettings(state, actions) });
  let busy = false;
  let asked = null;

  // The three words at `places`, with the password they were asked with.
  const check = (password, count, places = wordPlaces(count)) => {
    let checkBtn;
    // Check waits till every box holds a word (Lena's: Enter in the first box checked with two empty).
    const words = createWordCheck({
      places,
      onDone: () => checkBtn.click(),
      onReady: (ready) => {
        if (checkBtn) checkBtn.disabled = busy || !ready;
      },
    });
    const wordsError = fieldError(words.el, { markInvalid: false });
    checkBtn = h("button", {
      class: "btn-primary btn-full",
      type: "button",
      text: "Check",
      disabled: true,
      onclick: async () => {
        if (busy || !words.ready()) return;
        wordsError.show("");
        busy = true;
        checkBtn.disabled = true;
        words.setDisabled(true);
        const typed = words.typed();
        words.clear();
        try {
          const res = await actions?.send?.({ type: "DUSK_UI_CHECK_RECOVERY_WORDS", password, words: typed });
          if (res?.error) throw new Error(res.error.message ?? "Couldn't check the words");
          if (!page.isConnected || state.context !== asked) return;
          if (res?.match === true) {
            page.replaceChildren(h("p", { class: "auth-lead", text: PHRASE_MATCHES_TEXT }), done);
            return;
          }
          page.replaceChildren(
            ...wordsMismatch({
              tryAgain: () => check(password, count, places),
              showWords: async () => {
                state.route = "recovery_phrase";
                await actions?.render?.();
              },
            })
          );
        } catch (e) {
          wordsError.show(e?.message ?? String(e));
          words.setDisabled(false);
          checkBtn.disabled = !words.ready();
        } finally {
          busy = false;
        }
      },
    });
    page.replaceChildren(words.el, wordsError.el, checkBtn);
    words.focus();
  };

  const { btn, fingerBtn, busy: starting } = passwordAction({
    state,
    text: "Start check",
    busyText: "Checking…",
    pwd,
    err,
    page,
    fingerprint: "Check your recovery phrase",
    failed: "Couldn't read the recovery phrase",
    ask: (password) => {
      asked = state.context;
      return actions?.send?.({ type: "DUSK_UI_CHECK_RECOVERY_WORDS", password });
    },
    done: (res, password) => check(password, Number(res?.count) || 12),
  });

  page.replaceChildren(...pwd.els, err.el, btn, fingerBtn);
  focusOnOpen(pwd.input);
  return Object.assign([subnav({ title: "Check your recovery phrase", onBack: () => backToSettings(state, actions) }), page], { busy: () => starting() || (busy && state.context === asked) });
}

/**
 * A new password for every wallet here: the current one, then the new one
 * twice. With more than one wallet here, it says it's for all of them.
 */
export function changePasswordView(ov, { state, actions } = {}) {
  const current = passwordField({ label: "Current password", onEnter: () => next.input.focus() });
  // The new one, twice, apart from the current one (FormControls.js).
  const next = newPasswordField({ caption: "New password", placeholder: "At least 8 characters", onEnter: () => again.input.focus() });
  const again = newPasswordField({ caption: "Confirm password", placeholder: "Same password again", onEnter: () => btn.click() });
  const several = (Array.isArray(ov?.wallets) && ov.wallets.length > 1) || Number(ov?.walletsHere) > 1;
  const err = formError();
  const fine = (field, ok, problem) => {
    if (ok) return true;
    field.error.show(problem);
    field.input.focus();
    return false;
  };
  let newPassword = "";
  const { btn, busy } = passwordAction({
    state,
    text: "Change password",
    busyText: "Changing…",
    pwd: current,
    fields: [current, next, again],
    err,
    check: () =>
      passwordTyped(current) &&
      fine(next, next.input.value.length >= 8, "Use at least 8 characters.") &&
      fine(again, next.input.value === again.input.value, "The passwords don't match.") &&
      fine(next, next.input.value !== current.input.value, "Use a different password from the current one."),
    failed: "Couldn't change the password",
    // Refused, the three stay, to put right the one that's wrong.
    keepRefused: true,
    ask: (password) => {
      newPassword = next.input.value;
      return actions?.send?.({ type: "DUSK_UI_CHANGE_PASSWORD", password, newPassword });
    },
    done: async () => {
      actions?.showToast?.("Password changed.");
      backToSettings(state, actions);
      // Fingerprint unlock kept the old password: it keeps the new one, after a fingerprint, or it's off.
      if ((await fingerprintStatus()).on) {
        const on = await turnFingerprintOn(newPassword);
        if (!on.ok) actions?.showToast?.("Fingerprint unlock is off. Turn it on again in Settings.", 3000);
      }
    },
  });

  return Object.assign([
    subnav({ title: "Change password", onBack: () => backToSettings(state, actions) }),
    h("div", { class: "row onboard-form" }, [
      several ? h("p", { class: "auth-lead", text: "For every wallet here." }) : null,
      passwordForm(current.els),
      passwordForm([...next.els, ...again.els]),
      err.el,
      btn,
    ]),
  ], { busy });
}

/**
 * The password again on any send above an amount chosen, off until it's turned
 * on. Every change takes the password, as turning it off in a wallet left
 * unlocked would otherwise undo it: the wallet checks it against the vault.
 */
export function sendPasswordView(ov, { state, actions } = {}) {
  const limit = ov?.sendPasswordLimit ?? null;
  const on = h("input", { type: "checkbox", id: "send-password-on", checked: limit !== null });
  const amount = decimalInput({ id: "send-password-amount", value: limit === null ? "" : formatLuxForInput(limit), onEnter: () => btn.click() });
  const amountError = fieldError(amount);
  amount.addEventListener("input", () => amountError.show(""));
  const pwd = unlockPasswordField({ onEnter: () => btn.click() });
  const err = formError();
  const amountRow = h("div", { class: "onboard-form send-password-amount" }, [fieldLabel(amount, "Above this amount, in DUSK"), amount, amountError.el]);
  const passwordRow = h("div", { class: "onboard-form" }, pwd.els);
  let limitLux = null;
  const { btn, busy } = passwordAction({
    state,
    busyText: "Checking…",
    pwd,
    err,
    check: () => {
      amountError.show("");
      limitLux = null;
      if (on.checked) {
        try {
          limitLux = parseDuskToLux(String(amount.value ?? "").trim());
        } catch {
          limitLux = "";
        }
        if (!String(amount.value ?? "").trim() || !limitLux) {
          amountError.show(`Enter an amount such as 100 or ${amountForInput("100.5")}. 0 asks on every send.`);
          amount.focus();
          return false;
        }
      }
      return passwordTyped(pwd);
    },
    failed: "Couldn't save it",
    refusal: (message) => (/^Incorrect/.test(message) ? "Wrong password." : message),
    ask: (password) => actions?.send?.({ type: "DUSK_UI_SET_SEND_PASSWORD", password, limitLux }),
    done: () => {
      // Shown at once: the overview read again says the same.
      for (const shown of [state.overview, ov]) if (shown) shown.sendPasswordLimit = limitLux;
      actions?.showToast?.("Saved.");
      state.needsRefresh = true;
      backToSettings(state, actions);
    },
  });
  const drawChoice = () => {
    amountRow.hidden = !on.checked;
    btn.textContent = on.checked ? "Save" : "Turn off";
    // Off, and it was off: there's nothing to save.
    btn.hidden = !on.checked && limit === null;
    passwordRow.hidden = btn.hidden;
  };
  on.addEventListener("change", drawChoice);
  drawChoice();
  return Object.assign([
    subnav({ title: "Password on big sends", onBack: () => backToSettings(state, actions) }),
    h("div", { class: "row onboard-form" }, [
      h("label", { class: "settings-switch", for: "send-password-on" }, [on, h("span", { text: "Ask for the password on big sends" })]),
      h("p", {
        class: "settings-note",
        // In the app no site asks for anything.
        text: `Counts sends, stakes${isExtensionRuntime() ? ", shielding and site requests" : " and shielding"}, network fee included. Token transfers and unknown contracts always ask.`,
      }),
      amountRow,
      passwordRow,
      err.el,
      btn,
    ]),
  ], { busy });
}
