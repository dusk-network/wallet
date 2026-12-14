import { h } from "../lib/dom.js";
import { decimalInput } from "./FormControls.js";
import { amountChoices, amountProblem, parseDuskToLux, safeBigInt } from "../../shared/amount.js";
import { amountQuestionEls } from "./AmountQuestion.js";

let fieldSeq = 0;

/**
 * A large amount field, the unit after the number, with its error line under
 * it. The input is named by `label` for screen readers, and points to the
 * error line while there is an error.
 *
 * @param {object} opts
 * @param {string} opts.label - the field's name, e.g. "Stake amount"
 * @param {string} [opts.value]
 * @param {string} [opts.unit]
 * @param {boolean} [opts.disabled]
 * @param {() => void} [opts.onInput]
 * @param {() => void} [opts.onEnter]
 * @returns {{ el: HTMLElement, input: HTMLInputElement, error: HTMLElement, setError: (text: string) => void, setProblem: (raw: string, example?: { whole?: string, decimal?: string }) => void, readLux: (opts?: { empty?: string, example?: { whole?: string, decimal?: string }, wrong?: (lux: bigint) => string | null }) => bigint | null, setValue: (value: string) => void, focus: () => void }}
 */
export function amountField({ label, value = "", unit = "DUSK", disabled = false, onInput, onEnter } = {}) {
  const errorId = `amount-error-${++fieldSeq}`;
  const input = decimalInput({
    class: "amount-field__input",
    "aria-label": label,
    placeholder: "0",
    autocomplete: "off",
    inputmode: "decimal",
    value: String(value ?? ""),
    disabled,
    onEnter,
  });
  const focus = () => input.focus();
  const el = h("div", { class: "amount-field" }, [
    input,
    h("span", { class: "amount-field__unit", "aria-hidden": "true", text: unit }),
  ]);
  // A press anywhere on the field types into it.
  el.addEventListener("click", (e) => {
    if (e?.target !== input && !input.disabled) focus();
  });
  const error = h("div", { id: errorId, class: "field-error amount-field__error", role: "alert", hidden: true });

  // A long number steps down a size rather than running out of the field.
  const fit = () => el.classList.toggle("is-long", String(input.value ?? "").length > 9);
  fit();
  input.addEventListener("input", () => {
    fit();
    onInput?.();
  });

  // What the error line says now, its question's choices too: an alert reads out again on every change.
  let said = "";
  const mark = (text) => {
    el.classList.toggle("is-invalid", Boolean(text));
    if (text) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", errorId);
    } else {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
  };
  const setError = (text) => {
    // An alert reads out again on every change: write only a new message.
    if (said === (text || "") && error.hidden === !text) return;
    said = text || "";
    error.textContent = text || "";
    error.hidden = !text;
    mark(text);
  };

  const setValue = (next) => {
    input.value = String(next ?? "");
    fit();
  };

  // What's wrong with what's typed, under the field: for an amount that could
  // be read two ways, its question with a button for each reading, which puts
  // it in the field and reads it again; else in words (amount.js).
  const setProblem = (raw, example) => {
    const asked = amountChoices(raw);
    if (!asked) {
      setError(amountProblem(raw, example));
      return;
    }
    const key = `${asked.question}\n${asked.choices.map((choice) => choice.field).join("\n")}`;
    if (said === key && !error.hidden) return;
    said = key;
    error.replaceChildren(
      ...amountQuestionEls(asked, {
        unit,
        onPick: (picked) => {
          setValue(picked);
          focus();
          onInput?.();
        },
      })
    );
    error.hidden = false;
    mark(asked.question);
  };

  // What's typed, checked as it is typed: the amount in Lux when it can go, or
  // null with the reason under the field. `wrong` says what keeps an amount
  // from going: "" for nothing, null where there's nothing to say about it yet.
  const readLux = ({ empty = "", example, wrong = () => "" } = {}) => {
    const raw = String(input.value ?? "").trim();
    if (!raw) {
      setError(empty);
      return null;
    }
    let lux;
    try {
      lux = safeBigInt(parseDuskToLux(raw), 0n);
    } catch {
      setProblem(raw, example);
      return null;
    }
    const why = lux > 0n ? wrong(lux) : "Enter an amount greater than 0.";
    setError(why);
    return why === "" ? lux : null;
  };

  return { el, input, error, setError, setProblem, readLux, setValue, focus };
}
