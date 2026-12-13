// The wallet's look: Calm Look light or dark, or as the system says. Pure, for
// settings (any context) and the pages (src/ui/lib/theme.js) alike.

/** The localStorage mirror each page reads before it paints (public/theme-init.js). */
export const THEME_STORAGE_KEY = "dusk_theme_v1";

/** Appearance's choices, in order. */
export const THEME_OPTIONS = Object.freeze([
  Object.freeze({ value: "system", label: "System" }),
  Object.freeze({ value: "light", label: "Light" }),
  Object.freeze({ value: "dark", label: "Dark" }),
]);

/** Appearance's default: as the system says. */
export const DEFAULT_THEME = "system";

/**
 * A stored or chosen appearance as one of the choices: the default for anything else.
 * @param {unknown} value
 * @returns {"system" | "light" | "dark"}
 */
export function normalizeTheme(value) {
  return value === "light" || value === "dark" || value === "system" ? value : DEFAULT_THEME;
}

/**
 * The look a choice comes to: System as the system prefers.
 * @param {unknown} pref
 * @param {boolean} systemDark - whether the system prefers dark
 * @returns {"light" | "dark"}
 */
export function resolveTheme(pref, systemDark) {
  const p = normalizeTheme(pref);
  if (p === "system") return systemDark ? "dark" : "light";
  return p;
}
