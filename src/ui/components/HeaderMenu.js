import { menuKeys } from "./MenuKeys.js";

const NO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * A menu that hangs from a button in the header, one open at a time: under its
 * button, or over it where there's no room, inside the window. A click outside
 * it, Escape and a resize close it, and its button says whether it's open.
 *
 * @param {{ insets?: () => { top: number, right: number, bottom: number, left: number } }} [opts] - `insets`: what the
 *   window's edges cover, for a menu that stays clear of them and scrolls within what they leave
 */
export function createHeaderMenu({ insets } = {}) {
  let menuEl = null;
  let anchor = null;

  const onDown = (e) => {
    if (menuEl && !menuEl.contains(e.target) && !anchor.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };

  function close() {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;
    document.removeEventListener("mousedown", onDown);
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("resize", close);
    anchor.setAttribute("aria-expanded", "false");
    anchor = null;
  }

  // `menu`, with its role="menu" in it, under `anchorEl`.
  function show(anchorEl, menu) {
    document.body.appendChild(menu);
    menuEl = menu;
    anchor = anchorEl;

    const r = anchorEl.getBoundingClientRect();
    const safe = insets?.() ?? NO_INSETS;
    // As tall as the window leaves it inside that area, scrolling past it.
    if (insets) menu.style.maxHeight = `calc(100vh - ${16 + safe.top + safe.bottom}px)`;
    const menuWidth = Math.max(260, menu.offsetWidth || 0);
    const menuHeight = menu.offsetHeight || 0;
    const left = Math.max(8 + safe.left, Math.min(r.left, window.innerWidth - safe.right - menuWidth - 8));
    const below = r.bottom + 8;
    const above = r.top - menuHeight - 8;
    const top = below + menuHeight <= window.innerHeight - safe.bottom - 8 ? below : Math.max(8 + safe.top, above);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    anchor.setAttribute("aria-expanded", "true");
    menuKeys(menu.querySelector("[role=menu]"), { anchor, close });
  }

  return {
    show,
    close,
    get isOpen() {
      return Boolean(menuEl);
    },
  };
}
