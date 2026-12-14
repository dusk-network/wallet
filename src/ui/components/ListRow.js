import { h } from "../lib/dom.js";
import { iconSvg } from "./ActionIcon.js";

// Navigation choices and facts share the three columns. Only a choice
// gets a button and chevron. A fact can have an action in the last column.
export function listRow({ icon, title, subs = [], onClick, className = "", extra, item = false, hideIcons = true }) {
  const glyph = (name, style) => h("span", { class: style, "aria-hidden": hideIcons ? "true" : undefined, html: iconSvg(name) });
  const attrs = { class: ["list-row", className].filter(Boolean).join(" ") };
  const children = [
    glyph(icon, "row-icon"),
    h("span", { class: "row-main" }, [
      h("span", { class: "row-title" }, title),
      ...subs.filter(Boolean).map((sub) => h("span", { class: "row-sub" }, sub)),
    ]),
    onClick ? glyph("chev-r", "row-chev") : extra,
  ];
  return onClick
    ? h("button", { ...attrs, type: "button", onclick: onClick }, children)
    : h(item ? "li" : "div", attrs, children);
}
