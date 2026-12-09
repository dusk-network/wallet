// Sets <html data-theme> before the page paints, from the mirror of Settings'
// Appearance (src/shared/theme.js): no flash of the other look. A classic
// script of the page's own origin, which every page's CSP allows.
(function () {
  var pref = "system";
  try {
    var kept = window.localStorage.getItem("dusk_theme_v1");
    if (kept === "light" || kept === "dark") pref = kept;
  } catch (e) {
    // No storage: as the system says.
  }
  var dark = pref === "dark";
  if (pref === "system") {
    try {
      dark = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch (e) {
      dark = false;
    }
  }
  var root = document.documentElement;
  root.setAttribute("data-theme", dark ? "dark" : "light");
  root.setAttribute("data-theme-pref", pref);
})();
