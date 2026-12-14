import { h } from "../lib/dom.js";

export function callout(title, text, { className, role = "note", children = [] }) {
  return h("div", { class: `callout ${className}`, role }, [
    h("div", { class: "callout-title", text: title }),
    text ? h("div", { class: "muted", text }) : null,
    ...children,
  ]);
}

/** A warning: red only for what can cost the user. */
export function warning(title, text, children = []) {
  return callout(title, text, { className: "warn", children });
}
