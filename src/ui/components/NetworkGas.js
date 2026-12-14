import { UI_DISPLAY_DECIMALS } from "../../shared/amount.js";
import { defaultGasPriceOf, gasStatsRead, getDefaultGas, getMinimumGas } from "../../shared/txDefaults.js";
import { h } from "../lib/dom.js";
import { resultOf } from "../lib/resource.js";
import { shortfallText } from "../lib/shortfall.js";
import { formError } from "./FormControls.js";
import "./GasEditor.js";
import { feeOfGas, sameGas, startingGas, whole } from "../lib/gasModel.js";

export { gasFeeLux, startingGas } from "../lib/gasModel.js";

/**
 * The gas price the network asks now, by both wallets' one rule (app-core's
 * defaultGasPrice), as Review and Send's own fee both start from it: the
 * minimum while what waits in the node's mempool fits in the next block, else
 * its median, under a ceiling, with `busy` where the median is over it and
 * `median` then; null where the node doesn't say. The wallet keeps it 30
 * seconds, so the two agree.
 * @param {object} actions
 * @returns {Promise<{ price: string, busy: boolean, median: string } | null>}
 */
export async function networkGasRule(actions) {
  const stats = resultOf(await actions?.send?.({ type: "DUSK_UI_GET_CACHED_GAS_PRICE" }), "Gas price unavailable");
  if (!gasStatsRead(stats)) return null;
  const rule = defaultGasPriceOf(stats);
  return { price: rule.price.toString(), busy: rule.busy, median: String(rule.median ?? "") };
}

/**
 * The gas price a Review and Send's own fee start from (networkGasRule's):
 * null where the node doesn't say.
 * @param {object} actions
 * @returns {Promise<string | null>}
 */
export async function networkGasPrice(actions) {
  return (await networkGasRule(actions))?.price ?? null;
}

/**
 * A Review's fee at the network's gas price: the gas limit that suits the
 * transaction at the price the node asks now, and Custom fee for a limit and
 * price of your own, never under the transaction's minimum. A draft that
 * kept its own gas keeps it, and custom gas from Settings comes before the
 * network's price (startingGas): its price, and its limit where that clears
 * the transaction's minimum, else the transaction's own. Until the node
 * answers, and if it can't, the wallet's default price stands in. `extra`
 * goes in the Custom fee panel, after its note.
 *
 * @param {{
 *   actions: object, gasEditor: HTMLElement,
 *   defaultLimit: string, fallbackPrice: string,
 *   gas?: { limit: string, price: string } | null,
 *   minLimit?: string | null,
 *   customGas?: { limit: string, price: string } | null,
 *   extra?: Node | null,
 * }} opts
 */
export function useNetworkGas({ actions, gasEditor, defaultLimit, fallbackPrice, gas, minLimit, customGas, extra = null }) {
  const fallback = defaultLimit && fallbackPrice ? { limit: String(defaultLimit), price: String(fallbackPrice) } : null;
  const custom =
    !gas && whole(customGas?.limit) && whole(customGas?.price) && defaultLimit
      ? startingGas({ defaultGas: { limit: defaultLimit }, minLimit, customGas })
      : null;
  gasEditor.minLimit = minLimit ?? null;
  gasEditor.networkGas = fallback;
  gasEditor.helpText = "The fee is at most the gas limit times the gas price.";
  gasEditor.setEditContent([
    h("p", {
      class: "gas-note",
      text: custom
        ? "The wallet uses your custom fee from Settings."
        : "The wallet uses the network's gas price and a gas limit that suits this transaction.",
    }),
    extra,
  ]);
  if (gas) gasEditor.setGas(gas);
  else if (custom) gasEditor.setGas(custom);
  else if (fallback) gasEditor.setGas(fallback);

  (async () => {
    const rule = await networkGasRule(actions);
    if (!defaultLimit || !rule) return;
    const network = { limit: String(defaultLimit), price: rule.price };
    // Gas the user set, here, in Settings or before going back, stays theirs.
    const previous = gasEditor.networkGas;
    const untouched = !gas && !custom && sameGas(gasEditor.getGasInputs(), previous);
    gasEditor.networkGas = network;
    if (untouched) {
      if (!gasEditor.disabled) gasEditor.setGas(network);
      else {
        gasEditor.addEventListener(
          "dusk-gas-unlocked",
          () => {
            if (sameGas(gasEditor.getGasInputs(), previous)) gasEditor.setGas(network);
          },
          { once: true }
        );
      }
    }
    // Over the ceiling: said while the price in use is under the median.
    gasEditor.busyMedian = rule.busy ? rule.median : null;
  })().catch(() => {});
}

/**
 * Whether the balance covers what's being sent and its fee, before Confirm or
 * Approve: how much is missing above the button, and the button off, as the
 * fee changes. A balance that couldn't be read checks nothing: the node still
 * says no, in plain words. The gas in the editor counts from the start, and
 * `gas` where it hasn't drawn yet.
 *
 * @param {{
 *   editor: HTMLElement, availableLux: bigint | null, sendsLux?: bigint, shielded?: boolean,
 *   button?: HTMLButtonElement, ready?: () => boolean, gas?: { limit: unknown, price: unknown } | null,
 * }} opts - `sendsLux`: what it takes from the balance besides its fee; `ready`:
 *   whether the rest of the page lets the button on
 * @returns {{ el: HTMLElement, covered: () => boolean, draw: () => void }}
 */
export function payGuard({ editor, availableLux, sendsLux = 0n, shielded = false, button, ready = () => true, gas = null }) {
  const el = h("div", { class: "field-error pay-guard", role: "alert", hidden: true });
  let feeLux = feeOfGas(editor?.getGasInputs?.() ?? gas) ?? feeOfGas(gas);
  const missing = () => {
    if (availableLux === null || availableLux === undefined) return 0n;
    const need = sendsLux + (feeLux ?? 0n);
    return need > availableLux ? need - availableLux : 0n;
  };
  const draw = () => {
    const missingLux = missing();
    const text = missingLux > 0n ? shortfallText({ missingLux, moves: sendsLux > 0n, shielded }) : "";
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
    if (button) button.disabled = Boolean(text) || Boolean(editor?.error) || !ready();
  };
  editor?.addEventListener?.("dusk-gas-fee", (event) => {
    feeLux = event?.detail?.feeLux ?? null;
    draw();
  });
  draw();
  return { el, covered: () => missing() === 0n, draw };
}

/**
 * A Review's fee (txReview.js): the gas editor for `kind` at the network's
 * price (useNetworkGas), the error above Confirm when gas won't do (or what
 * `sayError` gives it), and readGas: the gas to send, undefined for the
 * network's, or false once the error says why it can't be sent. An amount that
 * comes back (`comesBack`), as an unstake's or a claim's, is said as what you
 * receive, the fee apart.
 *
 * @param {{
 *   kind: string, gasOpts?: object, amountLux?: string, extraLux?: string[], comesBack?: boolean, ov?: object,
 *   actions: object, gas?: { limit: string, price: string } | null, fallbackPrice?: string, extra?: Node | null,
 * }} opts - `extraLux`: what else it takes besides the amount; `extra`: what Custom fee shows after its note
 */
export function reviewGas({ kind, gasOpts, amountLux, extraLux = [], comesBack = false, ov, actions, gas, fallbackPrice = "", extra = null }) {
  const defaultGas = getDefaultGas(kind, gasOpts);
  const editor = document.createElement("dusk-gas-editor");
  editor.comesBack = comesBack;
  editor.amountLux = amountLux;
  editor.extraLux = extraLux;
  editor.maxDecimals = UI_DISPLAY_DECIMALS;
  useNetworkGas({
    customGas: ov?.customGas,
    actions,
    defaultLimit: defaultGas?.limit != null ? String(defaultGas.limit) : "",
    fallbackPrice: defaultGas?.price != null ? String(defaultGas.price) : fallbackPrice,
    gas,
    gasEditor: editor,
    minLimit: getMinimumGas(kind, gasOpts)?.limit,
    extra,
  });
  // Gas that won't do says so above Confirm; nothing is sent.
  const error = formError();
  const readGas = () => {
    try {
      const final = editor.readFinalGas();
      error.show("");
      return final;
    } catch (e) {
      error.show(e?.message ?? String(e));
      return false;
    }
  };
  return { defaultGas, editor, error: error.el, sayError: error.show, readGas };
}
