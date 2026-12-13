import {
  formatDusk,
  formatDuskExact,
  formatFee,
  formatLuxForInput,
  parseDuskToLux,
  safeBigInt,
} from "../../../shared/amount.js";
import { TX_KIND } from "../../../shared/constants.js";
import { getDefaultGas, getMinimumGas } from "../../../shared/txDefaults.js";
import { h } from "../../lib/dom.js";
import { subnav } from "../../components/Subnav.js";
import { kv } from "../../components/KvRow.js";
import { amountField } from "../../components/AmountField.js";
import { shieldedLuxOf } from "../../components/Balance.js";
import { fieldLabel } from "../../components/FormControls.js";
import { gasFeeLux, startingGas } from "../../components/NetworkGas.js";
import { shortfallText } from "../../lib/shortfall.js";
import { profileNameEl, withReviewWallet } from "../../components/ProfileName.js";
import { segmented } from "../../components/Segmented.js";
import { txReview } from "../txReview.js";

// Shield moves DUSK from the profile's public balance to its shielded one,
// Unshield back: one large amount field, what's available after the fee with
// Max, then Review.

const flowLine = (kind) =>
  kind === TX_KIND.SHIELD
    ? "From your public balance to your shielded balance"
    : "From your shielded balance to your public balance";

export function convertFormView(ov, { state, actions } = {}) {
  const draft = state.draft || {};
  const kind = draft.kind === TX_KIND.UNSHIELD ? TX_KIND.UNSHIELD : TX_KIND.SHIELD;

  // The fee Review starts from, so Max matches what Review asks.
  const feeLux = gasFeeLux(
    startingGas({ defaultGas: getDefaultGas(kind), minLimit: getMinimumGas(kind)?.limit, customGas: ov?.customGas, gas: draft.gas })
  );

  // What it can move: the public balance, or the shielded one that can be
  // spent now, less the fee.
  const pubLux = safeBigInt(ov?.balance?.value, 0n);
  // The shielded balance where it can be read, else unknown: no Available, never 0.
  const shSpendLux = ov?.shieldedBalance?.spendable != null ? shieldedLuxOf(ov, "spendable") : shieldedLuxOf(ov);
  const known = kind === TX_KIND.SHIELD || shSpendLux !== null;
  const availRaw = kind === TX_KIND.SHIELD ? pubLux : (shSpendLux ?? 0n);
  const avail = availRaw > feeLux ? availRaw - feeLux : 0n;

  const syncDraft = () => {
    state.draft = {
      ...(state.draft || {}),
      kind,
      amountDusk: String(field.input.value || ""),
      gas: state.draft?.gas,
    };
  };

  const field = amountField({
    label: "Amount",
    value: typeof draft.amountDusk === "string" ? draft.amountDusk : "",
    onInput: () => {
      check();
      syncDraft();
    },
    onEnter: () => nextBtn.click(),
  });

  // Review is off while an amount typed won't do: the field says why. An empty
  // one leaves it on, for it to say what's missing.
  function check(opts) {
    const lux = readAmount(opts);
    nextBtn.disabled = lux == null && Boolean(String(field.input.value ?? "").trim());
    return lux;
  }

  // The amount as typed, checked as it is typed: an error under the field.
  function readAmount({ required = false } = {}) {
    const raw = String(field.input.value ?? "").trim();
    if (!raw) {
      field.setError(required ? "Enter an amount." : "");
      return null;
    }
    let lux;
    try {
      lux = safeBigInt(parseDuskToLux(raw), 0n);
    } catch {
      field.setProblem(raw);
      return null;
    }
    if (lux <= 0n) {
      field.setError("Enter an amount greater than 0.");
      return null;
    }
    // Not against a balance that can't be read now, as if it were 0.
    if (known && lux + feeLux > availRaw) {
      field.setError(shortfallText({ missingLux: lux + feeLux - availRaw, shielded: kind === TX_KIND.UNSHIELD }));
      return null;
    }
    field.setError("");
    return lux;
  }

  const maxBtn = h("button", {
    class: "mini-btn",
    type: "button",
    text: "Max",
    title: "All of it, less the network fee",
    disabled: avail <= 0n,
    onclick: () => {
      field.setValue(formatLuxForInput(avail));
      check();
      syncDraft();
      field.input.focus();
    },
  });
  const available = h("div", { class: "amount-avail", hidden: !known }, [
    h("span", { class: "amount-avail__text" }, [
      `${feeLux > 0n ? "Available after fees" : "Available"} ${formatDusk(avail)} DUSK`,
    ]),
    maxBtn,
  ]);
  const feeNote = feeLux > 0n ? h("div", { class: "amount-fee-note", text: `Fee up to ${formatFee(feeLux, { max: true })} DUSK` }) : null;

  const nextBtn = h("button", {
    class: "btn-primary",
    text: "Review",
    onclick: async () => {
      const lux = check({ required: true });
      if (lux == null) {
        field.input.focus();
        return;
      }
      state.draft = {
        kind,
        amountLux: lux.toString(),
        amountDusk: String(field.input.value ?? "").trim(),
        gas: draft?.gas,
      };
      state.route = "convert_confirm";
      await actions?.render?.();
    },
  });

  // Shield or Unshield: the same screen, the other way.
  const modeTabs = segmented({
    label: "Direction",
    items: [
      { id: TX_KIND.SHIELD, text: "Shield" },
      { id: TX_KIND.UNSHIELD, text: "Unshield" },
    ],
    selected: kind,
    onSelect: (next) => {
      state.draft = { ...(state.draft || {}), kind: next };
      actions?.render?.().catch(() => {});
    },
  });

  return [
    subnav({
      title: "Shield",
      onBack: () => {
        state.route = "home";
        state.draft = null;
        actions?.render?.().catch(() => {});
      },
    }),
    h("div", { class: "row convert-form" }, [
      modeTabs,
      h("p", { class: "convert-flow", text: `${flowLine(kind)}.` }),
      fieldLabel(field.input, "Amount"),
      h("div", { class: "amount-entry send-amount" }, [field.el, field.error, available, feeNote].filter(Boolean)),
      h("div", { class: "btnrow" }, [nextBtn]),
    ]),
  ];
}

export function convertConfirmView(ov, { state, actions } = {}) {
  const d = state.draft;
  if (!d) {
    state.route = "convert";
    return convertFormView(ov, { state, actions });
  }

  const kind = d.kind === TX_KIND.UNSHIELD ? TX_KIND.UNSHIELD : TX_KIND.SHIELD;
  const fromRail = kind === TX_KIND.SHIELD ? "Public" : "Shielded";
  const toRail = kind === TX_KIND.SHIELD ? "Shielded" : "Public";

  const paying =
    kind === TX_KIND.SHIELD
      ? ov?.balance?.value
      : ov?.shieldedBalance?.spendable ?? ov?.shieldedBalance?.value;
  // Confirm says what it does, the amount as Review shows it: "Shield 2 DUSK".
  const { nav, gasEditor, end } = txReview({
    state,
    actions,
    ov,
    draft: d,
    formRoute: "convert",
    confirmText: `${kind === TX_KIND.SHIELD ? "Shield" : "Unshield"} ${formatDuskExact(d.amountLux)} DUSK`,
    gas: { kind, amountLux: d.amountLux },
    pays: { availableLux: paying != null ? safeBigInt(paying, 0n) : null, sendsLux: safeBigInt(d.amountLux, 0n), shielded: kind === TX_KIND.UNSHIELD },
    send: (gas) => ({
      message: { params: { kind, amount: d.amountLux, gas } },
      summary: {
        title: kind === TX_KIND.SHIELD ? "Shield" : "Unshield",
        amountLux: d.amountLux,
        line: `${fromRail} → ${toRail}`,
        from: kind === TX_KIND.SHIELD ? "from your public balance" : "from your shielded balance",
      },
      backRoute: "convert_confirm",
      doneRoute: "home",
      onSent: () => {
        // Done with, unless a newer draft took its place meanwhile.
        if (state.draft === d) state.draft = null;
      },
    }),
  });

  const railRow = (label, rail) => kv(label, h("span", {}, [withReviewWallet(profileNameEl(ov), actions?.review), h("span", { class: "kv-muted", text: ` · ${rail}` })]));

  return [
    nav,
    h("div", { class: "row convert-review" }, [
      h("div", { class: "review-head" }, [
        h("div", { class: "review-kind", text: kind === TX_KIND.SHIELD ? "Shield" : "Unshield" }),
        h("div", { class: "balance-amount" }, [formatDuskExact(d.amountLux), h("span", { class: "balance-unit", text: " DUSK" })]),
      ]),
      // Which balance it leaves and which it goes to, as the form said it.
      h("div", { class: "group" }, [railRow("From", fromRail), railRow("To", toRail)]),
      gasEditor,
      end(),
    ]),
  ];
}
