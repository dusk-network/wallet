import fs from "node:fs";
import path from "node:path";

/**
 * Build-time generator for HTML shells.
 *
 * Why:
 * - Extension builds ship static HTML shells from /public (popup/full/options/etc.)
 * - Tauri dev uses the project root index.html (Vite serves / from repo root)
 * - These shells were drifting as they are mostly copy/paste
 *
 * This script makes the shells deterministic from a single source.
 */

const ROOT = process.cwd();

function writeIfChanged(relPath, next) {
  const absPath = path.resolve(ROOT, relPath);

  let prev = null;
  try {
    prev = fs.readFileSync(absPath, "utf8");
  } catch {
    // ignore
  }

  if (prev === next) return false;
  fs.writeFileSync(absPath, next, "utf8");
  return true;
}

// The Dusk mark and wordmark, inline and in the text's colour (as the web
// wallet's DuskGlyph and DuskWordmark draw them): sharp in light and dark.
const GLYPH_PATH = "M45.2309 0.016588C41.986 -0.0714174 38.8181 0.192599 35.7711 0.764634C15.3996 4.61487 0 22.513 0 43.9973C0 65.4816 15.4106 83.3797 35.7821 87.2299C38.4441 87.736 41.194 88 43.9989 88C68.8913 88 88.9548 67.3187 87.9649 42.2042C87.0519 19.2458 68.1983 0.632626 45.2309 0.016588ZM45.9899 79.1444C45.2419 79.1885 44.7579 78.3304 45.2199 77.7364C52.4577 68.4188 56.7806 56.7141 56.7806 43.9973C56.7806 31.2805 52.4687 19.5648 45.2199 10.2582C44.7579 9.66418 45.2309 8.80613 45.9789 8.85013C64.5024 9.88419 79.1981 25.2191 79.1981 43.9973C79.1981 62.7754 64.5134 78.1104 45.9899 79.1444Z";
const WORDMARK_PATHS = ["M15.568.218c-1.117-.03-2.207.06-3.256.256C5.3 1.796 0 7.941 0 15.317s5.304 13.52 12.316 14.842c.916.174 1.862.264 2.828.264 8.568 0 15.473-7.1 15.132-15.722C29.962 6.82 23.473.43 15.568.218m.261 27.165c-.257.015-.424-.28-.265-.483a18.8 18.8 0 0 0 3.98-11.583c0-4.366-1.485-8.388-3.98-11.583-.159-.204.004-.499.261-.484 6.376.355 11.434 5.62 11.434 12.067s-5.054 11.711-11.43 12.066", "M43.286 26.361h6.91c6.173 0 11.177-4.992 11.177-11.149S56.369 4.063 50.196 4.063h-6.91V7.51h6.91c4.265 0 7.722 3.449 7.722 7.703s-3.457 7.703-7.722 7.703h-6.91zm50.254-.251q1.64.57 3.694.57 2.487.001 4.311-.754 1.84-.771 2.828-2.266 1.005-1.51 1.004-3.684 0-2.08-.911-3.33-.897-1.248-2.488-1.957-1.592-.71-4.219-1.356-1.685-.417-2.642-.802-.958-.4-1.453-1.002-.495-.616-.494-1.572 0-.97.51-1.665.51-.693 1.452-1.048.958-.37 2.225-.37 1.128 0 2.087.386a4.7 4.7 0 0 1 1.668 1.094 5.1 5.1 0 0 1 1.113 1.696l2.859-1.835a6.75 6.75 0 0 0-1.638-2.404q-1.067-1.017-2.627-1.557-1.546-.54-3.508-.54-2.287 0-4.033.771-1.746.756-2.735 2.25-.975 1.481-.974 3.607 0 1.881.85 3.099.85 1.201 2.38 1.926 1.545.71 4.048 1.326 1.747.431 2.736.848 1.004.416 1.529 1.078.541.663.541 1.758 0 .97-.541 1.664-.525.679-1.53 1.049t-2.41.37q-1.344 0-2.426-.463a5.8 5.8 0 0 1-1.839-1.248 6.3 6.3 0 0 1-1.22-1.82l-2.952 1.866q.772 1.572 1.962 2.666 1.206 1.08 2.844 1.65m-23.221-.349q1.977.987 4.836.987 2.843 0 4.821-.987 1.979-1.002 2.967-2.851.99-1.85.989-4.455V4.152h-3.57v14.104q0 2.697-1.313 4.038-1.314 1.341-3.894 1.341t-3.91-1.34q-1.313-1.341-1.313-4.04V4.153h-3.585v14.304q0 2.574 1.004 4.44 1.005 1.864 2.967 2.866m40.583.616V4.152h3.57v10.035h.031q.294-.324.649-.678.371-.37.757-.771l8.561-8.586h4.373l-9.241 9.372 9.087 12.855h-4.204l-7.371-10.59-2.642 2.544v8.046z"];

const GLYPH = `<svg class="brand-mark__glyph" viewBox="0 0 88 88" aria-hidden="true" focusable="false"><path fill="currentColor" d="${GLYPH_PATH}"/></svg>`;
const WORDMARK = `<svg class="brand-wordmark" viewBox="0 0 129 31" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="${WORDMARK_PATHS[0]}"/><path fill="currentColor" d="${WORDMARK_PATHS[1]}"/></svg>`;

/** `lines`, each `n` spaces in, where a template puts it at the start of a line. */
const inset = (n, lines) => lines.replace(/^(?=.)/gm, " ".repeat(n));

const BRAND_MARK = `<div class="brand-mark" aria-hidden="true">
  ${GLYPH}
</div>`;

// The full view's brand: the mark, DUSK, a thin line and WALLET; Home once a
// wallet is open.
const BRAND_HOME = `<button class="brand-home" type="button" data-route="home" aria-label="Dusk Wallet, home">
  <span class="brand-mark" aria-hidden="true">${GLYPH}</span>
  ${WORDMARK}
  <span class="brand-divider" aria-hidden="true"></span>
  <span class="brand-app" aria-hidden="true">Wallet</span>
</button>`;

const NETWORK_PILL = `<button
  class="panel-subtitle network-pill"
  id="network-pill"
  type="button"
  aria-haspopup="menu"
  aria-expanded="false"
>
  <span class="network-pill__label">Loading…</span>
  <span class="network-pill__chev" aria-hidden="true">▾</span>
</button>`;

// The full view's pages: a top bar's tabs on a desktop, a tab bar along the
// bottom on a phone. Send, Receive, Shield and Stake are Home's own actions,
// and the command bar's. Then the command bar's button: Ctrl K, ⌘K or / open
// it too (CommandBar.js).
const FULL_NAV = `<nav class="full-nav" aria-label="Wallet pages">
  <button class="full-nav-item" type="button" data-route="home">Home</button>
  <button class="full-nav-item" type="button" data-route="activity">Activity</button>
  <button class="full-nav-item" type="button" data-route="stake">Staking</button>
  <button class="full-nav-item" type="button" data-route="contacts">Contacts</button>
</nav>

<button
  class="cmd-search"
  id="cmd-search"
  type="button"
  aria-haspopup="dialog"
  aria-keyshortcuts="Control+K Meta+K /"
  aria-label="Search actions, contacts and activity"
>
  <span class="cmd-search__text">Search</span>
  <kbd class="cmd-search__kbd">Ctrl K</kbd>
</button>

`;

/**
 * A page: its head, then `body` and its script.
 *
 * Before the stylesheet: the look Settings' Appearance chose, set before the
 * page paints (public/theme-init.js). Vite, which builds the root index.html
 * for the web and serves it for the app's dev server, leaves it as it is
 * (`vite-ignore`, which it drops from what it writes): the page with `root`.
 */
const page = ({ root = "", comment = "", title = "Dusk Wallet", viewport = ", viewport-fit=cover", styles = ["ui.css"], bodyClass, body, entry = "popup.js" }) => `<!doctype html>
${comment}<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0${viewport}" />
    <title>${title}</title>
    <meta name="color-scheme" content="light dark" />
    <script ${root && "vite-ignore "}src="${root}theme-init.js"></script>
${styles.map((href) => `    <link rel="stylesheet" href="${root}${href}" />`).join("\n")}
  </head>
${body(bodyClass)}
    <script type="module" src="${entry}"></script>
  </body>
</html>
`;

// The wallet's panel: the header, a landmark, as its top row (the full
// view's top bar), and the content, the main landmark.
const panel = (brand, nav = "") => `<div class="panel">
  <header class="panel-header">
    <div class="brand">
${inset(6, `${brand}\n${NETWORK_PILL}`)}
    </div>

${inset(4, nav)}    <div class="header-actions" id="header-actions"></div>
  </header>

  <main class="panel-content">
    <div id="app"></div>
  </main>
</div>`;

const popupBody = (bodyClass) => `
  <body class="${bodyClass}">
${inset(4, panel(BRAND_MARK))}
`;

const fullBody = (bodyClass, note = "") => `
  <body class="${bodyClass}">
    <div class="full-wrap">
${inset(6, panel(BRAND_HOME, FULL_NAV))}
    </div>
${note}`;

// The approval window's: the mark, and the network the request is on.
const approvalBody = (bodyClass) => `  <body class="${bodyClass}">
    <div class="panel">
      <div class="panel-header">
        <div class="brand">
${inset(10, BRAND_MARK)}
        </div>
        <div class="ap-network" id="approval-network" hidden></div>
      </div>

      <div class="panel-content">
        <main id="app"></main>
      </div>

      <div class="ap-actions" id="approval-actions" hidden></div>
    </div>
`;

const DEV_COMMENT = `<!--
  Development entrypoint for the Tauri desktop/mobile app.

  Why this file exists:
  - Vite dev server serves \`/\` from the project root's index.html.
  - The extension build uses HTML files in /public (popup.html/full.html/etc.)
    which reference built JS filenames (popup.js) and are copied to dist.
  - In dev mode, those built filenames don't exist; modules are served from /src.

  So this file mirrors the production UI shell but loads /src/popup.js.

  TODO: Find a way to mount this file in a nicer way
-->
`;

const INDEX_NOTE = `
    <!-- For the extension, this is also used by full.html/popup.html. For Tauri desktop/mobile, it's convenient to have a default index.html. -->
`;

const SHELLS = {
  "public/popup.html": { bodyClass: "page--popup", body: popupBody },
  "public/full.html": { bodyClass: "page--full", body: fullBody },
  "public/index.html": { bodyClass: "page--full", body: (bodyClass) => fullBody(bodyClass, INDEX_NOTE) },
  "public/options.html": { bodyClass: "page--full page--options", body: fullBody },
  "public/notification.html": {
    title: "Dusk Wallet Request",
    viewport: "",
    styles: ["ui.css", "notification.css"],
    bodyClass: "page--notification",
    body: approvalBody,
    entry: "notification.js",
  },
  // Tauri dev server entrypoint.
  "index.html": { root: "/", comment: DEV_COMMENT, bodyClass: "page--full", body: fullBody, entry: "/src/popup.js" },
};

const changed = Object.entries(SHELLS).filter(([file, shell]) => writeIfChanged(file, page(shell))).map(([file]) => file);

if (changed.length) {
  // eslint-disable-next-line no-console
  console.log(`Generated shells: ${changed.join(", ")}`);
}
