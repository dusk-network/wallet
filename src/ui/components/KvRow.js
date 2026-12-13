import { h } from "../lib/dom.js";

/**
 * A key-value row, as Reviews and details use them.
 * @param {string} label
 * @param {any} value - text, an element, or several
 * @param {string} [className]
 * @returns {HTMLElement}
 */
export const kv = (label, value, className = "") =>
  h("div", { class: ["kv", className].filter(Boolean).join(" ") }, [h("span", { class: "kv-label", text: label }), h("span", { class: "kv-value" }, [].concat(value))]);
