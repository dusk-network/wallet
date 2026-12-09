// Popup/Full/Options UI entry.
import { isPopupView, isFullView } from "./env.js";
import { emptyAddressBook, state, ONBOARD_ROUTES } from "./state.js";
import { switchContext } from "./context.js";
import { invalidateOverviewReads, refreshOverview, getActiveOrigin } from "./overview.js";
import { h, setChildren } from "../lib/dom.js";
import { siteHostNodes } from "../lib/originDisplay.js";
import { siteName } from "../lib/strings.js";
import { MOTION } from "../lib/motion.js";
import { screenShown } from "../lib/clickGuard.js";
import { installSystemBack } from "../lib/systemBack.js";
import { installWebHistory } from "../../web/history.js";
import { WEB_LOCK_NOTICES } from "../../web/session.js";
import { installKeyboardRoom } from "../lib/keyboard.js";
import { isPhone } from "../lib/device.js";
import { createToaster } from "../components/Toast.js";
import { balancesHidden } from "../components/Balance.js";
import { ownProfileName } from "../components/ProfileName.js";
import { contactNameText } from "../lib/contactNames.js";
import { txStatusToast } from "./txToast.js";
import { createNetworkMenuController } from "../components/NetworkMenu.js";
import { createAccountMenuController } from "../components/AccountMenu.js";
import { createHeaderRenderer } from "./header.js";
import { installTheme, syncThemeSetting } from "../lib/theme.js";
import { onDesktopShellChange } from "../lib/layout.js";
import { iconSvg } from "../components/ActionIcon.js";
import { closeCommandBar, installCommandBarShortcut, isCommandBarOpen, openCommandBar } from "../components/CommandBar.js";
import { walletCommands } from "./commands.js";
import { copyToClipboard } from "../lib/clipboard.js";
import { send as rawSend, teardownWebPageSync } from "../../wallet/bus.js";
import { WALLET_MESSAGE_EVENT } from "../../shared/constants.js";
import { ERROR_CODES } from "../../shared/errors.js";
import { safeBigInt } from "../../shared/amount.js";
import { makeSozuStDuskToken } from "../../shared/sozuAdapter.js";
import { activityKey, activityRows, ensureActivity, lookForPayments, refreshActivitySoon, selected, sozuFactOfSent } from "./activity.js";
import { LOOK_MS } from "./views/requests.js";
import { checkArrivals } from "./arrivals.js";
import { arrivalCheckDelay, awaitingArrival, loadArrivals, payoutOf } from "../../shared/bridgeArrival.js";
import { saveHandedExport } from "./activityExport.js";
import { siteLastSeen } from "../../shared/siteRecords.js";
import { forgetRequestLink, requestDraftOf } from "../lib/requestLink.js";
import { asKept, forgetSendDraft, holdsPayment, keepOpenRequest, keepOpenSend, keepSendDraft, loadKeptSend, takeOpenRequest, takeOpenSend } from "../lib/sendDraft.js";
import { retriedAsIs } from "../lib/waiting.js";
import { listenForBack, listenForLinks, moveAppToBack, stepBack, steppedAway } from "../../platform/native.js";
import { openedFromNotice } from "../../platform/notices.js";
import { keepIncomingWatched } from "./incoming.js";

import { homeView } from "./views/home.js";
import { receiveView } from "./views/receive.js";
import { askLeaveSend, sendFormView, sendConfirmView } from "./views/send.js";
import { convertFormView, convertConfirmView } from "./views/convert.js";
import { stakeFormView, stakeConfirmView } from "./views/stake.js";
import { readStakingAgain, sozuConfirmView } from "./views/sozu.js";
import { WENT_AFTER_ALL_TEXT, noteTxStatus, reviewOf, sentAnnouncement, sentIsFinal, sentStatus, sentView } from "./views/sent.js";
import {
  assetAddTokenView,
  assetAddNftView,
  assetTokenView,
  assetTokenConfirmView,
  assetNftView,
  readWatchedAgain,
} from "./views/assets.js";
import { optionsView } from "./views/options.js";
import { addressBookView } from "./views/addressbook.js";
import { listAddressBook } from "../../shared/addressBook.js";
import { txDetailsView } from "./views/txDetails.js";
import {
  onboardingWelcomeView,
  onboardingCreatePasswordView,
  onboardingCreatePhraseView,
  onboardingCreateConfirmView,
  onboardingImportView,
  restoreWalletView,
} from "./views/onboarding.js";
import { lockedView } from "./views/locked.js";
import { changePasswordView, recoveryPhraseView, checkWordsView, removeWalletView, resetWalletView, sendPasswordView } from "./views/wallets.js";
import { cancelSendPassword } from "../components/SendPasswordDialog.js";
import { getRuntimeKind, isExtensionRuntime, isTauriRuntime } from "../../platform/runtime.js";
import {
  getExtensionApi,
  runtimeGetURL,
  tabsCreate,
  tabsGetCurrent,
} from "../../platform/extensionApi.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";
const WEB_BASE = typeof import.meta !== "undefined" && import.meta.env?.BASE_URL ? import.meta.env.BASE_URL : "/";

// The Calm Look, light or dark, as Settings' Appearance says (theme-init.js
// set it before the page painted); then as the wallet's settings have it.
installTheme();

// Useful for CSS tweaks per platform (extension vs tauri vs web).
try {
  document.body.dataset.runtime = getRuntimeKind();
  document.body.dataset.view = isPopupView ? "popup" : isFullView ? "full" : "app";
  // A phone shows the popup as a page of its own (Firefox for Android): it fills it.
  if (isPopupView && isPhone()) {
    document.body.dataset.phone = "true";
  }
} catch {
  // ignore
}

const app = document.getElementById("app");
// The page the wallet's drawn on: the request link it was opened with goes
// from this page's address, as its Back entries are this page's (systemBack).
const page = globalThis.window;
const headerActionsHost = document.getElementById("header-actions");
// Toasts live outside #app, which scrolls and is redrawn.
const toaster = createToaster();
const fullNav = document.querySelector(".full-nav");
// The full view's top bar: its brand goes Home, and Search opens the command bar.
const brandHome = document.querySelector(".brand-home");
const cmdSearch = document.getElementById("cmd-search");
const ext = getExtensionApi();
// On a phone, what's typed in stays above the keyboard (keyboard.js).
const keyboard = installKeyboardRoom();

function isWalletLockedResponse(value) {
  const err = value?.error ?? value;
  const message = String(err?.message ?? err ?? "");
  return /wallet locked/i.test(message);
}

// The screens of a wallet being added, removed, or a new password: unlocked only.
const WALLET_ROUTES = new Set(["wallet_add", "wallet_add_phrase", "wallet_add_confirm", "wallet_add_import", "wallet_remove", "change_password", "send_password", "recovery_phrase", "check_words"]);

// The screen Settings or Add wallet opens from, for its Back to return to:
// home from Settings' own pages and a setup.
function cameFrom() {
  const route = String(state.route || "home");
  return route === "options" || WALLET_ROUTES.has(route) || ONBOARD_ROUTES.has(route) ? "home" : route;
}

function openSettings() {
  if (state.route !== "options") state.optionsFrom = cameFrom();
  state.route = "options";
}

// Where the unlock after a lock returns to: the screen locked on, but for a
// wallet form, whose words and passwords a lock drops: the screen it was
// opened from, Settings or Add wallet's.
function afterLock(route) {
  if (!WALLET_ROUTES.has(route)) return route;
  return route.startsWith("wallet_add") ? state.onboard?.from || "home" : "options";
}

// Monotonic UI render generation: advanced synchronously on lock/invalidation so
// stale pre-lock Overview/render replies never repaint an unlocked view.
let renderGeneration = 0;
let lastKnownResetEpoch = null;

function dismissBodyOverlays() {
  try {
    for (const overlay of [...document.querySelectorAll(".qrscan-overlay")]) {
      const cancel = overlay.querySelector("[data-back]");
      if (cancel && typeof cancel.click === "function") cancel.click();
      else overlay.remove();
    }
  } catch {
    // ignore
  }
}

function applyLockedOverviewPatch({ reason = "", fromOtherTab = false, pageHide = false } = {}) {
  try {
    const wasUnlockedBefore = Boolean(state.overview?.isUnlocked);
    // Locked here or elsewhere: whatever began unlocked is for nothing now;
    // but where the lock's own unlock returns to (leave), which is this lock's.
    const returning = state.returnTo?.context === state.context;
    switchContext(state, "lock");
    if (returning) state.returnTo.context = state.context;
    acctMenu.close();
    closeCommandBar();
    cancelSendPassword();
    stopArrivalChecks();
    // A wallet being added (or any onboarding/create screen on web pagehide) keeps nothing of its phrase/password.
    state.route = pageHide && ONBOARD_ROUTES.has(state.route) ? "onboard_welcome" : afterLock(state.route);
    if (state.onboard?.adding || pageHide) {
      state.onboard = { mode: null, mnemonic: null, password: "", reveal: false };
    }
    if (IS_WEB_BUILD) {
      renderGeneration += 1;
      invalidateOverviewReads();
      netMenu.close();
      dismissBodyOverlays();
      if (pageHide) state.addressBook = emptyAddressBook();
      // Wipe secret fields, kept forms, and unlocked/onboarding DOM immediately before async refresh runs.
      try {
        for (const field of app?.querySelectorAll?.(SECRET_FIELDS) ?? []) field.value = "";
        if (keptForm) {
          wipeForm(keptForm);
          keptForm = null;
        }
        if ((wasUnlockedBefore || pageHide) && app) {
          app.innerHTML = "";
          mounted = null;
          document.body.dataset.walletReady = "false";
        }
      } catch {
        // ignore
      }
      const prev = state.overview;
      // Scrub all wallet-private fields (txs, wallets, accountNames, waitingSends, walletKey, balances).
      state.overview = {
        hasVault: reason === "reset" ? false : prev?.hasVault ?? false,
        isUnlocked: false,
        accounts: [],
        addresses: [],
        balance: null,
        shieldedBalance: null,
        txs: [],
        wallets: [],
        accountNames: {},
        waitingSends: [],
        walletKey: "",
        nodeUrl: prev?.nodeUrl,
        proverUrl: prev?.proverUrl,
        archiverUrl: prev?.archiverUrl,
        networkName: prev?.networkName,
        networkStatus: prev?.networkStatus,
        hideBalances: prev?.hideBalances,
        theme: prev?.theme,
        autoLockTimeoutMinutes: prev?.autoLockTimeoutMinutes,
        vaultRevision: prev?.vaultRevision,
        resetEpoch: prev?.resetEpoch,
      };
      // Redraw #header-actions synchronously from the scrubbed locked overview so the
      // profile chip never lingers in a pagehide/bfcache snapshot before async render runs.
      try {
        renderHeader(headerOf(state.overview));
      } catch {
        // ignore if called before header initializes
      }
      if (wasUnlockedBefore && fromOtherTab) {
        if (reason === "reset") {
          state.draft = null;
          forgetRequestLink(page);
          forgetSendDraft();
          state.lockNotice = "";
          showToast(WEB_LOCK_NOTICES.reset);
        } else {
          if (reason === "restore") {
            state.draft = null;
            forgetRequestLink(page);
            forgetSendDraft();
          }
          if (Object.hasOwn(WEB_LOCK_NOTICES, reason)) {
            state.lockNotice = WEB_LOCK_NOTICES[reason];
            activeLockedView?.updateNotice?.(state.lockNotice);
          }
        }
      }
    } else {
      state.overview = {
        ...(state.overview ?? {}),
        isUnlocked: false,
        accounts: [],
        addresses: [],
        balance: null,
        shieldedBalance: null,
      };
    }
    state.needsRefresh = true;
  } catch {
    // ignore
  }
}

let lockRefreshTimer = null;
function scheduleLockedRefresh(opts) {
  applyLockedOverviewPatch(opts);
  if (lockRefreshTimer) clearTimeout(lockRefreshTimer);
  lockRefreshTimer = setTimeout(() => {
    lockRefreshTimer = null;
    render({ forceRefresh: true }).catch(() => {});
  }, 0);
}

async function send(message) {
  const response = await rawSend(message);
  if (isWalletLockedResponse(response)) {
    scheduleLockedRefresh();
  }
  return response;
}

// Whose stDUSK discovery it is: one wallet's (its first public account), on
// one network, for one profile and pool token.
function stDuskWatchKey(ov, profileIndex, contractId) {
  return [
    String(ov?.accounts?.[0] ?? ""),
    String(ov?.nodeUrl ?? ""),
    String(profileIndex ?? 0),
    String(contractId ?? "").toLowerCase(),
  ].join("|");
}

async function maybeAutoWatchDashboardStDusk(ov) {
  try {
    if (!ov?.isUnlocked) return;
    if (state.route !== "home") return;

    const profileIndex = Number(ov?.selectedAccountIndex ?? 0) || 0;
    const st = (state.sozuAutoWatch ??= { key: "", pending: "" });

    const statusResp = await send({ type: "DUSK_UI_GET_SOZU_STATUS", profileIndex });
    if (statusResp?.error) return;

    const status = statusResp?.result ?? statusResp ?? {};
    const contractId = status?.contracts?.["staked-dusk"];
    const balance = safeBigInt(status?.position?.stDuskBalanceLux ?? 0, 0n);
    if (!contractId || balance <= 0n) return;

    const key = stDuskWatchKey(ov, profileIndex, contractId);
    if (st.key === key || st.pending === key) return;

    const assetsResp = await send({ type: "DUSK_UI_ASSETS_GET", profileIndex });
    const assets = assetsResp?.result ?? assetsResp ?? {};
    const tokens = Array.isArray(assets?.tokens) ? assets.tokens : [];
    if (tokens.some((t) => String(t?.contractId ?? "").toLowerCase() === String(contractId).toLowerCase())) {
      st.key = key;
      return;
    }

    st.pending = key;
    const watchResp = await send({
      type: "DUSK_UI_ASSETS_WATCH_TOKEN",
      profileIndex,
      token: makeSozuStDuskToken(contractId),
      walletId: String(ov.accounts?.[0] ?? ""),
    });
    if (watchResp?.error) return;

    st.key = key;
    readWatchedAgain(state);
  } catch {
    // Dashboard asset discovery is best-effort; it must not block wallet use.
  } finally {
    try {
      if (state.sozuAutoWatch?.pending) state.sozuAutoWatch.pending = "";
    } catch {
      // ignore
    }
  }
}

// Animate route changes only.
let lastAnimatedRoute = null;
let viewAnimTimer = null;
function pulseViewAnimation() {
  try {
    if (!app) return;
    app.classList.remove("view-animate");
    // Force reflow so the animation can replay.
    void app.offsetWidth;
    app.classList.add("view-animate");
    if (viewAnimTimer) clearTimeout(viewAnimTimer);
    viewAnimTimer = setTimeout(() => {
      try {
        app.classList.remove("view-animate");
      } catch {}
    }, MOTION.base + 50);
  } catch {
    // ignore
  }
}

// A view that comes up at once: no rise, not even one the screen before it
// still had under way.
function stopViewAnimation() {
  if (viewAnimTimer) clearTimeout(viewAnimTimer);
  viewAnimTimer = null;
  app?.classList.remove("view-animate");
}

// The Reviews: they, and the steps either side of them, come up at once, as
// Send's do, never half faded in, when a faded Confirm would read as off.
const REVIEW_ROUTES = new Set(["confirm", "convert_confirm", "stake_confirm", "sozu_confirm", "asset_token_confirm"]);

// The screen last shown, locked or not: a new one starts its confirm's click guard.
let lastShown = "";

// Retain the mounted unlock nodes, not a password copy in application state:
// the unlock form's, or the restore's ("unlock" | "restore").
let activeLockedView = null;
let activeLockedScreen = "";
// The screen last drawn, to start a new one at its top.
let lastScreen = "";
// The nodes #app shows: drawn again as the same nodes (the unlock form, a
// kept wallet form), a screen stays as it is.
let mounted = null;

// A wallet form being filled in (Add wallet's words and password, Remove
// wallet, Change password) stays mounted through redraws that aren't about
// it, as the unlock form does: what's typed, and a submit under way, stay.
// Another screen, another wallet or a lock drops it, with what was typed;
// but not while its own submit runs (`busy`), whose doing a wallet change
// may be.
let keptForm = null;

// The fields that hold a secret: a recovery phrase's words, and passwords.
const SECRET_FIELDS = '.mnemonic-input input, input[type="password"]';

// The context the screen shown was drawn in (context.js).
let mountedContext;

// A field being typed in: focused on the screen, typed in moments ago or
// with a phone's keyboard composing in it. Swapped for its twin under the
// typing, as a redraw does, a phone's keyboard loses what it's composing:
// letters go, or come in another order. A redraw of the same screen waits
// till the typing stops (setApp), and is drawn then from what's read.
const TYPING_SETTLES_MS = 700;
let typedAt = 0;
let composing = false;
let redrawTimer = null;
const typingField = (el) =>
  Boolean(el && app?.contains?.(el)) &&
  !el.readOnly &&
  !el.disabled &&
  (el.localName === "textarea" || (el.localName === "input" && /^(text|search|email|url|tel|password|number)$/.test(String(el.getAttribute?.("type") ?? "text"))));
function typingNow() {
  return typingField(document.activeElement) && (composing || Date.now() - typedAt < TYPING_SETTLES_MS);
}
// A field whose own picker the phone may have open over the page as long as
// it's focused: a list, a date's. Swapped for its twin, its picker closes and
// the next taps land on the page under it (Sofía's, in the app: the export's
// dates closed by themselves within seconds, four tries for two dates). A
// redraw of the same screen waits till it's left.
const pickerField = (el) =>
  Boolean(el && app?.contains?.(el)) &&
  !el.disabled &&
  (el.localName === "select" || (el.localName === "input" && /^(date|time|datetime-local|month|week)$/.test(String(el.getAttribute?.("type") ?? ""))));
// A choice made in it (change) closes its picker: the redraw that choice
// asks for, and any after it, are drawn at once till it's pressed again,
// which may open it (Astra's: Period's own Choose dates showed no days till
// something else was focused, as a list keeps the focus once its picker
// closes).
let pickerShut = null;
const pickingNow = () => pickerField(document.activeElement) && document.activeElement !== pickerShut;
function redrawOnceTyped() {
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => {
    redrawTimer = null;
    if (typingNow() || pickingNow()) redrawOnceTyped();
    else render({ cached: true }).catch(() => {});
  }, TYPING_SETTLES_MS);
}
try {
  document.addEventListener("input", (e) => {
    if (typingField(e?.target)) typedAt = Date.now();
  }, true);
  document.addEventListener("compositionstart", (e) => {
    if (typingField(e?.target)) composing = true;
  }, true);
  document.addEventListener("compositionend", () => {
    composing = false;
    typedAt = Date.now();
  }, true);
  document.addEventListener("focusout", () => {
    composing = false;
  }, true);
  document.addEventListener("change", (e) => {
    if (pickerField(e?.target)) pickerShut = e.target;
  }, true);
  for (const type of ["pointerdown", "keydown"]) {
    document.addEventListener(type, (e) => {
      if (pickerShut && (e?.target === pickerShut || pickerShut.contains?.(e?.target))) pickerShut = null;
    }, true);
  }
} catch {
  // ignore
}

function wipeForm(form) {
  for (const node of form?.children ?? []) {
    for (const field of node.querySelectorAll?.("input, textarea") ?? []) field.value = "";
  }
}

function keepForm(build) {
  const kept = keptForm;
  if (kept && kept.route === state.route) {
    if (kept.children.busy?.()) kept.context = state.context;
    if (kept.context === state.context) return kept.children;
  }
  wipeForm(kept);
  keptForm = { route: state.route, context: state.context, children: build() };
  return keptForm.children;
}

function setApp(children) {
  if (!app) return;

  // Trigger a small transition only when the route changes.
  try {
    const r = state?.route;
    if (r && r !== lastAnimatedRoute) {
      const prev = lastAnimatedRoute;
      // Keep lastAnimatedRoute in sync even if we skip animation.
      lastAnimatedRoute = r;

      // Home and its full Activity list move without the transition, and so
      // does a step to or from a Review.
      const isHomeTab = (x) => x === "home" || x === "activity";
      const isReviewStep = REVIEW_ROUTES.has(prev) || REVIEW_ROUTES.has(r);
      if (!(isHomeTab(prev) && isHomeTab(r)) && !isReviewStep) {
        pulseViewAnimation();
      } else {
        stopViewAnimation();
      }
    }
  } catch {
    // ignore
  }

  // A new screen opens at its top, not where the last one was scrolled to.
  let sameScreen = false;
  try {
    const screen = `${state?.route ?? ""}|${state?.route === "stake" ? state?.staking?.screen ?? "" : ""}`;
    // A Review's Confirm ignores clicks for a moment once it's up, after an
    // unlock too, whose button sits where Confirm does; never on a redraw.
    const shown = `${state?.overview?.isUnlocked === false ? "locked" : ""}|${screen}`;
    // The same screen, for the same wallet, profile and network, drawn again
    // while a field on it is typed in: it's drawn once the typing stops.
    if (children !== mounted && shown === lastShown && state?.context === mountedContext && (typingNow() || pickingNow())) {
      redrawOnceTyped();
      return;
    }
    if (shown !== lastShown) {
      lastShown = shown;
      screenShown();
    }
    sameScreen = screen === lastScreen;
    if (!sameScreen) {
      lastScreen = screen;
      keyboard.reset();
      const scroller = app.closest?.(".panel-content");
      if (scroller) scroller.scrollTop = 0;
      // The full view scrolls the page itself.
      if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
    }
  } catch {
    // ignore
  }

  if (children !== mounted) {
    // Redrawn in place (a watcher event, a refresh), the screen keeps the
    // focus on the same button or field, and a field its caret.
    const focused = sameScreen ? focusedControl() : null;
    // A recovery word or a password typed on the screen going goes first,
    // before the screen does: nothing of it stays in the page. One the new
    // screen keeps (a kept form) stays as it is.
    for (const field of app.querySelectorAll(SECRET_FIELDS)) {
      if (!children.some((child) => child?.contains?.(field))) field.value = "";
    }
    activeLockedView = null;
    if (keptForm && keptForm.children !== children) {
      wipeForm(keptForm);
      keptForm = null;
    }
    app.innerHTML = "";
    const siteBar = activeSiteBar(state.overview);
    if (siteBar) app.appendChild(siteBar);
    for (const child of children) app.appendChild(child);
    mounted = children;
    mountedContext = state?.context;
    if (focused) refocusControl(focused);
  }
  // Another screen than a request's own: the link the page opened with was
  // left, or paid, and goes from its address; and what a link or a QR code
  // filled in goes with it, not the next Send's. Not one that opened the app
  // before it had a wallet, which waits through the setup's screens.
  if (!onLinksScreens()) {
    const waitingThroughSetup = Boolean(IS_WEB_BUILD && state.draft?.linkSetup && ONBOARD_ROUTES.has(state.route));
    if (!waitingThroughSetup) {
      forgetRequestLink(page);
      if (state.draft?.filledIn && !(state.draft.linkSetup && ONBOARD_ROUTES.has(state.route))) state.draft = null;
    }
  }
  systemBack.sync();
}

// A request's screens: its Send, the Review and Sent after it, and Contacts
// picking its recipient. A lock leaves the route as it was; one as the app is
// left (leave) asks the password on Home, to return to the screen left, which
// is still the request's.
function onLinksScreens() {
  const left = state.returnTo?.context === state.context ? state.returnTo.route : null;
  const requests = (route) => ["send", "confirm", "sent"].includes(route) || (route === "contacts" && state.addressBook?.mode === "pick");
  return requests(state.route) || requests(left);
}

// The focused control in #app (a button, a disclosure or a field), by its
// words and its place among those with the same words; a field also by its
// name and placeholder, and with its caret, so typing goes on where it was.
const FOCUS_KEPT = "button, summary, input, select, textarea";

function focusedControl() {
  try {
    const el = document.activeElement;
    if (!el || !el.matches?.(FOCUS_KEPT) || !app.contains(el)) return null;
    // A Copy button saying Copied is still called by its own name (data-label).
    const key = (b) =>
      [b.tagName, b.textContent, b.getAttribute("data-label") ?? b.getAttribute("aria-label") ?? "", ...["name", "placeholder", "type"].map((a) => b.getAttribute(a) ?? "")].join("\n");
    const same = [...app.querySelectorAll(FOCUS_KEPT)].filter((b) => key(b) === key(el));
    let caret = null;
    try {
      if (typeof el.selectionStart === "number") caret = [el.selectionStart, el.selectionEnd, el.selectionDirection ?? "none"];
    } catch {
      // A field without a caret, such as a checkbox.
    }
    return { key: key(el), index: same.indexOf(el), keyOf: key, caret };
  } catch {
    return null;
  }
}

function refocusControl({ key, index, keyOf, caret }) {
  try {
    const match = [...app.querySelectorAll(FOCUS_KEPT)].filter((b) => keyOf(b) === key)[index];
    match?.focus?.();
    if (caret && typeof match?.setSelectionRange === "function") match.setSelectionRange(...caret);
  } catch {
    // ignore
  }
}

function showError(err) {
  return h("div", { class: "err", text: err?.message ?? String(err) });
}

// The top bar's tabs (and a phone's tab bar) mark a page only on that page
// itself: Send, Receive, Shield, Settings, a Review or a transaction's
// details aren't Home or Activity, and an underline there said they were
// (Joost's and Sofía's, round 14).
const TOP_ROUTES = new Set(["home", "activity", "stake", "contacts"]);

// A page the tabs lead to, as it opens: a phone shows its tab bar there, and
// not over a form, a Review or a sub-page.
function onTabPage(route) {
  if (route === "home" || route === "activity") return true;
  if (route === "stake") return (state?.staking?.screen ?? "overview") === "overview";
  if (route === "contacts") return state?.addressBook?.mode !== "pick" && (state?.addressBook?.view ?? "list") === "list";
  return false;
}

function updateFullNav() {
  try {
    if (!fullNav) return;
    const rawRoute = state?.route || "home";
    const tab = TOP_ROUTES.has(rawRoute) ? rawRoute : null;
    for (const item of fullNav.querySelectorAll("[data-route]")) {
      const itemRoute = item.getAttribute("data-route");
      const active = itemRoute === tab;
      item.classList.toggle("is-active", active);
      if (active) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    const walletReady = Boolean(state.overview?.hasVault && state.overview?.isUnlocked);
    document.body.dataset.tabRoute = String(walletReady && onTabPage(rawRoute));
    if (brandHome) brandHome.disabled = !walletReady;
  } catch {
    // ignore
  }
}

// To a page of the wallet's, from a tab, the brand or the command bar: as it
// opens from its own button, after `setup` readies what it shows.
async function goTo(route, setup) {
  netMenu.close();
  acctMenu.close();
  // Leaving Send or its Review: a payment in it goes only as Leave is chosen,
  // as Send's own Back asks; Stay keeps it, and so does a screen gone meanwhile.
  const from = state.route;
  if (from === "send" || from === "confirm") {
    if (!(await askLeaveSend(state.draft)) || state.route !== from) return;
    forgetSendDraft();
    state.draft = null;
  }
  state.route = route;
  // Staking opens on its overview, Contacts on its list, and Activity on all of it, as See all does.
  if (route === "stake" && state.staking) state.staking.screen = "overview";
  if (route === "contacts" && state.addressBook) {
    state.addressBook.mode = "manage";
    state.addressBook.view = "list";
  }
  if (route === "activity") state.activityFilter = "all";
  setup?.();
  state.needsRefresh = true;
  if (route !== "home") state.highlightTx = null;
  await render({ forceRefresh: true });
}

if (fullNav) {
  // Each page's icon, which a phone's tab bar shows over its name.
  const NAV_ICONS = { home: "home", activity: "activity", stake: "stake", contacts: "contacts" };
  for (const item of fullNav.querySelectorAll("[data-route]")) {
    const icon = NAV_ICONS[item.getAttribute("data-route")];
    if (icon) item.insertBefore(h("span", { class: "full-nav-ico", "aria-hidden": "true", html: iconSvg(icon) }), item.firstChild);
  }
  fullNav.addEventListener("click", async (event) => {
    const btn = event.target?.closest?.("[data-route]");
    if (!btn) return;
    const route = btn.getAttribute("data-route");
    if (!route) return;
    await goTo(route);
  });
}

brandHome?.addEventListener("click", () => {
  if (!state.overview?.hasVault || !state.overview?.isUnlocked) return;
  goTo("home").catch(() => {});
});

// The command bar: the wallet's actions and pages, its contacts and newest activity.
// Opened from the keyboard, Escape gives the focus back where it was (a field,
// a button); from the search button, or with nothing focused, to that button.
function openCommands({ fromKeyboard = false } = {}) {
  if (!state.overview?.isUnlocked) return;
  netMenu.close();
  acctMenu.close();
  const focused = document.activeElement;
  const bar = openCommandBar({
    opener: fromKeyboard && focused && focused !== document.body ? null : cmdSearch,
    getItems: () =>
      walletCommands(state.overview, {
        state,
        go: (route, setup) => {
          goTo(route, setup).catch(() => {});
        },
        openSettings: () => {
          onOpenOptions().catch(() => {});
        },
        copy: copyToClipboard,
        showToast,
      }),
  });
  // Contacts read once, if no page read them yet: the bar offers them as it said it would.
  if (bar && !state.addressBook?.loaded) {
    listAddressBook()
      .then((items) => {
        if (state.addressBook?.loaded) return;
        state.addressBook = { ...(state.addressBook || {}), loaded: true, loading: false, error: null, items };
        if (isCommandBarOpen()) bar.refresh();
      })
      .catch(() => {});
  }
}

if (cmdSearch) {
  cmdSearch.insertBefore(h("span", { class: "cmd-search__ico", "aria-hidden": "true", html: iconSvg("search") }), cmdSearch.firstChild);
  // ⌘K on a Mac.
  try {
    if (/Mac|iPhone|iPad/.test(String(globalThis.navigator?.platform || globalThis.navigator?.userAgent || ""))) {
      const kbd = cmdSearch.querySelector(".cmd-search__kbd");
      if (kbd) kbd.textContent = "⌘K";
    }
  } catch {
    // ignore
  }
  cmdSearch.addEventListener("click", () => openCommands());
}

installCommandBarShortcut({
  open: () => openCommands({ fromKeyboard: true }),
  // The full view with a wallet open, and nothing else open over it.
  enabled: () =>
    Boolean(
      document.body.classList.contains("page--full") &&
        state.overview?.hasVault &&
        state.overview?.isUnlocked &&
        !netMenu?.isOpen &&
        !acctMenu?.isOpen &&
        !document.querySelector(".qrscan-overlay:not(.cmdbar-overlay)")
    ),
});

// Across the desktop layout's edge, the screen is drawn again in the other one.
onDesktopShellChange(() => {
  if (!isCommandBarOpen()) render({ cached: true }).catch(() => {});
});

// --- Toast ---------------------------------------------------------------
// A line of text or a toast spec (see Toast.js). It stays at least a few
// seconds, longer with an action, and while the pointer or focus is on it.
function showToast(spec, ms) {
  toaster.show(spec, ms);
}

function activeSiteInfo(ov) {
  const origin = typeof ov?.activeOrigin === "string" ? ov.activeOrigin : "";
  if (!origin) return null;
  if (!origin.startsWith("https://") && !origin.startsWith("http://")) return null;
  // A site that never asked the wallet for anything gets no Connect of its own.
  const record = ov?.siteRecords?.[String(ov?.accounts?.[0] ?? "")]?.[origin];
  if (!ov?.activeConnected && !siteLastSeen(record)) return null;

  // As its approval named it: "http://127.0.0.1:5354", "app.dusk.network".
  return {
    origin,
    host: siteName(origin),
    connected: Boolean(ov?.activeConnected),
  };
}

// Screens that move money, or say what moved: no Connect over them, where a
// stray press on a phone connects whatever site is open.
const NO_SITE_BAR = new Set([...REVIEW_ROUTES, "send", "convert", "stake", "asset_token", "sent", "send_password"]);

function activeSiteBar(ov) {
  if (!ov?.isUnlocked || NO_SITE_BAR.has(state.route)) return null;
  const site = activeSiteInfo(ov);
  if (!site) return null;

  const btn = h("button", {
    class: site.connected ? "btn-outline site-bar-action" : "btn-primary site-bar-action",
    text: site.connected ? "Disconnect" : "Connect",
    onclick: async () => {
      try {
        // For the wallet the bar was drawn for, or for none. Connect asks in
        // the site's approval first, as the site's own request does.
        const answer = send({
          type: site.connected ? "DUSK_UI_DISCONNECT_ORIGIN" : "DUSK_UI_CONNECT_ORIGIN",
          origin: site.origin,
          walletId: String(ov.accounts?.[0] ?? ""),
        });
        // On a phone the approval opens in a tab this page covers: it goes.
        if (!site.connected && document.body?.dataset?.phone === "true") {
          window.close();
          return;
        }
        const res = await answer;
        // Rejected in the approval: nothing to say.
        if (res?.error?.code === ERROR_CODES.USER_REJECTED) return;
        if (res?.error) throw new Error(res.error.message ?? "Couldn't change the site's connection");
        showToast(site.connected ? "Site disconnected." : "Site connected.");
        state.needsRefresh = true;
        await render({ forceRefresh: true });
      } catch (e) {
        showToast(e?.message ?? String(e), 2500);
      }
    },
  });

  return h("div", { class: "site-bar", title: site.origin }, [
    h("div", { class: "site-bar-main" }, [
      h("div", {
        class: ["conn-dot", site.connected ? "conn-dot--on" : ""].filter(Boolean).join(" "),
      }),
      h("div", { class: "site-bar-copy" }, [
        h("div", { class: "site-bar-status", text: site.connected ? "Connected" : "Not connected" }),
        h("div", { class: "site-bar-origin" }, siteHostNodes(site.host)),
      ]),
    ]),
    btn,
  ]);
}

// --- Shielded sync UI polling ----------------------------------------------
// Shielded note scanning can take some time, and we don't have a push channel
// for progress yet. While the user is on the dashboard, we lightly
// poll overview so the Shielded row can show "Syncing 12%" style feedback.
let shieldedPollTimer = null;
function scheduleShieldedPoll(ov) {
  try {
    if (shieldedPollTimer) {
      clearTimeout(shieldedPollTimer);
      shieldedPollTimer = null;
    }

    if (!ov?.isUnlocked) return;
    if (state.route !== "home" && state.route !== "activity") return;

    const st = ov?.shieldedSync?.state;
    if (st !== "syncing") return;

    shieldedPollTimer = setTimeout(() => {
      try {
        if (state.route !== "home" && state.route !== "activity") return;
        // Force refresh so we see latest cursor/progress.
        render({ forceRefresh: true }).catch(() => {});
      } catch {
        // ignore
      }
    }, 1200);
  } catch {
    // ignore
  }
}

// --- Pending tx polling (local runtimes) -----------------------------------
// The extension receives push events from background/offscreen when txs execute.
// In local runtimes we don't have a background messaging channel, so we
// opportunistically poll overview while there are pending txs.
let pendingTxPollTimer = null;
function schedulePendingTxPoll(ov) {
  try {
    if (pendingTxPollTimer) {
      clearTimeout(pendingTxPollTimer);
      pendingTxPollTimer = null;
    }

    if (isExtensionRuntime()) return;
    if (!ov?.isUnlocked) return;
    if (!["home", "activity", "sent"].includes(state.route)) return;

    const txs = Array.isArray(ov?.txs) ? ov.txs : [];
    const hasPending = txs.some((tx) => {
      const s = String(tx?.status ?? "submitted").toLowerCase();
      return s === "submitted" || s === "mempool";
    });
    if (!hasPending) return;

    pendingTxPollTimer = setTimeout(() => {
      try {
        if (!["home", "activity", "sent"].includes(state.route)) return;
        render({ forceRefresh: true }).catch(() => {});
      } catch {
        // ignore
      }
    }, 2500);
  } catch {
    // ignore
  }
}

// --- Deposits to DuskEVM on their way ----------------------------------------
// While Home, Activity or a transaction shows a deposit to DuskEVM that hasn't
// arrived there, DuskEVM is asked for it, at once and then less often the
// longer nothing changes (arrivals.js). Nothing is asked otherwise: a lock, or
// a switch of network, profile or wallet (a reset included), ends the looks
// begun before it.
const ARRIVAL_ROUTES = new Set(["home", "activity", "tx"]);
let arrivalTimer = null;
let arrivalLooks = 0;
let arrivalContext = null;

function stopArrivalChecks() {
  clearTimeout(arrivalTimer);
  arrivalTimer = null;
  arrivalLooks = 0;
}

function scheduleArrivalCheck(ov) {
  if (arrivalTimer && arrivalContext !== state.context) stopArrivalChecks();
  if (arrivalTimer || !ARRIVAL_ROUTES.has(state.route) || !ov?.isUnlocked) return;
  if (!activityRows(ov, state).some((tx) => awaitingArrival(tx, ov?.nodeUrl))) {
    arrivalLooks = 0;
    return;
  }
  const context = (arrivalContext = state.context);
  // Still the wallet, network and profile the look was for, unlocked, on a page that shows Activity.
  const current = () => state.context === context && Boolean(state.overview?.isUnlocked) && ARRIVAL_ROUTES.has(state.route);
  const timer = setTimeout(async () => {
    const now = state.overview;
    const found = current()
      ? await checkArrivals(activityRows(now, state), { walletId: now?.accounts?.[0], account: selected(now).account, archiverUrl: now?.archiverUrl, nodeUrl: now?.nodeUrl }).catch(() => 0)
      : 0;
    if (arrivalTimer !== timer) return;
    arrivalTimer = null;
    if (!current()) return;
    arrivalLooks = found ? 0 : arrivalLooks + 1;
    if (found) render().catch(() => {});
    else scheduleArrivalCheck(state.overview);
  }, arrivalLooks ? arrivalCheckDelay(arrivalLooks) : 0);
  arrivalTimer = timer;
}

// --- Runtime pushes (from background) --------------------------------------
let txStatusListenerInstalled = false;
let lastShieldedStatusKey = "";
let shieldedStatusRefreshTimer = null;

function shieldedStatusKey(status) {
  if (!status || typeof status !== "object") return "";
  try {
    return JSON.stringify({
      state: status.state ?? "",
      progress: Math.round(Number(status.progress ?? 0) * 1000) / 1000,
      notes: Number(status.notes ?? 0) || 0,
      cursorBookmark: String(status.cursorBookmark ?? ""),
      cursorBlock: String(status.cursorBlock ?? ""),
      lastError: String(status.lastError ?? ""),
    });
  } catch {
    return String(status);
  }
}

// The toast for a status the watcher reports: what the transaction did, its
// amount hidden with Hide balances, and View to open it.
function txStatusToastFor(hash, status) {
  const ov = state.overview;
  const tx = hash && Array.isArray(ov?.txs) ? ov.txs.find((t) => String(t?.hash ?? "") === hash) : null;
  const contacts = state.addressBook?.loaded && Array.isArray(state.addressBook.items) ? state.addressBook.items : [];
  const contactName = (addr) => {
    const key = String(addr ?? "").toLowerCase();
    return contactNameText(contacts.find((c) => String(c?.address ?? "").toLowerCase() === key)?.name) || ownProfileName(ov, addr);
  };
  const onView = hash
    ? () => {
        state.txDetailHash = hash;
        state.txDetailFrom = state.route === "activity" ? "activity" : "home";
        state.route = "tx";
        render().catch(() => {});
      }
    : null;
  const row = hash ? activityRows(ov, state).find((r) => String(r?.hash ?? "") === hash) : null;
  const onItsWayTo = payoutOf(row) ? row.route.chain.name : "";
  return txStatusToast(tx, status, { hidden: balancesHidden(ov), contactName, onItsWayTo, onView });
}

// Sends this page heard came to their end, in their block or failed: a later
// word that one's still on its way, from a lookup that couldn't ask the node
// (the app back from away, its network not back yet), isn't news. Nor is the
// word it heard last of a send, said again by its next lookup: its toast
// shows once (`heardTxs`).
const endedTxs = new Set();
const heardTxs = new Map();
const endedStatus = (status) => status === "executed" || status === "failed";

// This page's tab, where it's in one: a request link handed to the wallet's
// tab is for its page alone (openPaymentLink).
let thisTab = null;
if (isExtensionRuntime()) {
  tabsGetCurrent()
    .then((tab) => (thisTab = tab?.id ?? null))
    .catch(() => {});
}

function installTxStatusListener() {
  if (txStatusListenerInstalled) return;
  txStatusListenerInstalled = true;

  try {
    const onWalletMessage = (msg, _sender, sendResponse) => {
      try {
        if (msg?.type === "DUSK_UI_OPEN_LINK") {
          const mine = thisTab !== null && msg.tabId === thisTab;
          if (mine && openPaymentLink(String(msg.link ?? ""), { handed: true })) sendResponse?.({ ok: true });
          return;
        }

        if (msg?.type === "DUSK_UI_LOCK_STATE") {
          if (msg.isUnlocked === false) {
            scheduleLockedRefresh({ reason: String(msg.reason ?? ""), fromOtherTab: Boolean(msg.fromOtherTab) });
            return;
          }

          state.needsRefresh = true;
          render({ forceRefresh: true }).catch(() => {});
          return;
        }

        // Another wallet unlocked, here or in another window: whatever began
        // on the one before is for nothing now.
        if (msg?.type === "DUSK_UI_WALLET_CHANGED") {
          switchContext(state);
          // A menu still open shows the wallet before: it goes.
          acctMenu.close();
          cancelSendPassword();
          state.needsRefresh = true;
          render({ forceRefresh: true }).catch(() => {});
          return;
        }

        // A wallet removed or renamed, here or in another window: the list
        // is read again, and a menu showing the old one goes.
        if (msg?.type === "DUSK_UI_WALLETS_CHANGED") {
          acctMenu.close();
          if (IS_WEB_BUILD && msg.fromOtherTab) {
            const incomingEpoch = Number.isInteger(msg.resetEpoch) ? msg.resetEpoch : null;
            const resetAdvanced = incomingEpoch !== null && lastKnownResetEpoch !== null && incomingEpoch > lastKnownResetEpoch;
            if (incomingEpoch !== null) lastKnownResetEpoch = incomingEpoch;
            if (msg.hasVault === false || resetAdvanced) {
              const hadVault = state.overview?.hasVault === true;
              state.draft = null;
              forgetRequestLink(page);
              forgetSendDraft();
              if (msg.hasVault === false) {
                state.lockNotice = "";
                if (hadVault) showToast(WEB_LOCK_NOTICES.reset);
              }
            }
            // Drop cached Restore form so it re-captures the latest vaultRevision.
            if (activeLockedScreen === "restore") {
              activeLockedView = null;
              activeLockedScreen = "";
            }
          }
          state.needsRefresh = true;
          render({ forceRefresh: true }).catch(() => {});
          return;
        }

        // The node's chain ID, read after the popup drew: its network's names,
        // explorer and bridge, from a fresh overview.
        if (msg?.type === "DUSK_UI_NETWORK_CHANGED") {
          if (IS_WEB_BUILD && msg.fromOtherTab) {
            state.hideBalances = null;
            switchContext(state);
          }
          state.needsRefresh = true;
          render({ forceRefresh: true }).catch(() => {});
          return;
        }

        // A payment from Send waits for the network, or is tried again as it
        // answers: its Sent screen says so, with Cancel while it waits, and
        // Home lists it.
        if (msg?.type === "DUSK_UI_SEND_WAITING") {
          const sent = state.sent;
          // Handed over, it may have gone out from then on, whatever comes after.
          const handedOver = Boolean(msg.handedOver) && !sent?.handedOver;
          // Held for Send it too, its account having sent something else meanwhile.
          const held = Boolean(msg.held);
          if (sent?.sendId && sent.sendId === msg.sendId && sent.phase === "sending" && (sent.waits !== Boolean(msg.waits) || handedOver || Boolean(sent.held) !== held)) {
            sent.waits = Boolean(msg.waits);
            // Held from now: what its account sent is read from now on (sent.js).
            if (held && !sent.held) sent.heldAt = Date.now();
            sent.held = held;
            if (handedOver) sent.handedOver = true;
            if (state.route === "sent") {
              toaster.announce(sentAnnouncement(sent, state.overview));
              render({ cached: true }).catch(() => {});
            }
          }
          state.needsRefresh = true;
          // Held, its account having sent something else meanwhile: the
          // history's read again, so Activity lists what it sent (Lena's: it
          // came 1 to 3 minutes after the hold), and the hold is drawn again
          // with what the node named of it.
          if (held) lookForPayments(state.overview, { state, render });
          if (state.route === "home" || (held && state.route === "sent" && sent?.sendId === msg.sendId)) render({ forceRefresh: true }).catch(() => {});
          return;
        }

        if (msg?.type === "DUSK_UI_SHIELDED_STATUS") {
          const nextKey = shieldedStatusKey(msg.status);
          if (nextKey && nextKey === lastShieldedStatusKey) return;
          lastShieldedStatusKey = nextKey;

          // Shielded sync finished (or status changed) in offscreen.
          // Trigger an overview refresh so the UI updates without requiring
          // manual reload.
          state.needsRefresh = true;

          // Best-effort local patch to avoid showing stale state.
          try {
            if (state.overview && msg.status) {
              state.overview.shieldedSync = msg.status;
            }
          } catch {
            // ignore
          }

          if (shieldedStatusRefreshTimer) clearTimeout(shieldedStatusRefreshTimer);
          shieldedStatusRefreshTimer = setTimeout(() => {
            shieldedStatusRefreshTimer = null;
            refreshOverview(send, { force: true })
              .then(() => render())
              .catch(() => {});
          }, 500);

          return;
        }

        if (msg?.type !== "DUSK_UI_TX_STATUS") return;

        const hash = String(msg.hash ?? "");
        const status = String(
          msg.status ?? (msg.ok === false ? "failed" : msg.ok === true ? "executed" : "unknown")
        ).toLowerCase();
        const record = hash && Array.isArray(state.overview?.txs) ? state.overview.txs.find((t) => String(t?.hash ?? "") === hash) : null;
        if (!endedStatus(status) && (endedTxs.has(hash) || endedStatus(String(record?.status ?? "")))) return;
        // A stake or an unstake with Sozu through: Rewards by year reads the history again, it with it.
        if (hash && endedStatus(status) && !endedTxs.has(hash) && (record?.asset?.kind === "sozu" || (state.sent?.hash === hash && state.sent?.sozu))) readStakingAgain(state);
        if (hash && endedStatus(status)) endedTxs.add(hash);
        const news = !hash || heardTxs.get(hash) !== status;
        if (hash) heardTxs.set(hash, status);

        // The Sent screen shows its own transaction's steps; a toast would
        // repeat them. It reads what the watcher reports from state.sent.
        const forSent = noteTxStatus(state.sent, { ...msg, hash, status });
        if (forSent && state.route === "sent") {
          toaster.announce(sentAnnouncement(state.sent, state.overview));
          // At once, from what's read: its news needs no read, which may wait on a network coming back.
          render({ cached: true }).catch(() => {});
        } else if (news && ["executed", "failed", "removed", "mempool", "unknown"].includes(status)) {
          showToast(txStatusToastFor(hash, status));
        }

        // Best-effort immediate UI update so the Activity row can transition
        // without waiting for the next overview refresh.
        try {
          const ov = state.overview;
          if (ov && Array.isArray(ov.txs)) {
            const item = ov.txs.find((t) => String(t?.hash ?? "") === hash);
            if (item) {
              item.status = status;
              if (status === "failed" && msg?.error) item.error = String(msg.error);
            }
          }
        } catch {
          // ignore
        }

        // Pulse the activity row for a short time.
        state.txPulse = {
          hash,
          kind: status === "failed" ? "bad" : status === "executed" ? "ok" : "pending",
          at: Date.now(),
        };
        setTimeout(() => {
          try {
            if (state.txPulse && state.txPulse.hash === hash) {
              state.txPulse = null;
              render().catch(() => {});
            }
          } catch {
            // ignore
          }
        }, 2200);

        // Trigger a refresh so balances/state update soon after execution.
        // Through render, which reads staking again along with the overview.
        state.needsRefresh = true;
        setTimeout(() => {
          render({ forceRefresh: true }).catch(() => {});
        }, 500);
        // The archive has it once its block is final: ask once, a little later.
        if (status === "executed" || status === "failed") refreshActivitySoon({ state, render });
      } catch {
        // ignore
      }
    };
    // The desktop app's wallet runs in this page and tells it with events.
    window.addEventListener(WALLET_MESSAGE_EVENT, (event) => onWalletMessage(event?.detail));
    ext?.runtime?.onMessage?.addListener(onWalletMessage);
  } catch {
    // ignore
  }
}

installTxStatusListener();

// --- The connection -------------------------------------------------------
// Offline, as the browser says at once: the header and Home say so, the
// balance read last staying. Back online: read again at once, not at the next
// turn, the history with it and the names it couldn't look up, and the node
// checked again, for the header not to go on with what a check said while
// offline. A balance the node couldn't give, online, is read
// again 30 seconds on.
const BALANCE_RETRY_MS = 30_000;
let balanceRetryTimer = null;
function scheduleBalanceRetry(ov) {
  clearTimeout(balanceRetryTimer);
  balanceRetryTimer = null;
  if (!ov?.isUnlocked || !ov?.balanceError || globalThis.navigator?.onLine === false) return;
  balanceRetryTimer = setTimeout(() => {
    balanceRetryTimer = null;
    render({ forceRefresh: true }).catch(() => {});
  }, BALANCE_RETRY_MS);
}
// A Review holds its Confirm while offline by itself (offline.js): drawn
// again, it would lose a fee being edited. The header says it all the same.
async function renderForConnection(opts) {
  if (!REVIEW_ROUTES.has(state.route)) return render(opts);
  await refreshOverview(send, { force: Boolean(opts?.forceRefresh) });
  renderHeader(headerOf(state.overview));
}
try {
  window.addEventListener("offline", () => renderForConnection().catch(() => {}));
  window.addEventListener("online", () => {
    renderForConnection({ forceRefresh: true })
      .then(() => lookForPayments(state.overview, { state, render }))
      .catch(() => {});
    send({ type: "DUSK_UI_CHECK_NETWORK" })
      .then(() => renderForConnection({ forceRefresh: true }))
      .catch(() => {});
    resumeWatching();
  });
} catch {
  // ignore
}

// A node can stop answering without an error, and between reads, minutes
// apart, nothing else would find it silent: while an unlocked wallet shows and
// the browser is online, the node is asked whether it answers, at once and
// every 4 seconds, each ask given 6 (networkStatus.js NODE_ANSWER_MS), as the
// web wallet asks: one that goes silent is said so within about 10 seconds
// (Lena's and Amélie's: 17 to 21 s here, 6 to 9 there). What came of it shows
// at once, without a read that may hang; once it answers again, the balance is
// read again.
const ASK_NODE_EVERY_MS = 4_000;
let askNodeTimer = null;
let askingNode = false;

async function askNode() {
  const ov = state.overview;
  if (askingNode || !ov?.isUnlocked || !ov?.nodeUrl || document.visibilityState === "hidden" || globalThis.navigator?.onLine === false) return;
  // One ask at a time, over once the node answers or the ask gives up: never held by a read.
  askingNode = true;
  let answer = null;
  try {
    answer = (await send({ type: "DUSK_UI_CHECK_NODE" }).catch(() => null))?.networkStatus;
  } finally {
    askingNode = false;
  }
  const now = state.overview;
  // About the node shown still, and saying otherwise than it shows.
  if (!answer?.nodeStatus || !now || answer.nodeUrl !== now.nodeUrl || answer.nodeStatus === now.networkStatus?.nodeStatus) return;
  const was = now.networkStatus?.nodeStatus;
  now.networkStatus = { ...now.networkStatus, ...answer };
  // The balance shown was read before the node stopped answering: maybe out
  // of date, also once it answers again, till a balance read since takes its
  // place (refreshOverview's overview has its own say).
  if ((was === "offline" || answer.nodeStatus === "offline") && now.balance?.value) now.balanceStale = true;
  // Drawn again from what's read already, as a read under way may never end (a Refresh pressed while the node holds it).
  if (answer.nodeStatus === "online") reconnectingUntil = 0;
  if (REVIEW_ROUTES.has(state.route)) renderHeader(headerOf(now));
  else await render({ cached: true });
  // Back: the balance read again, and the history, without waiting for it here.
  if (answer.nodeStatus === "online")
    renderForConnection({ forceRefresh: true })
      .then(() => lookForPayments(state.overview, { state, render }))
      .catch(() => {});
}

function scheduleNodeAsk(ov) {
  if (!ov?.isUnlocked) {
    clearInterval(askNodeTimer);
    askNodeTimer = null;
    return;
  }
  if (askNodeTimer) return;
  askNodeTimer = setInterval(() => askNode().catch(() => {}), ASK_NODE_EVERY_MS);
  setTimeout(() => askNode().catch(() => {}), 0);
}

// --- Coming back to the wallet ----------------------------------------------
// A phone stops the page, and with it what was following a send, once the
// wallet is left (Home, another app, no signal): the send may have gone into a
// block meanwhile, unheard. Back, each send still on its way is looked up by
// its ID at once, then every 10 seconds while one is, for 3 minutes.
const RESUME_EVERY_MS = 10_000;
const RESUME_FOR_MS = 180_000;
// Sends older than this aren't looked for: Activity has them.
const RESUME_SENT_WITHIN_MS = 60 * 60_000;
let resumeTimer = null;
let resumeUntil = 0;

function sendsOnTheirWay() {
  const ov = state.overview;
  if (!ov?.isUnlocked) return [];
  const hashes = new Set();
  // The Sent screen's, on its way or handed over without a clear answer; or
  // in its block without its fee read, as when the node didn't answer then.
  if (state.route === "sent" && state.sent?.hash && (!sentIsFinal(state.sent, ov) || state.sent.phase === "unconfirmed" || sentFeeUnread(state.sent, ov))) {
    hashes.add(String(state.sent.hash));
  }
  for (const tx of Array.isArray(ov.txs) ? ov.txs : []) {
    const status = String(tx?.status ?? "").toLowerCase();
    // In its block without its fee, as a notice's news has it (DUSK_UI_TX_NOTICED): its fee is looked up.
    const feeUnread = (status === "executed" || status === "failed") && tx?.feePaid == null;
    // Handed over without a clear answer and kept as it was signed, whatever
    // its age: whether the node ever had it, or another took its nonce
    // (Chen's: Not confirmed yet for good, 80 minutes on).
    const signed = Boolean(tx?.signedTx) && (status === "unknown" || status === "unsent");
    // Chosen not to be sent, its hand-over having had no clear answer: followed
    // till its nonce is used, whatever its age (txReconcile.js).
    const followed = Boolean(tx?.dontSendAt) && status !== "executed" && status !== "failed";
    if (signed || followed || ((["submitted", "mempool", "unknown"].includes(status) || feeUnread) && Date.now() - Number(tx?.submittedAt ?? 0) < RESUME_SENT_WITHIN_MS)) {
      hashes.add(String(tx?.hash ?? ""));
    }
  }
  return [...hashes].filter(Boolean).slice(0, 5);
}

async function lookUpSends() {
  clearTimeout(resumeTimer);
  resumeTimer = null;
  const hashes = sendsOnTheirWay();
  if (!hashes.length) return;
  const answers = await Promise.all(hashes.map((hash) => send({ type: "DUSK_UI_RECHECK_TX", hash }).catch(() => null)));
  // One chosen not to be sent arrived after all: Sent, and said so.
  if (answers.some((answer) => answer?.result?.wentAfterAll)) showToast(WENT_AFTER_ALL_TEXT);
  // Looked up: what the node said shows from here on. A node that couldn't
  // be asked yet, as just back from away, said nothing: the Sent screen goes
  // on saying it's being looked up, never that it's taking long.
  const at = state.sent?.hash ? hashes.indexOf(String(state.sent.hash)) : -1;
  const own = at >= 0 ? answers[at] : undefined;
  if (state.sent && (at < 0 || (own && !own.error && !own.result?.error))) state.sent.lookingUp = false;
  state.needsRefresh = true;
  // Drawn again; the next look-up never waits on that read, which a node that
  // went silent can hold for good (Lena's: Completed kept "Up to" its fee).
  renderForConnection({ forceRefresh: true }).catch(() => {});
  if (Date.now() < resumeUntil && document.visibilityState !== "hidden" && sendsOnTheirWay().length) {
    resumeTimer = setTimeout(lookUpSends, RESUME_EVERY_MS);
  }
}

function resumeWatching() {
  resumeUntil = Date.now() + RESUME_FOR_MS;
  lookUpSends().catch(() => {});
}

// A completed send on the Sent screen whose fee isn't read yet.
function sentFeeUnread(sent, ov) {
  const { phase, status, feePaid } = sentStatus(sent, ov);
  return phase === "sent" && (status === "executed" || status === "failed") && feePaid == null;
}

// The Sent screen's send is followed by the wallet's watcher, which can go
// quiet when the connection dropped and came back: from 20 seconds after it
// went, it's looked up by its ID too, every 10 seconds for 3 minutes, till
// it's in its block with its fee (lookUpSends).
const SENT_LOOKED_UP_AFTER_MS = 20_000;
let followedSend = "";
function followSent() {
  const sent = state.sent;
  if (state.route !== "sent" || sent?.phase !== "sent" || !sent.hash || followedSend === sent.hash) return;
  followedSend = sent.hash;
  const went = Number(sent.sentAt) || Date.now();
  resumeUntil = Math.max(resumeUntil, went + RESUME_FOR_MS);
  if (resumeTimer) return;
  resumeTimer = setTimeout(() => lookUpSends().catch(() => {}), Math.max(0, went + SENT_LOOKED_UP_AFTER_MS - Date.now()));
}

// Back in front, the balance, the shielded sync and the history are read
// again at once, as Refresh does: a send made meanwhile, money that came in,
// or a sync the phone stopped, shows as it is.
// A phone cut the page's network while it was away, or the app starts: it
// reconnects first. Said at once, from what's read: the network being
// checked, never what was said of it while away. Before a notice's tap draws
// anything (Chen's: a red "Can't reach the network" as a tap opened the payment).
function reconnecting() {
  reconnectingUntil = Date.now() + RECONNECT_MS;
  if (state.overview) renderHeader(headerOf(state.overview));
}

function comeBack() {
  state.needsRefresh = true;
  reconnecting();
  // A send on Sent being looked up.
  lookingUpOnLeave();
  setTimeout(() => askNode().catch(() => {}), 0);
  // Once the network's had its time, the header says what it knows: where the page is still there.
  setTimeout(() => {
    if (globalThis.document) renderHeader(headerOf(state.overview));
  }, RECONNECT_MS + 50);
  renderForConnection({ forceRefresh: true })
    .then(() => lookForPayments(state.overview, { state, render }))
    .catch(() => {});
  resumeWatching();
}

// --- Money coming in ----------------------------------------------------------
// While Home or Activity shows an unlocked wallet, its balance and its history
// are read again every 30 seconds, as Receive's requests look for a payment
// (requests.js): money that came in shows by itself, on Home and in Activity
// alike. Once the balance moved, however it was read, the history is read
// again at once, and both every 10 seconds for a minute: the history lists a
// payment once its block is final, a moment after the balance has it. Away
// from the wallet (another app, the phone's Home) nothing is read; back, at
// once (comeBack).
const FOLLOW_ROUTES = new Set(["home", "activity"]);
const CATCH_UP_EVERY_MS = 10_000;
const CATCH_UP_FOR_MS = 60_000;
let followTimer = null;
let following = false;
let catchUpUntil = 0;
// The balances last read, with the profile and node they're of.
let balancesSeen = "";

// What the balances are: one that moved changes it.
const balancesOf = (ov) => [ov?.balance?.value, ov?.shieldedBalance?.value, ov?.staked?.lux].map((value) => String(value ?? "")).join("|");

// A balance read that moved since the last one, for the same profile on the
// same node: the history is read for what moved it, and followed closely a minute.
function noteBalances(ov) {
  const key = ov?.isUnlocked ? activityKey(ov) : "";
  const seen = key ? `${key}\n${balancesOf(ov)}` : "";
  const moved = Boolean(key && balancesSeen.startsWith(`${key}\n`) && seen !== balancesSeen);
  balancesSeen = seen;
  if (!moved) return;
  catchUpUntil = Date.now() + CATCH_UP_FOR_MS;
  // The next read comes sooner: the one set for later goes.
  clearTimeout(followTimer);
  followTimer = null;
  lookForPayments(ov, { state, render });
}

const followable = () =>
  Boolean(state.overview?.isUnlocked) && FOLLOW_ROUTES.has(state.route) && document.visibilityState !== "hidden" && globalThis.navigator?.onLine !== false;

async function follow() {
  followTimer = null;
  if (following || !followable()) return;
  following = true;
  try {
    state.needsRefresh = true;
    await render({ forceRefresh: true });
    lookForPayments(state.overview, { state, render });
  } finally {
    following = false;
  }
  scheduleFollow(state.overview);
}

// One read at a time, the next once it's over: a node that holds a read
// never piles them up.
function scheduleFollow(ov) {
  if (followTimer || following || !ov?.isUnlocked || !FOLLOW_ROUTES.has(state.route)) return;
  followTimer = setTimeout(() => follow().catch(() => {}), Date.now() < catchUpUntil ? CATCH_UP_EVERY_MS : LOOK_MS);
}

// Back in front after a phone cut the page's network, the wallet reconnects:
// till the node answers, 10 seconds at most, the header says it's checking,
// never that the network can't be reached, from what was read while away.
const RECONNECT_MS = 10_000;
let reconnectingUntil = 0;
function headerOf(ov) {
  // Away from the screen, what's drawn is the first thing seen back, as the network reconnects: never offline then.
  const away = document.visibilityState === "hidden";
  if ((!away && Date.now() >= reconnectingUntil) || ov?.networkStatus?.nodeStatus !== "offline" || globalThis.navigator?.onLine === false) return ov;
  return { ...ov, networkStatus: { ...ov.networkStatus, nodeStatus: "checking" } };
}

// A send on its way when the wallet is left: the Sent screen says it's looked
// up again, drawn at once from what it has, so that coming back never first
// shows the wait for a block that may have come meanwhile. The lookup's answer
// takes its place (lookUpSends).
let drawn = null;
function lookingUpOnLeave() {
  const sent = state.sent;
  if (state.route !== "sent" || !sent?.hash || !drawn || sentIsFinal(sent, state.overview)) return;
  sent.lookingUp = true;
  try {
    setApp(sentView(state.overview, { state, actions: drawn }));
  } catch {
    // The next draw says it.
  }
}

// The app on a phone, with Lock when I leave the app on: locked as the person
// leaves it, unless the wallet itself sent them elsewhere for a moment. Back,
// they're asked the password, as after Lock wallet, and return to the screen
// they left, with what they typed on it.
function leave() {
  const ov = state.overview;
  if (!appBack || !ov?.isUnlocked || ov?.lockOnLeave !== true || steppedAway()) return;
  switchContext(state, "lock");
  // The unlock first, wherever they were: Settings would show locked.
  state.returnTo = { route: afterLock(state.route), context: state.context };
  state.route = "home";
  send({ type: "DUSK_UI_LOCK" }).catch(() => {});
}

// Unlocked again after leaving: back where they were, unless something
// switched since (another wallet, a restore). Sends left on their way are
// looked up again, as they couldn't be while it was locked.
let wasUnlocked = null;
// How long a payment link opened while the wallet's locked waits behind the
// lock (Sofía's: one opened long before, on a phone shared with another,
// filled Send in as she unlocked from the app's icon, saying nothing of it).
const LINK_WAITS_MS = 10 * 60_000;
function returnAfterUnlock(ov) {
  const unlocked = Boolean(ov?.isUnlocked);
  const unlockedNow = unlocked && wasUnlocked === false;
  wasUnlocked = unlocked;
  // A link that waited behind the lock, the wallet unlocked: past its time,
  // Home, as usual, and the link's form goes; in time, it's taken, and stays
  // the person's, whenever drawn again, with when it was opened for Send to
  // say (Astra's: unlocked at minute 8 and edited, a redraw at minute 10
  // threw it away).
  if (unlocked && Number(state.draft?.linkAt) > 0 && !state.draft.linkTaken) {
    if (Date.now() - Number(state.draft.linkAt) > LINK_WAITS_MS) {
      state.draft = null;
      if (state.route === "send" || state.route === "confirm") state.route = "home";
    } else state.draft.linkTaken = true;
  }
  const back = state.returnTo;
  if (back && unlocked) {
    state.returnTo = null;
    if (back.context === state.context && state.route === "home") state.route = back.route;
  }
  // A Send the lock came over, typed in or filled in: your unfinished payment.
  if (unlockedNow && (state.route === "send" || state.route === "confirm") && holdsPayment(state.draft)) state.draft = asKept(state.draft);
  if (unlockedNow) setTimeout(resumeWatching, 0);
  // A notice of money that came in, tapped while it was locked: its payment now.
  if (unlockedNow && incomingTap) setTimeout(() => openIncoming(incomingTap).catch(() => {}), 0);
}

// The app on the way to the background with Send, or its Review, open: what's
// typed is kept on the phone as Send left open, for Android may end the app
// meanwhile; the app opens on it again, once unlocked (reopenSend), saying
// it's your unfinished payment. Back in front, the app wasn't ended: it's
// kept no more. A wallet tab hidden or reloading keeps its Send the same way,
// a link's payment with its way back asking first, and the request form being
// filled in, in that tab alone (Marek's and Amélie's: Firefox for Android's
// pull down at the top of the page reloaded the tab, and the payment a link
// filled in went without a word, as did a half-filled request); the page
// going, a popup closed as a tab closed, keeps its Send for the next page
// too (sendDraft.js's pastPage). One the app can't open on at once, as a
// notice's payment opened first, waits for Home's Send, unless a link filled
// it in.
let openSendKept = false;
function keepSendOpen(event) {
  if (!state.overview?.isUnlocked) return;
  // The request form: kept while it's open with something typed in it, else nothing of it.
  if (!isTauriRuntime()) keepOpenRequest(state.route === "receive" ? state.receive : null, state.overview);
  if (!["send", "confirm"].includes(state.route)) return;
  // A payment Home said wasn't sent, opened again with Send it now or Send
  // it too, as it was: Home's own word for it stands, Send it now and all,
  // rather than a Send filled in as if typed (Amélie's: closed on its Review,
  // the popup opened again on a filled form, with no word of the payment that
  // never left). Changed since, back from its Review, it's a payment of its
  // own, kept as any Send is (round 40's review: the edits went).
  if (state.draft?.replaces && (state.route === "confirm" || retriedAsIs(state.draft, state.overview))) {
    forgetSendDraft();
    return;
  }
  keepOpenSend(state.draft, state.overview, { pastPage: event?.type === "pagehide" });
  openSendKept = true;
}
let sendReopened = false;
function reopenSend(ov) {
  if (!ov?.isUnlocked) return;
  if (!sendReopened) {
    sendReopened = true;
    const values = takeOpenSend(ov);
    const request = isTauriRuntime() ? null : takeOpenRequest(ov);
    const canRestoreSend =
      values &&
      (state.route === "home" ||
        (IS_WEB_BUILD &&
          state.route === "send" &&
          (!state.draft?.filledIn || !state.draft?.intentId || values.intentId === state.draft.intentId)));
    const canRestoreRequest = request && (state.route === "home" || (IS_WEB_BUILD && state.route === "receive"));
    if (canRestoreSend) Object.assign(state, { route: "send", draft: asKept(values) });
    else if (canRestoreRequest) Object.assign(state, { route: "receive", receive: { ...request, requestOpen: true, context: state.context } });
    else if (values && !values.filledIn) keepSendDraft(values, ov, { pastPage: true });
    return;
  }
  if (openSendKept && document.visibilityState !== "hidden") {
    openSendKept = false;
    takeOpenSend(ov);
  }
}

try {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      keepSendOpen();
      lookingUpOnLeave();
      leave();
      return;
    }
    stepBack();
    reconnecting();
    // In the app on a phone, a notice's tap first: what it opened is drawn
    // before the screen left is drawn again.
    if (isTauriRuntime() && isPhone()) openNoticed().catch(() => {}).finally(comeBack);
    else if (IS_WEB_BUILD) {
      // Reconcile cross-tab ownership and idle expiry BEFORE rendering or restarting watchers.
      send({ type: "DUSK_UI_WEB_RECONCILE" })
        .catch(() => null)
        .finally(comeBack);
    } else comeBack();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event?.persisted) return;
    if (IS_WEB_BUILD) {
      send({ type: "DUSK_UI_WEB_RECONCILE" })
        .then((res) => {
          if (res?.isUnlocked) resumeWatching();
          else render({ forceRefresh: true }).catch(() => {});
        })
        .catch(() => {});
      return;
    }
    resumeWatching();
  });
  // A tab reloading, seen or not, keeps its open Send and request form for after.
  // On standalone web, save the eligible draft FIRST (while overview is still unlocked),
  // trigger synchronous in-memory key clearing (zero localStorage lease writes), and
  // scrub private DOM/state before bfcache captures the page.
  window.addEventListener("pagehide", (event) => {
    keepSendOpen(event);
    if (IS_WEB_BUILD) {
      teardownWebPageSync();
      applyLockedOverviewPatch({ pageHide: true });
    }
  });
} catch {
  // ignore
}

// --- Auto-lock activity ------------------------------------------------------
// The wallet is in use while someone uses it: the popup opening, then a
// press or a key in it, at most one ping every 30 seconds. An open popup
// nobody touches locks after the timeout, as a closed one does.
const ACTIVITY_PING_MS = 30_000;
let lastActivityPing = 0;

function pingActivity() {
  const now = Date.now();
  if (now - lastActivityPing < ACTIVITY_PING_MS) return;
  lastActivityPing = now;
  send({ type: "DUSK_UI_ACTIVITY" }).catch(() => {});
}

pingActivity();
for (const type of ["pointerdown", "keydown"]) {
  document.addEventListener(type, pingActivity, { passive: true, capture: true });
}

// --- Network menu --------------------------------------------------------
const netMenu = createNetworkMenuController({
  onSelectPreset: async (preset) => {
    try {
      netMenu.close();

      if (preset.id === "custom") {
        // Keep navigation consistent: open the in-app Settings screen.
        openSettings();
        await render();
        return;
      }

      // From now on, before the wallet answers or the overview is read again.
      switchContext(state);
      const resp = await send({
        type: "DUSK_UI_SET_NODE_URL",
        nodeUrl: preset.nodeUrl,
        proverUrl: preset.proverUrl,
        archiverUrl: preset.archiverUrl,
      });

      if (resp?.error) throw new Error(resp.error.message ?? "Failed to switch network");
      // Picked on the setup screen, before there's a wallet: Import wallet has it picked.
      if (!state.overview?.hasVault) state.setupNetwork = preset.id;

      showToast(`Switched to ${preset.label}`);
      state.needsRefresh = true;
      await render({ forceRefresh: true });
    } catch (e) {
      showToast(e?.message ?? String(e));
      // Still on its network: the menu names it on the pill again.
      return false;
    }
  },
});

// --- Account menu --------------------------------------------------------
const acctMenu = createAccountMenuController({
  // Without the wallets (none listed), a profile of the wallet the menu showed.
  onSelectAccountIndex: async (index, { ov } = {}) => {
    try {
      acctMenu.close();
      switchContext(state);
      const walletId = ov?.isUnlocked ? String(ov.accounts?.[0] ?? "") : "";
      const resp = await send({ type: "DUSK_UI_SET_ACCOUNT_INDEX", index, ...(walletId ? { walletId } : {}) });
      if (isWalletLockedResponse(resp)) {
        applyLockedOverviewPatch();
        await render({ forceRefresh: true });
        return;
      }
      if (resp?.error) throw new Error(resp.error.message ?? "Failed to switch profile");
      if (!resp?.ok) throw new Error("Failed to switch profile");

      showToast("Profile selected.");
      state.needsRefresh = true;
      await render({ forceRefresh: true });
    } catch (e) {
      if (isWalletLockedResponse(e)) {
        applyLockedOverviewPatch();
        await render({ forceRefresh: true });
        return;
      }
      showToast(e?.message ?? String(e));
    }
  },
  // A profile by its wallet's key, as the menu showed it: another wallet's
  // opens that wallet, without the password; the open one's is selected in
  // it, whichever wallet another window opened meanwhile.
  onSelectWalletProfile: async (walletKey, index, { ov } = {}) => {
    try {
      acctMenu.close();
      switchContext(state);
      const resp = await send({ type: "DUSK_UI_SWITCH_WALLET", walletKey, index });
      if (isWalletLockedResponse(resp)) {
        applyLockedOverviewPatch();
        await render({ forceRefresh: true });
        return;
      }
      if (resp?.error) throw new Error(resp.error.message ?? "Couldn't switch wallet");
      showToast(walletKey === ov?.walletKey ? "Profile selected." : "Wallet switched.");
      state.needsRefresh = true;
      await render({ forceRefresh: true });
    } catch (e) {
      showToast(e?.message ?? String(e));
    }
  },
  onAddWallet: async () => {
    acctMenu.close();
    netMenu.close();
    state.onboard = { mode: null, mnemonic: null, password: "", reveal: false, adding: true, from: cameFrom() };
    state.route = "wallet_add";
    await render();
  },
  onOpenOptions: async () => {
    acctMenu.close();
    netMenu.close();
    openSettings();
    await render();
  },
  onCopy: showToast,
});

// --- The phone's Back button ---------------------------------------------------
// One step back inside the wallet: an open menu closes, then a dialog (its
// [data-back]: Cancel or Close), else the screen's own Back.
const overlays = () => Array.from(document.querySelectorAll(".qrscan-overlay"));
function backStep() {
  if (netMenu.isOpen) return () => netMenu.close();
  if (acctMenu.isOpen) return () => acctMenu.close();
  const overlay = overlays().at(-1);
  const control = overlay ? overlay.querySelector("[data-back]") : app?.querySelector(".subnav-back, [data-back]");
  return control && !control.disabled ? () => control.click() : null;
}
// The app on a phone: Android hands the wallet its Back (native.js), and a
// first screen goes to the background, as other apps do, rather than closing
// and asking for the password again. In a browser, through the page's
// history (systemBack.js).
const appBack = isTauriRuntime() && isPhone();
if (appBack) listenForBack(() => (backStep() ?? moveAppToBack)());
const screenKeyNow = () =>
  [
    state.route,
    state.route === "stake" ? state.staking?.screen ?? "" : state.route === "contacts" ? state.addressBook?.view ?? "" : "",
    app?.querySelector(".subnav-title")?.textContent ?? "",
    overlays().length,
    netMenu?.isOpen,
    acctMenu?.isOpen,
  ].join("|");
const screenAsksNow = () => !overlays().length && !netMenu.isOpen && !acctMenu.isOpen && Boolean(app?.querySelector(".subnav-back[data-back-asks]"));
const systemBack = appBack
  ? { sync() {}, stepIn() {} }
  : IS_WEB_BUILD
    ? installWebHistory({
        base: WEB_BASE,
        getScreen: () => ({
          route: String(state.route || "home"),
          hasVault: Boolean(state.overview?.hasVault),
          isUnlocked: Boolean(state.overview?.isUnlocked),
          context: state.context,
          waitingLink: Boolean(state.draft?.filledIn === "link"),
          txDetailFrom: state.txDetailFrom,
          sentDoneRoute: state.sent?.doneRoute ?? null,
          contactsMode: state.addressBook?.mode ?? null,
          subScreen: Boolean(
            (state.route === "stake" && state.staking?.screen && state.staking.screen !== "overview") ||
            (state.route === "contacts" && state.addressBook?.view && state.addressBook.view !== "list")
          ),
          overlayCount: overlays().length,
          menuOpen: Boolean(netMenu?.isOpen || acctMenu?.isOpen),
          screenKey: screenKeyNow(),
        }),
        backStep,
        asks: screenAsksNow,
        onNavigate: (route) => {
          netMenu.close();
          acctMenu.close();
          state.route = route;
          if (route === "stake" && state.staking) state.staking.screen = "overview";
          if (route === "contacts" && state.addressBook) {
            state.addressBook.mode = "manage";
            state.addressBook.view = "list";
          }
          if (route === "activity") state.activityFilter = "all";
          if (route !== "home") state.highlightTx = null;
          state.needsRefresh = true;
          render({ cached: true })
            .then(() => render({ forceRefresh: true }))
            .catch(() => {});
        },
        win: page,
      })
    : installSystemBack({
        // Which screen, by its route and its title, and how many dialogs and menus are open.
        screenKey: screenKeyNow,
        backStep,
        // Import with words typed: its Back asks first.
        asks: screenAsksNow,
      });

// --- Header actions -------------------------------------------------------
async function onRefresh() {
  netMenu.close();
  acctMenu.close();
  state.needsRefresh = true;
  await render({ forceRefresh: true });
  // The history too, for Activity to have what the balance has; and a send
  // on its way is looked up again.
  lookForPayments(state.overview, { state, render });
  resumeWatching();
}

async function onOpenOptions() {
  netMenu.close();
  acctMenu.close();
  openSettings();
  await render();
}

async function onExpand() {
  try {
    netMenu.close();
    acctMenu.close();
    const origin = await getActiveOrigin();
    const qs = new URLSearchParams();
    if (origin) qs.set("origin", origin);

    // Preserve the current in-app route when expanding popup -> full view.
    // This keeps Settings/etc. consistent and avoids surprising jumps.
    try {
      const r = String(state?.route ?? "");
      if (r) qs.set("route", r);

      // Preserve tx details if we're currently looking at a tx, with the
      // page it was opened from: the sidebar marks it, and Back goes there.
      if (r === "tx" && state?.txDetailHash) {
        qs.set("hash", String(state.txDetailHash));
        if (state?.txDetailFrom) qs.set("from", String(state.txDetailFrom));
      }

      // Preserve transaction highlight (used when opened from a notification).
      if ((r === "home" || r === "activity") && state?.highlightTx) {
        qs.set("tx", String(state.highlightTx));
      }
    } catch {
      // ignore
    }

    const suffix = qs.toString();
    const url = runtimeGetURL(`full.html${suffix ? `?${suffix}` : ""}`);
    await tabsCreate({ url });
    if (isPopupView) window.close();
  } catch (e) {
    showToast(e?.message ?? String(e));
  }
}

const renderHeader = createHeaderRenderer({
  headerActionsHost,
  netMenu,
  acctMenu,
  onOpenOptions,
  onExpand,
});

// Contacts belong to one wallet. A reset, or another wallet unlocked here,
// starts their state over, a form being filled in included. A lock drops
// what the page read with their key, which is read again once the same
// wallet is unlocked.
function keepContactsToTheirWallet(ov) {
  const wallet = ov?.isUnlocked ? String(ov?.accounts?.[0] ?? "").trim() : "";
  const otherWallet = Boolean(wallet && state.contactsWallet && wallet !== state.contactsWallet);
  if (ov?.hasVault === false || otherWallet) {
    state.addressBook = emptyAddressBook();
    state.contactsWallet = "";
  } else if (!ov?.isUnlocked && (state.addressBook?.items || state.addressBook?.error)) {
    state.addressBook = { ...state.addressBook, loaded: false, loading: false, error: null, items: null };
  }
  if (wallet) state.contactsWallet = wallet;
}

// --- Main render ----------------------------------------------------------
export async function render({ forceRefresh = false, cached = false } = {}) {
  const myGen = renderGeneration;
  // `cached`: drawn from the overview read already, asking for none.
  const overviewRefreshed = cached ? false : await refreshOverview(send, { force: forceRefresh });
  if (myGen !== renderGeneration) return;
  // Deposits to DuskEVM seen there before, for Activity's rows: the wallet's own.
  await loadArrivals(state.overview?.isUnlocked ? state.overview?.accounts?.[0] : "");
  if (myGen !== renderGeneration) return;
  if (overviewRefreshed && state.staking) {
    state.staking.loaded = false;
    state.staking.error = null;
  }
  if (overviewRefreshed && state.sozu) {
    state.sozu.loaded = false;
    state.sozu.error = null;
  }
  const ov = state.overview;
  if (IS_WEB_BUILD && Number.isInteger(ov?.resetEpoch)) {
    lastKnownResetEpoch = ov.resetEpoch;
  }
  if (overviewRefreshed) {
    await maybeAutoWatchDashboardStDusk(ov);
    if (myGen !== renderGeneration) return;
  }
  if (ov?.isUnlocked) state.lockNotice = "";
  keepContactsToTheirWallet(ov);
  returnAfterUnlock(ov);
  // What the page before this one kept as it went, read before Send can open on it.
  if (!sendReopened) await loadKeptSend();
  if (myGen !== renderGeneration) return;
  reopenSend(ov);
  try {
    document.body.dataset.walletReady = ov?.hasVault && ov?.isUnlocked ? "true" : "false";
  } catch {
    // ignore
  }

  // The look Settings has, as read with the overview.
  syncThemeSetting(ov?.theme);

  // Always render header actions based on latest overview
  renderHeader(headerOf(ov));
  updateFullNav();

  // Keep shielded sync progress visible while on the dashboard.
  scheduleShieldedPoll(ov);
  schedulePendingTxPoll(ov);
  scheduleBalanceRetry(ov);
  scheduleNodeAsk(ov);
  scheduleArrivalCheck(ov);
  // The account's history: kept rows now, one sync per popup and account.
  ensureActivity(ov, { state, render, send });
  // Money coming in, told by Android while the app is away: what to look at.
  if (isTauriRuntime() && isPhone()) keepIncomingWatched(ov, { names: state.activity?.names, send }).catch(() => {});
  // A balance that moved has the history read for it.
  if (overviewRefreshed) noteBalances(ov);
  scheduleFollow(ov);

  // What the screen drawn now is for (reviewOf): its wallet, profile and
  // network, and the context. Its handlers act for that wallet alone, however
  // late they run: every message they send names it (`walletId`), and the
  // wallet refuses a change to another wallet's data, or a send from it.
  const review = reviewOf(ov, state);
  const forScreen = (message) =>
    review.walletId && message && typeof message === "object" && !("walletId" in message) ? { ...message, walletId: review.walletId } : message;
  // `refresh` is the dashboard's Refresh, next to the balance.
  const actions = {
    send: (message) => send(forScreen(message)),
    review,
    render,
    showToast,
    refresh: onRefresh,
    announce: (text) => toaster.announce(text),
    // The header alone, for a change only it shows, such as a profile's label.
    renderHeader: () => renderHeader(headerOf(state.overview)),
  };
  drawn = actions;

  // Settings should be accessible even when the wallet is locked or not yet imported.
  // TODO: Reconsider?
  if (state.route === "options") {
    setApp(optionsView(ov, { state, actions }));
    return;
  }
  // Reset, from Settings, locked or not: with no wallet here, Settings.
  if (state.route === "wallet_reset") {
    if (!ov?.hasVault) state.route = "options";
    setApp(ov?.hasVault ? keepForm(() => resetWalletView(ov, { state, actions })) : optionsView(ov, { state, actions }));
    return;
  }

  if (!ov?.hasVault) {
    // A payment link that opened the app before there's a wallet: it waits
    // through the setup, and the setup screen says so, with when it was
    // opened, as one behind the lock does: past LINK_WAITS_MS it goes, here
    // or as the wallet's made (Sofía's: another's link, opened on the shared
    // phone eleven minutes before, filled Send in right after her Import).
    if (state.draft?.filledIn === "link" && state.draft.linkUrl && !state.draft.linkSetup) {
      state.draft = { ...state.draft, linkAt: Number(state.draft.linkAt) || Date.now(), linkSetup: true };
    }
    if (state.draft?.linkSetup && Date.now() - Number(state.draft.linkAt) > LINK_WAITS_MS) state.draft = null;
    if (!ONBOARD_ROUTES.has(state.route)) {
      state.route = "onboard_welcome";
    }

    if (state.route === "onboard_welcome") {
      setApp(onboardingWelcomeView({ state, actions }));
      return;
    }
    // What's typed in stays through redraws that aren't about it (a network
    // check, the phone coming back to the wallet), as an unlocked wallet's forms do.
    if (state.route === "onboard_create_password") {
      setApp(keepForm(() => onboardingCreatePasswordView({ state, actions })));
      return;
    }
    if (state.route === "onboard_create_phrase") {
      setApp(onboardingCreatePhraseView({ state, actions }));
      return;
    }
    if (state.route === "onboard_create_confirm") {
      setApp(keepForm(() => onboardingCreateConfirmView({ state, actions })));
      return;
    }
    if (state.route === "onboard_import") {
      setApp(keepForm(() => onboardingImportView({ state, actions, ov })));
      return;
    }

    // Fallback
    state.route = "onboard_welcome";
    setApp(onboardingWelcomeView({ state, actions }));
    return;
  }

  if (!ov.isUnlocked) {
    const screen = state.route === "restore" ? "restore" : "unlock";
    const children =
      activeLockedView && activeLockedScreen === screen
        ? activeLockedView
        : screen === "restore"
        ? restoreWalletView({ state, actions })
        : lockedView({ state, actions });
    if (screen === "unlock") children?.updateNotice?.(state.lockNotice || "");
    setApp(children);
    activeLockedView = children;
    activeLockedScreen = screen;
    return;
  }

  // Unlocked routes. A restore that another window's unlock overtook goes home.
  if (state.route === "restore") state.route = "home";
  // Another wallet: added with the same screens as the first, and the password.
  if (state.route === "wallet_add") {
    setApp(onboardingWelcomeView({ state, actions, adding: true }));
    return;
  }
  if (state.route === "wallet_add_phrase") {
    setApp(onboardingCreatePhraseView({ state, actions, adding: true, ov }));
    return;
  }
  if (state.route === "wallet_add_confirm") {
    setApp(keepForm(() => onboardingCreateConfirmView({ state, actions, adding: true })));
    return;
  }
  if (state.route === "wallet_add_import") {
    const view = keepForm(() => onboardingImportView({ state, actions, adding: true, ov }));
    // Kept, it says which wallet the phrase becomes by the wallets here now.
    view.landing?.(ov);
    setApp(view);
    return;
  }
  if (state.route === "wallet_remove") {
    // A wallet that went meanwhile, here or in another window, or the only one: Settings.
    const wallets = Array.isArray(ov.wallets) ? ov.wallets : [];
    const there = wallets.length > 1 && wallets.some((w) => w.key === state.walletRemove);
    const view = there ? keepForm(() => removeWalletView(ov, { state, actions })) : [];
    if (!view.length) Object.assign(state, { route: "options", walletRemove: null });
    setApp(view.length ? view : optionsView(ov, { state, actions }));
    return;
  }
  if (state.route === "change_password") {
    setApp(keepForm(() => changePasswordView(ov, { state, actions })));
    return;
  }
  if (state.route === "send_password") {
    setApp(keepForm(() => sendPasswordView(ov, { state, actions })));
    return;
  }
  if (state.route === "recovery_phrase") {
    setApp(keepForm(() => recoveryPhraseView(ov, { state, actions })));
    return;
  }
  if (state.route === "check_words") {
    setApp(keepForm(() => checkWordsView(ov, { state, actions })));
    return;
  }
  // After Confirm: the transaction's steps. Without one (a new popup), home.
  if (state.route === "sent") {
    if (state.sent) {
      // Payment is submitted: consume any web payment-link intent immediately so a reload on Sent cannot resurrect it.
      if (IS_WEB_BUILD) forgetRequestLink(page);
      followSent();
      // A stake or an unstake with Sozu, completed: what it got or gave back, once its pool's event is read.
      const sozu = state.sent.sozu && state.sent.hash ? sozuFactOfSent(ov, state, state.sent, { render, refresh: () => refreshActivitySoon({ state, render }, 0) }) : undefined;
      setApp(sentView(ov, { state, actions, sozu }));
      return;
    }
    state.route = "home";
  }
  if (state.route === "send") {
    setApp(sendFormView(ov, { state, actions }));
    return;
  }
  if (state.route === "confirm") {
    setApp(sendConfirmView(ov, { state, actions }));
    return;
  }
  if (state.route === "convert") {
    setApp(convertFormView(ov, { state, actions }));
    return;
  }
  if (state.route === "convert_confirm") {
    setApp(convertConfirmView(ov, { state, actions }));
    return;
  }
  if (state.route === "stake") {
    setApp(stakeFormView(ov, { state, actions }));
    return;
  }
  if (state.route === "stake_confirm") {
    setApp(stakeConfirmView(ov, { state, actions }));
    return;
  }
  if (state.route === "sozu_confirm") {
    setApp(sozuConfirmView(ov, { state, actions }));
    return;
  }
  if (state.route === "asset_add_token") {
    setApp(assetAddTokenView(ov, { state, actions }));
    return;
  }
  if (state.route === "asset_add_nft") {
    setApp(assetAddNftView(ov, { state, actions }));
    return;
  }
  if (state.route === "asset_token") {
    setApp(assetTokenView(ov, { state, actions }));
    return;
  }
  if (state.route === "asset_token_confirm") {
    setApp(assetTokenConfirmView(ov, { state, actions }));
    return;
  }
  if (state.route === "asset_nft") {
    setApp(assetNftView(ov, { state, actions }));
    return;
  }
  if (state.route === "receive") {
    setApp(receiveView(ov, { state, actions }));
    return;
  }
  if (state.route === "tx") {
    setApp(txDetailsView(ov, { state, actions }));
    return;
  }
  // Contacts open only unlocked: the wallet's key opens them.
  if (state.route === "contacts") {
    setApp(addressBookView(ov, { state, actions }));
    return;
  }

  // default: home
  setApp(homeView(ov, { state, actions }));
}

// --- Payment links opened in the app ---------------------------------------------
// A dusk: link from another app, a chat or a QR reader: Send, filled in from it
// as a link pasted into Send fills it, and refused there for another network;
// after the unlock, when the wallet is locked. Send shows at once, from what
// the wallet last read: a phone just woken can take a minute to answer, and
// the balance follows when it does.
//
// In the extension, a request link the background hands the wallet's tab
// open already (`handed`, background/requestLinks.js), rather than sending
// it to Send's address: Send, filled in from it here as one opened with the
// page is, with the way back its steps have, so the phone's Back asks before
// it drops the payment (Amélie's, Chen's and Marek's, in Firefox for
// Android: the tab sent to Send's address went back to Home with the
// phone's Back, without a word).
function openPaymentLink(url, { handed = false } = {}) {
  const draft = requestDraftOf(`?link=${encodeURIComponent(url)}`);
  if (!draft) return false;
  netMenu.close();
  acctMenu.close();
  // Opened in the app while the wallet's locked, it waits behind the lock:
  // when, for Send to say, and to be dropped after LINK_WAITS_MS. With no
  // wallet here, it waits through the setup instead (`linkSetup`, as it's
  // drawn), and the link as it came goes to the phone's browser if asked.
  if (!handed) {
    if (!state.overview?.isUnlocked) Object.assign(draft, { linkAt: Date.now() });
    Object.assign(draft, { linkUrl: url });
  }
  // Handed to the tab: the request it was opened with goes from its address,
  // or a reload, or Firefox bringing the tab back, would fill Send with that
  // one (Astra's).
  if (handed) forgetRequestLink(page);
  Object.assign(state, { draft, route: "send" });
  render()
    .then(() => {
      // No press brought it: its steps back go up all the same.
      if (handed) systemBack.stepIn();
      state.needsRefresh = true;
      return render({ forceRefresh: true });
    })
    .catch(() => {});
  return true;
}
listenForLinks((url) => {
  openPaymentLink(url);
});

// --- A notice tapped in the app ----------------------------------------------
// Its send's details, as Activity opens them: after the unlock, when the
// wallet is locked. Asked as the app starts, and each time it's back in front,
// before anything else is drawn. Any app can open the wallet as a notice's tap
// would: only a tap with the token the wallet gave its send's notice opens
// anything (DUSK_UI_TX_NOTICED), or for money that came in, the wallet's.
async function openNoticed() {
  const noticed = isTauriRuntime() && isPhone() ? await openedFromNotice().catch(() => null) : null;
  if (noticed?.waiting) return openWaiting();
  const hash = noticed?.hash ?? "";
  if (!hash || !noticed.token) return;
  if (noticed.account) return openIncoming(noticed);
  const open = () => {
    netMenu.close();
    acctMenu.close();
    Object.assign(state, { txDetailHash: hash, txDetailFrom: "home", route: "tx" });
  };
  // Drawn at once from what's read; as the app starts, nothing's read yet:
  // the start's own draw reads it, the unlock first where it's locked, which
  // leaves the payment the screen after it (Sofía's: tapped after Android had
  // ended the app, the unlock went to Home, the payment a passing toast).
  const drawOpened = () => (state.overview ? render({ cached: true }) : Promise.resolve());
  // What the notice knew of it, in its block, on its record before it shows:
  // never "Not confirmed" while the app reconnects. Its fee comes with the lookup.
  const recorded = send({ type: "DUSK_UI_TX_NOTICED", hash, token: noticed.token, ...(noticed.status ? { status: noticed.status, blockHeight: noticed.blockHeight } : {}) }).catch(() => null);
  // The app's own notice, as Android knows its token: opened at once, as the
  // notice knew it, while its record is written, which takes seconds on a
  // phone just back (Chen's: the Sent screen left showed meanwhile).
  if (noticed.ours) {
    const record = Array.isArray(state.overview?.txs) ? state.overview.txs.find((t) => String(t?.hash ?? "") === hash) : null;
    if (record && noticed.status && !endedStatus(String(record.status ?? ""))) {
      record.status = noticed.status;
      if (noticed.blockHeight) record.blockHeight = noticed.blockHeight;
    }
    open();
    await drawOpened();
  }
  const known = await recorded;
  if (!known?.result && !noticed.ours) return;
  if (!noticed.ours) {
    open();
    // At once, from what's read, with the notice's news on it (DUSK_UI_TX_STATUS):
    // a read now could wait seconds on a network still coming back.
    await drawOpened();
  }
  state.needsRefresh = true;
  render({ forceRefresh: true }).catch(() => {});
}

// A notice of a payment waiting for the network (android/ArrivalJob.kt's
// Waiting), tapped: the payment, on its Sent where that's the screen left
// (or the one an unlock goes back to) and it's still on its way, else on
// Home, which lists it, as waiting or not sent. After the unlock, where the
// wallet's locked.
function openWaiting() {
  netMenu.close();
  acctMenu.close();
  const sentLeft = state.sent && !sentIsFinal(state.sent, state.overview) && (state.route === "sent" || state.returnTo?.route === "sent");
  if (!sentLeft) {
    state.returnTo = null;
    state.route = "home";
  }
  state.needsRefresh = true;
  return render({ forceRefresh: true });
}

// A notice of money that came in (android/ArrivalJob.kt's Incoming), tapped
// while the wallet was locked: opened once it's unlocked.
let incomingTap = null;
// How long a payment told is looked for in the history before its details say it isn't there.
const INCOMING_LOOKED_FOR_MS = 60_000;

// Money that came in, as Android told it: the payment, in the profile it came
// to, once the wallet's open; looked for in the history while it isn't read yet.
async function openIncoming(noticed) {
  if (!state.overview?.isUnlocked) {
    incomingTap = noticed;
    return;
  }
  incomingTap = null;
  const known = await send({ type: "DUSK_UI_TX_NOTICED", hash: noticed.hash, token: noticed.token, account: noticed.account }).catch(() => null);
  // Locked meanwhile, as by its auto-lock, though what was read says open: the payment once it's unlocked.
  if (isWalletLockedResponse(known)) {
    incomingTap = noticed;
    return;
  }
  const profileIndex = known?.result?.incoming ? Number(known.result.profileIndex) : -1;
  if (!(profileIndex >= 0)) return;
  netMenu.close();
  acctMenu.close();
  const ov = state.overview;
  if (profileIndex !== (Number(ov?.selectedAccountIndex) || 0)) {
    switchContext(state);
    const switched = await send({ type: "DUSK_UI_SET_ACCOUNT_INDEX", index: profileIndex, walletId: String(ov?.accounts?.[0] ?? "") }).catch(() => null);
    if (!switched?.ok) return;
    state.needsRefresh = true;
    await render({ forceRefresh: true });
  }
  const tap = { context: activityKey(state.overview), hash: noticed.hash, reading: true, row: null };
  Object.assign(state, { txDetailHash: noticed.hash, txDetailFrom: "home", route: "tx", txDetailRow: tap });
  await render({ cached: true });
  lookForPayments(state.overview, { state, render });
  setTimeout(() => {
    if (state.txDetailRow !== tap) return;
    tap.reading = false;
    if (state.route === "tx") render({ cached: true }).catch(() => {});
  }, INCOMING_LOOKED_FOR_MS);
}

export function mountPopup() {
  // The app starts: what was said of the network was said before, maybe while it was away.
  if (isTauriRuntime() && isPhone()) reconnecting();
  openNoticed().catch(() => {});
  render()
    // Sends left on their way while the wallet was closed are looked up now.
    .then(() => resumeWatching())
    // A tab the popup opened to make its Activity export makes it now.
    .then(() => (isPopupView || IS_WEB_BUILD ? null : saveHandedExport({ state, render, showToast }).catch((e) => showToast(e?.message ?? String(e), 3000))))
    .catch((e) => {
      setApp([showError(e)]);
    });
}

(function setupViewportInsets() {
  try {
    if (document.body?.dataset?.runtime !== "tauri") return;
    if (!window.visualViewport) return;

    const root = document.documentElement;
    const vv = window.visualViewport;

    const update = () => {
      const top = Math.max(0, vv.offsetTop || 0);
      const layoutH = document.documentElement?.clientHeight || window.innerHeight;
      const bottom = Math.max(0, layoutH - vv.height - top);

      root.style.setProperty("--dusk-vv-top", `${top}px`);
      root.style.setProperty("--dusk-vv-bottom", `${bottom}px`);
    };

    let raf = 0;
    const schedule = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        update();
      });
    };

    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", () => setTimeout(schedule, 50));

    schedule();
  } catch {}
})();
