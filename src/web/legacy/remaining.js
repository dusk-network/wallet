import { currentPassword, fieldLabel, formError, passwordForm } from "../../ui/components/FormControls.js";
import { subnav } from "../../ui/components/Subnav.js";
import { h } from "../../ui/lib/dom.js";
import { remainingCommand } from "./keys.js";

export const remainingRoute = "wallet_add_remaining";

export function remainingView(_ov, { state, actions }) {
  const previous = currentPassword({ onEnter: () => current.input.focus() });
  const current = currentPassword({ onEnter: () => submit.click() });
  const error = formError();
  const home = () => {
    state.route = "home";
    return actions.render({ forceRefresh: true });
  };
  const submit = h("button", {
    type: "button", class: "btn-primary", text: "Import wallets",
    async onclick() {
      if (submit.disabled) return;
      submit.disabled = true;
      error.show("");
      try {
        const response = await actions.send({
          type: remainingCommand, password: current.input.value, previousPassword: previous.input.value,
        });
        if (!response?.ok) throw new Error(response?.error?.message || "Couldn’t import the wallets.");
        if (submit.isConnected) await home();
      } catch (e) {
        error.show(e.message);
      } finally {
        previous.input.value = current.input.value = "";
        submit.disabled = false;
      }
    },
  });
  return Object.assign([
    subnav({ title: "Import wallets", onBack: home }),
    h("div", { class: "row onboard-form" }, [
      h("p", { class: "auth-lead", text: "Wallets opened with the previous password will now use your current Dusk Wallet password." }),
      passwordForm([fieldLabel(previous.input, "Previous wallet password"), previous.input]),
      passwordForm([fieldLabel(current.input, "Current Dusk Wallet password"), current.input]),
      error.el, submit,
    ]),
  ], { busy: () => submit.disabled });
}
