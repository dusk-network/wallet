// The command bar: a search over what the wallet can do and go to, the
// contacts and the newest activity (the web wallet's CommandBar). Opened from
// the top bar's Search, or with Ctrl K, ⌘K or /; the arrow keys pick, Enter
// runs, Escape closes. It's a dialog over the page, as the wallet's others
// are (.qrscan-overlay): a lock or a phone's Back closes it (app.js).

import { h, setChildren } from "../lib/dom.js";
import { iconSvg } from "./ActionIcon.js";

/**
 * @typedef {{
 *   id: string,
 *   group: string,
 *   label: string,
 *   hint?: string,
 *   keywords?: string,
 *   icon?: string,
 *   run: () => void,
 * }} Command
 */

const GROUP_ORDER = ["Actions", "Go to", "Contacts", "Activity"];
const norm = (text) =>
  String(text ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim();

/** Of the contacts and the activity, at least this many each, where they match, however many actions do. */
const RESERVED = 2;

/**
 * The commands that match what's typed, best first: a name that starts with
 * it, a word in it that does, a name that has it, then what else a command is
 * known by. Shown by group, the group with the best match first; the
 * contacts and activity that match always get a place, however many actions
 * do. With nothing typed: the actions and pages, then a few contacts and the
 * newest activity.
 * @param {Command[]} items
 * @param {string} query
 * @param {{ limit?: number, idle?: number }} [opts] - `idle`: contacts and activity rows each with nothing typed
 * @returns {Command[]}
 */
export function filterCommands(items, query, { limit = 12, idle = 3 } = {}) {
  const list = Array.isArray(items) ? items.filter((c) => c && typeof c.run === "function") : [];
  const groupRank = (c) => {
    const i = GROUP_ORDER.indexOf(c.group);
    return i < 0 ? GROUP_ORDER.length : i;
  };
  const q = norm(query);
  if (!q) {
    const fixed = list.filter((c) => c.group === "Actions" || c.group === "Go to");
    const contacts = list.filter((c) => c.group === "Contacts").slice(0, idle);
    const recent = list.filter((c) => c.group === "Activity").slice(0, idle);
    return [...fixed, ...contacts, ...recent].sort((a, b) => groupRank(a) - groupRank(b));
  }
  const scored = [];
  for (const [i, c] of list.entries()) {
    const label = norm(c.label);
    const words = label.split(/[\s·,.@/-]+/);
    const extra = norm([c.hint, c.keywords].filter(Boolean).join(" "));
    const score = label.startsWith(q) ? 0 : words.some((w) => w.startsWith(q)) ? 1 : label.includes(q) ? 2 : extra.includes(q) ? 3 : -1;
    if (score >= 0) scored.push({ c, score, i });
  }
  scored.sort((a, b) => a.score - b.score || groupRank(a.c) - groupRank(b.c) || a.i - b.i);
  const picked = new Set();
  for (const group of ["Contacts", "Activity"]) {
    for (const s of scored.filter((s) => s.c.group === group).slice(0, RESERVED)) if (picked.size < limit) picked.add(s);
  }
  for (const s of scored) {
    if (picked.size >= limit) break;
    picked.add(s);
  }
  // One heading per group: the group with the best match first, each group's best first.
  const chosen = scored.filter((s) => picked.has(s));
  const best = new Map();
  for (const s of chosen) if (!best.has(s.c.group)) best.set(s.c.group, s.score);
  chosen.sort((a, b) => best.get(a.c.group) - best.get(b.c.group) || groupRank(a.c) - groupRank(b.c) || a.score - b.score || a.i - b.i);
  return chosen.map((s) => s.c);
}

let open = null;
let ids = 0;

/** Whether the command bar is open. */
export const isCommandBarOpen = () => Boolean(open?.overlay?.isConnected);

/** Closes it, where it's open. */
export function closeCommandBar() {
  open?.close?.();
}

/**
 * Opens the command bar over the page, or closes it where it's open.
 * @param {{ getItems: () => Command[], opener?: HTMLElement | null }} opts
 * @returns {{ close: () => void, overlay: HTMLElement, refresh: () => void } | null}
 */
export function openCommandBar({ getItems, opener = null } = {}) {
  if (isCommandBarOpen()) {
    closeCommandBar();
    return null;
  }
  const doc = globalThis.document;
  const back = opener ?? doc.activeElement;
  const id = `cmdbar-${++ids}`;
  let shown = [];
  let active = 0;

  const input = h("input", {
    class: "cmdbar-input",
    type: "text",
    role: "combobox",
    autocomplete: "off",
    spellcheck: "false",
    "aria-autocomplete": "list",
    "aria-expanded": "true",
    "aria-controls": `${id}-list`,
    "aria-label": "Search actions, contacts and activity",
    placeholder: "Search actions, contacts and activity",
  });
  const list = h("ul", { class: "cmdbar-list", id: `${id}-list`, role: "listbox", "aria-label": "Results" });
  const empty = h("p", { class: "cmdbar-empty", role: "status", hidden: true, text: "Nothing matches that." });
  const closeBtn = h("button", { class: "cmdbar-close", type: "button", "data-back": "", "aria-label": "Close search", onclick: () => close() }, [h("kbd", { text: "Esc" })]);
  const dialog = h("div", { class: "cmdbar", role: "dialog", "aria-modal": "true", "aria-label": "Search" }, [
    h("div", { class: "cmdbar-head" }, [h("span", { class: "cmdbar-ico", "aria-hidden": "true", html: iconSvg("search") }), input, closeBtn]),
    list,
    empty,
  ]);
  const overlay = h("div", { class: "qrscan-overlay cmdbar-overlay" }, [dialog]);

  const optionId = (i) => `${id}-opt-${i}`;
  const mark = () => {
    for (const el of list.querySelectorAll("[role='option']")) {
      const on = Number(el.getAttribute("data-index")) === active;
      el.setAttribute("aria-selected", String(on));
      el.classList.toggle("is-active", on);
      if (on) el.scrollIntoView?.({ block: "nearest" });
    }
    if (shown.length) input.setAttribute("aria-activedescendant", optionId(active));
    else input.removeAttribute("aria-activedescendant");
  };
  const run = (i) => {
    const cmd = shown[i];
    if (!cmd) return;
    close({ refocus: false });
    try {
      cmd.run();
    } catch {
      // ignore
    }
  };
  const draw = () => {
    let items = [];
    try {
      items = getItems?.() ?? [];
    } catch {
      items = [];
    }
    shown = filterCommands(items, input.value);
    active = Math.min(active, Math.max(0, shown.length - 1));
    const rows = [];
    let group = "";
    shown.forEach((cmd, i) => {
      if (cmd.group !== group) {
        group = cmd.group;
        rows.push(h("li", { class: "cmdbar-group", role: "presentation", text: group }));
      }
      rows.push(
        h(
          "li",
          {
            class: "cmdbar-item",
            id: optionId(i),
            role: "option",
            "aria-selected": "false",
            "data-index": String(i),
            onmousemove: () => {
              if (active !== i) {
                active = i;
                mark();
              }
            },
            onclick: () => run(i),
          },
          [
            h("span", { class: "cmdbar-item__ico", "aria-hidden": "true", html: iconSvg(cmd.icon || "chev-r") }),
            h("span", { class: "cmdbar-item__label", text: cmd.label }),
            cmd.hint ? h("span", { class: "cmdbar-item__hint", text: cmd.hint }) : null,
          ].filter(Boolean)
        )
      );
    });
    setChildren(list, rows);
    empty.hidden = shown.length > 0;
    mark();
  };

  function onKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!shown.length) return;
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      mark();
    } else if (event.key === "Enter") {
      if (event.target === closeBtn) return;
      event.preventDefault();
      run(active);
    } else if (event.key === "Tab") {
      // The focus stays in the dialog: the field and Close.
      event.preventDefault();
      (doc.activeElement === input ? closeBtn : input).focus();
    }
  }

  function close({ refocus = true } = {}) {
    if (open?.overlay !== overlay) return;
    open = null;
    doc.removeEventListener("keydown", onKey, true);
    overlay.remove();
    if (refocus) back?.focus?.();
  }

  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });
  input.addEventListener("input", () => {
    active = 0;
    draw();
  });
  doc.addEventListener("keydown", onKey, true);
  draw();
  doc.body.appendChild(overlay);
  input.focus();
  // Drawn again as what it offers is read, as Contacts once it loads.
  open = { close, overlay, refresh: draw };
  return open;
}

/**
 * Ctrl K, ⌘K, and / outside a field, open the command bar while `enabled()`.
 * @param {{ open: () => void, enabled: () => boolean, doc?: Document }} opts
 * @returns {() => void} removes the shortcut
 */
export function installCommandBarShortcut({ open: openIt, enabled, doc = globalThis.document } = {}) {
  const typingIn = (el) => {
    const tag = String(el?.tagName ?? "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select" || Boolean(el?.isContentEditable);
  };
  const onKey = (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const key = String(event.key ?? "");
    const combo = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key.toLowerCase() === "k";
    const slash = key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !typingIn(event.target);
    if (!combo && !slash) return;
    if (!isCommandBarOpen() && !enabled?.()) return;
    event.preventDefault();
    openIt?.();
  };
  doc?.addEventListener?.("keydown", onKey);
  return () => doc?.removeEventListener?.("keydown", onKey);
}
