import { isTauriRuntime } from "../../platform/runtime.js";
import { h } from "../lib/dom.js";
import { isFirefoxAndroid, isPhone } from "../lib/device.js";
import { HOLD_TO_SHOW_TEXT, holdToShow, onPageAway } from "../lib/pageAway.js";

// The same numbered boxes and masking policy for Import and Check. Each
// screen owns its editing, suggestions and completion rules.
export function wordGrid(places, { masked = isPhone(), passwordBoxes = masked && isTauriRuntime(), readOnlyShown = false }) {
  const inputs = places.map((place, i) =>
    h("input", {
      type: passwordBoxes ? "password" : "text",
      inputmode: "text",
      autocomplete: passwordBoxes ? "one-time-code" : "off",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: "false",
      enterkeyhint: i === places.length - 1 ? "done" : "next",
      "aria-label": `Word ${place}`,
    })
  );
  const cells = places.map((place, i) =>
    h("div", { class: "srp-word" }, [
      h("div", { class: "srp-word-index", text: String(place) }),
      h("div", { class: "srp-word-input" }, [inputs[i]]),
    ])
  );
  // Box `i` marked as holding no recovery word (`on`), for screen readers too.
  const mark = (i, on) => {
    cells[i].classList.toggle("is-invalid", on);
    if (on) inputs[i].setAttribute("aria-invalid", "true");
    else inputs[i].removeAttribute("aria-invalid");
  };
  const grid = h("div", { class: ["srp-grid srp-grid--input", masked ? "srp-grid--masked is-hidden" : ""].filter(Boolean).join(" ") }, cells);
  let shown = false;
  const hold = masked && isFirefoxAndroid();
  const setShown = (next) => {
    shown = next;
    grid.classList.toggle("is-hidden", !shown);
    for (const input of inputs) {
      // Import reveals read-only words. Check keeps the boxes editable.
      if (readOnlyShown) input.readOnly = shown;
      if (passwordBoxes) input.setAttribute("type", shown ? "text" : "password");
    }
    if (!hold) showBtn.textContent = shown ? "Hide words" : "Show words";
    showBtn.setAttribute("aria-pressed", String(shown));
  };
  const showBtn = masked ? h("button", { class: "text-btn srp-show", type: "button", text: hold ? HOLD_TO_SHOW_TEXT : "Show words", "aria-pressed": "false" }) : null;
  if (showBtn && hold) holdToShow(showBtn, setShown);
  else if (showBtn) showBtn.onclick = () => setShown(!shown);
  const box = h("div", { class: "box srp-box" }, [grid]);
  const hide = () => {
    if (shown) setShown(false);
  };
  // Shown words hide again the moment the page is out of sight, till Show words again.
  if (masked) onPageAway(hide, box);
  return { inputs, cells, mark, box, showBtn, hide };
}
