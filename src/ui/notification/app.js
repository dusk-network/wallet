// The window a site's request opens: the site that asks and what it asks for
// first, then the facts that matter, with Reject and the approve button fixed
// at the bottom where they always show. Chain, node and raw bytes sit under
// Details. A locked wallet shows what is asked, with Unlock and Reject.

import { UI_DISPLAY_DECIMALS, amountLocale, formatDuskExact, formatFee, groupThousands, safeBigInt } from "../../shared/amount.js";
import { bridgeServiceLine, bridgeServiceTransfer, bridgeServiceWarnings, callsBridge } from "../../shared/bridgeCalls.js";
import { bytesToHex, sha256Hex, toBytes } from "../../shared/bytes.js";
import { TX_KIND } from "../../shared/constants.js";
import { defaultGasPriceOf, gasStatsRead, getMinimumGas } from "../../shared/txDefaults.js";
import { classifyDuskIdentifier } from "../../shared/duskIdentifiers.js";
import { networkNameFromNodeUrl } from "../../shared/network.js";
import { networkFor } from "@dusk-network/networks";
import { chainIdForNode, chainWords, networkTextOf, noteChainId } from "../../shared/nodeNetwork.js";
import { BLOCKED_TITLE, blockedRecipient } from "../../shared/recipientBlocklist.js";
import { makeSozuStDuskToken } from "../../shared/sozuAdapter.js";
import { sozuConfigOf } from "../../shared/sozuConfig.js";
import { safeText, textChecks, textNeedsReview } from "../../shared/safeText.js";
import { flattenTypedMessage, prepareTypedDataDisclosure, sanitizeStringForDisplay } from "../../shared/typedDataDisplay.js";
import { duskNamesNetwork } from "../../shared/verifiedNames.js";
import { nameCheckNoteEl } from "../components/NameCheckNote.js";
import { contractLabel } from "../../shared/knownCalls.js";
import { DRC20_CALL_NAMES } from "../../shared/drc20Calls.js";
import { syncTestnetStrip } from "../components/TestnetStrip.js";
import { installTheme } from "../lib/theme.js";
import { dateText as fullDateText } from "../lib/time.js";
import { h, setChildren } from "../lib/dom.js";
import { guarded, screenShown } from "../lib/clickGuard.js";
import { isPhone } from "../lib/device.js";
import { holdWhileOffline } from "../lib/offline.js";
import { contractIdText, shortAddress, shortEvmAddress } from "../lib/strings.js";
import { fieldError, fieldLabel, passwordInput, submitOnGasEnter, textInput } from "../components/FormControls.js";
import { fullAddressEl, shortAddressEl } from "../components/ShortAddress.js";
import { contractValueEl } from "../components/ContractValue.js";
import { payGuard } from "../components/NetworkGas.js";
import { numbersText, safeTextEl } from "../components/SafeText.js";
import { sendPasswordRefusal, sendPasswordWhy } from "../components/SendPasswordDialog.js";
import "../components/GasEditor.js";
import {
  amountParts,
  details,
  facts,
  group,
  headTag,
  kv,
  mono,
  note,
  requestHead,
  sectionTitle,
  shortMono,
  siteChip,
  sitePunycodeWarning,
  siteDetails,
  warning,
} from "./parts.js";
import { bridgeCallOf, callArgs, requestSummary, withdrawalAmount, withdrawalCost } from "./summary.js";
import { sentOf } from "../../shared/sendOutcome.js";
import { reasonText } from "../popup/views/sent.js";
import { getExtensionApi, runtimeGetURL, runtimeSendMessage, tabsCreate } from "../../platform/extensionApi.js";

const app = document.getElementById("app");
const MAX_U64 = 18446744073709551615n;
const TEXT_REVIEW_TITLE = "Text needs review";

/**
 * What a site's text asks a person to check before they act, in words: its
 * hidden characters, and numbers that may not read as their digits say.
 * @param {{ hidden?: boolean, mixedDigits?: boolean, rtlDigits?: boolean, lookalikeDigits?: boolean }} checks - safeText's
 * @param {string} what - "message", "statement"
 * @param {string} act - "sign it", "sign in"
 */
const reviewWords = (checks, what, act) =>
  [
    checks?.hidden ? `This ${what} has hidden characters that can change how it reads. They show here as � or \\u codes.` : "",
    numbersText(checks),
    `Only ${act} if you trust this site.`,
  ].filter(Boolean).join(" ");

// How this window reaches the wallet, and goes once answered: the extension's
// runtime and window.close() by default; the standalone web wallet's isolated
// connect window supplies its own (mountNotificationApp, web/connect.js).
let sendImpl = (msg) => runtimeSendMessage(msg, { allowLastError: true });
let closeImpl = () => window.close();
// In the web wallet's connect window: Approve also waits for a window big enough to review in.
let popupConnect = false;

async function send(msg) {
  return sendImpl(msg);
}

function closeWindow() {
  closeImpl();
}

function getRid() {
  const url = new URL(window.location.href);
  return url.searchParams.get("rid") || "";
}

let rid = getRid();

// Reject and the approve button live in a bar under the page that scrolls,
// so they show whatever the request's length. A page without the bar (a test
// harness) gets one after its #app.
function actionsHost() {
  let bar = document.getElementById("approval-actions");
  if (!bar) {
    bar = h("div", { id: "approval-actions", class: "ap-actions" });
    (app?.closest?.(".panel") ?? document.body).appendChild(bar);
  }
  return bar;
}

// Each screen the window shows starts its approve button's click guard: a
// click that opened the window, or unlocked it, can't land on Approve.
function show(body, actions = []) {
  screenShown();
  setChildren(app, body.flat().filter(Boolean));
  const bar = actionsHost();
  const kept = actions.filter(Boolean);
  setChildren(bar, kept);
  bar.hidden = kept.length === 0;
  tellShown();
  const active = document.activeElement;
  if (!active || active === document.body || !app.contains(active)) {
    const heading = app.querySelector("h1, h2, .ap-title");
    if (heading) {
      if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
      heading.focus?.({ preventScroll: true });
    }
  }
}

// The wallet hears what a request waiting here leads with, for its site's
// record, and in a tab puts up the entry the phone's first Back takes away.
function tellShown() {
  if (!approvalLive || !rid) return;
  const asked = app.querySelector(".ap-title")?.textContent ?? "";
  send({ type: "DUSK_APPROVAL_SHOWN", rid, asked }).catch(() => {});
}

function renderError(text) {
  show([h("div", { class: "err", role: "alert", text })]);
}

/**
 * Under a box of a site's text that scrolls, a line that says it goes on, for
 * as long as there's more of it below the box's edge: blank lines can push
 * the rest of a message out of sight.
 * @param {HTMLElement} box - the box, once it's on the page
 * @param {string} what - "message", "statement"
 */
function goesOnNote(box, what) {
  const line = h("p", { class: "ap-sub ap-goes-on", role: "note", hidden: true, text: `The ${what} goes on below. Scroll it to read all of it.` });
  const check = () => {
    if (!box.isConnected) {
      window.removeEventListener?.("resize", check);
      return;
    }
    line.hidden = !(box.scrollHeight - box.scrollTop - box.clientHeight > 1);
  };
  box.addEventListener("scroll", check);
  window.addEventListener?.("resize", check);
  requestAnimationFrame(check);
  return line;
}

// The network the request is on, in the header beside the wallet's name, and
// at the top the strip that says a test network's DUSK has no value, or which
// node a custom one is.
function showNetwork(name, node) {
  syncTestnetStrip(app?.closest?.(".panel") ?? document.body, name, node);
  const chip = document.getElementById("approval-network");
  if (!chip) return;
  chip.textContent = name || "";
  chip.hidden = !name;
}

async function sendResult(message) {
  const res = await send(message);
  if (!res) throw new Error("No response");
  const err = res?.error;
  if (err) {
    if (typeof err === "string") throw new Error(err);
    throw new Error(err?.message ?? "Request failed");
  }
  if (res?.ok === false) {
    if (typeof res?.error === "string") throw new Error(res.error);
    throw new Error(res?.error?.message ?? "Request failed");
  }
  return Object.prototype.hasOwnProperty.call(res, "result") ? res.result : res;
}

function accountEnumToString(a) {
  if (!a) return "";
  if (typeof a === "string") return a;
  if (typeof a === "object") {
    if (typeof a.External === "string") return a.External;
    if (typeof a.Contract === "string") return a.Contract;
  }
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

function formatTokenUnits(units, decimals, { maxFrac = 6 } = {}) {
  const u = safeBigInt(units, 0n);
  let d = Number(decimals ?? 0);
  if (!Number.isFinite(d) || d < 0) d = 0;
  d = Math.min(64, Math.floor(d));

  const s = u.toString();
  if (d === 0) return s;

  const pad = s.length <= d ? "0".repeat(d - s.length + 1) + s : s;
  const intPart = pad.slice(0, -d) || "0";
  let frac = pad.slice(-d);

  frac = frac.replace(/0+$/, "");
  if (typeof maxFrac === "number" && maxFrac >= 0 && frac.length > maxFrac) {
    frac = frac.slice(0, maxFrac).replace(/0+$/, "");
  }

  return frac ? `${intPart}.${frac}` : intPart;
}

/**
 * A DRC20 token's details as its approval shows an amount with them: null
 * where the token didn't say what that takes, a symbol and whole decimals the
 * window can write out (up to 64), so the call's units are never scaled by a
 * guess.
 * @param {unknown} meta - the engine's answer to DUSK_UI_DRC20_GET_METADATA, or null
 * @returns {{ name: string, symbol: string, decimals: number } | null}
 */
function tokenDetails(meta) {
  const symbol = String(meta?.symbol ?? "").trim();
  const decimals = Number(meta?.decimals);
  if (!symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 64) return null;
  return { name: String(meta?.name ?? "").trim(), symbol, decimals };
}

// A time as the popup writes it: "26 Oct 2026, 14:10 CET". One that isn't a
// time shows as it came.
function dateText(value) {
  const d = new Date(String(value ?? ""));
  if (!Number.isFinite(d.getTime())) return String(value ?? "");
  return fullDateText(d.getTime());
}

// The network of a known chain ID, by its file's label: "dusk:2" is Testnet.
function chainName(chainId) {
  const id = String(chainId ?? "").trim();
  return id === "dusk:0" ? "Local" : /^dusk:\d+$/.test(id) ? networkFor(id)?.label ?? "" : "";
}

// "40 bytes · sha256=2f64b19f5ac0…731c7c2a": a call's arguments as the
// bridge's review page prints them, so the two can be matched.
function argsLine(bytes, hash) {
  return hash ? `${bytes.length} bytes · sha256=${hash.slice(0, 12)}…${hash.slice(-8)}` : `${bytes.length} bytes`;
}

// Keep a live approval window active while the user is reviewing it.
let activityHeartbeatTimer = null;
let approvalLive = false;

async function sendActivity() {
  const response = await send({ type: "DUSK_UI_ACTIVITY", rid }).catch(() => null);
  if (response?.ok === false) stopActivityHeartbeat();
}

function startActivityHeartbeat() {
  if (activityHeartbeatTimer || !approvalLive) return;
  sendActivity();
  activityHeartbeatTimer = setInterval(sendActivity, 30_000);
}

function stopActivityHeartbeat() {
  if (!activityHeartbeatTimer) return;
  clearInterval(activityHeartbeatTimer);
  activityHeartbeatTimer = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopActivityHeartbeat();
    // A tab that said its request ended goes once it's left: no dead tabs to pile up.
    if (endedSaid && isPhone()) closeWindow();
    return;
  }
  startActivityHeartbeat();
  // Back from a call or another app: still waiting, or it says it isn't.
  if (approvalLive && rid) {
    untilTakenUp(() => send({ type: "DUSK_GET_PENDING", rid }), (p) => p?.waking)
      .then((pending) => {
        if (approvalLive && pending?.waking) giveUp();
        else if (approvalLive && !pending) ended();
      })
      .catch(() => {});
  }
});

// The phone's Back rejects the request, as closing its tab does. In a tab,
// the wallet puts an entry under it as it's drawn (pending.js, "#back"), which
// Firefox for Android's first Back takes away; one the page put up itself, it
// skips before a press. Elsewhere, one is put up once a press counts (a click,
// a key let go).
if (isPhone()) {
  let backGuard = false;
  const backEntry = () => globalThis.location?.hash === "#back";
  const guardBack = () => {
    if (backGuard || !approvalLive || backEntry()) return;
    backGuard = true;
    window.history?.pushState?.({ duskApproval: true }, "");
  };
  document.addEventListener("click", guardBack, true);
  document.addEventListener("keyup", guardBack, true);
  window.addEventListener("popstate", () => {
    // Come to the wallet's entry, not gone back from it.
    if (backEntry()) return;
    if (approvalLive) decide("reject").catch(() => ended());
  });
}

document.addEventListener(
  "click",
  () => {
    if (approvalLive) sendActivity();
  },
  { passive: true }
);

// The wallet locked while this waits, as its engine's tab closed in Firefox:
// the request stays, and the window asks for the unlock before an answer,
// rather than an Approve that can't do anything.
function onWalletMessage(message) {
  // An approved send of this window's that didn't go: why, in the wallet.
  if (message?.type === "DUSK_APPROVAL_SEND_FAILED" && message.rid === rid && handingOver) {
    notSent(message.error);
    return;
  }
  if (message?.type !== "DUSK_UI_LOCK_STATE" || message.isUnlocked !== false || !approvalLive) return;
  renderNotification().catch(() => {});
}
getExtensionApi()?.runtime?.onMessage?.addListener?.(onWalletMessage);

// A request this window no longer answers: the wallet stopped meanwhile (Firefox
// for Android stops it in the background) and nothing took it up, or it was
// handled elsewhere, maybe approved and sent. Said, with nothing to press:
// never a dead Approve.
export const ENDED_TEXT = "This request isn't waiting any more, and this window can't tell whether it went through. Check Activity before you ask the site again.";

/** The same, for a request that sends nothing: a connection, a signature. */
export const ENDED_ASK_TEXT = "This request isn't waiting any more. Ask the site again if you still want to.";

/** Under a connection's title, for a site never connected to a wallet here. */
export const FIRST_CONNECTION_TEXT = "You haven't connected this site before.";

/** Beside a recipient that's none of your profiles or contacts, as Send's Review says it. */
export const NOT_A_CONTACT_TEXT = "Not a contact";

// The kind of request this window shows, and whether it said it ended.
let shownKind = "";
let endedSaid = false;

// Each drawing of the window counts up, so a screen still waiting for an
// answer (a token's details) doesn't draw over one drawn since (the wallet
// locked meanwhile).
let renderSeq = 0;

function ended(text = shownKind === "send_tx" ? ENDED_TEXT : ENDED_ASK_TEXT) {
  approvalLive = false;
  endedSaid = true;
  stopActivityHeartbeat();
  renderError(text);
}

// Its site never asked again: the wallet ends it for good, and the site hears
// so if it asks later, rather than taking up a window that answers nothing.
function giveUp() {
  send({ type: "DUSK_PENDING_DECISION", rid, decision: "abandon" }).catch(() => {});
  ended();
}

// A request kept through a stop of the wallet's background waits for its
// site to ask again, a few seconds at most: `ask` again until it's taken up.
const WAKING_TRIES = 15;
async function untilTakenUp(ask, waking) {
  let answer = await ask();
  for (let i = 0; waking(answer) && i < WAKING_TRIES; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    answer = await ask();
  }
  return answer;
}

// An approved send on a phone, whose tab the wallet keeps while it hands the
// send to the network, and closes once the network took it (pending.js): it
// says so meanwhile, and why if nothing went, in the wallet's own words
// rather than only the site's. No word at all (the wallet stopped): what an
// approval that isn't waiting any more says.
const HANDING_OVER_MS = 60_000;
let handingOver = false;
function handOver() {
  approvalLive = false;
  handingOver = true;
  stopActivityHeartbeat();
  setChildren(actionsHost(), [h("p", { class: "ap-sub", role: "status", text: "Sending…" })]);
  setTimeout(() => {
    if (handingOver) ended(ENDED_TEXT);
  }, HANDING_OVER_MS);
}

function notSent(error) {
  handingOver = false;
  endedSaid = true;
  const text =
    sentOf(error) === false
      ? ["Not sent.", reasonText(error?.message), "No fee charged."].filter(Boolean).join(" ")
      : "It may not have gone through. Check Activity before you ask the site again.";
  show(
    [h("div", { class: "err", role: "alert", text })],
    [h("button", { class: "btn-primary", type: "button", text: "Back to the site", onclick: () => send({ type: "DUSK_APPROVAL_CLOSE", rid }).catch(() => closeWindow()) })]
  );
}

// The answer, and the window goes, unless the wallet refused what came with it:
// then it says why, and the request goes on waiting. One that isn't waiting
// any more says so. An approved send on a phone stays while it's handed over.
async function decide(decision, approvedParams, withAnswer = {}, { sends = false } = {}) {
  const res = await untilTakenUp(
    () => send({ type: "DUSK_PENDING_DECISION", rid, decision, ...(decision === "approve" ? { approvedParams, ...withAnswer } : {}) }),
    (answer) => answer?.error?.code === "waking"
  );
  if (res?.error?.code === "waking") {
    giveUp();
    return;
  }
  // Over: gone meanwhile, or the wallet couldn't note the approval (pending.js).
  if (res?.ok === false && (res.error === "Unknown request" || res.error?.code === "ended")) {
    ended(res.error?.message);
    return;
  }
  // The wallet locked meanwhile: nothing's answered, and the unlock comes first.
  if (res?.error?.code === "locked") {
    await renderNotification();
    return;
  }
  if (res?.error?.message) throw Object.assign(new Error(res.error.message), { refused: true, data: res.error.data });
  if (decision === "approve" && sends && isPhone()) {
    handOver();
    return;
  }
  closeWindow();
}

// The password again, in the bar with Approve, for a send above the amount chosen
// in Settings: the wallet checks it as the window answers. Hidden until it's asked.
function sendPasswordField(onEnter) {
  const input = passwordInput({ id: "approval-send-password", autocomplete: "current-password", onEnter });
  const why = h("p", { class: "ap-sub" });
  const error = fieldError(input);
  input.addEventListener("input", () => error.show(""));
  const el = h("div", { class: "ap-actions__error ap-send-password", hidden: true }, [fieldLabel(input, "Password"), why, input, error.el]);
  return {
    el,
    input,
    error,
    show(terms) {
      why.textContent = sendPasswordWhy(terms);
      el.hidden = false;
    },
    hide: () => {
      el.hidden = true;
      input.value = "";
      error.show("");
    },
    asked: () => !el.hidden,
  };
}

// What a window says when its answer didn't reach the wallet.
function answerFailedText(e) {
  const reason = String(e?.message ?? e ?? "").trim();
  return reason ? `Couldn't send your answer to the wallet: ${reason}` : "Couldn't send your answer to the wallet. Try again.";
}

/**
 * Reject and the approve button, side by side. Input that won't do (a gas
 * edit, a missing MAX) says so above them; nothing is sent. An answer that
 * doesn't reach the wallet (Firefox's runtime rejects when the background is
 * gone) says so there too, and the window stays open to try again.
 */
function decisionBar({ approveText = "Approve", approveDisabled = false, approveTitle = "", getApprovedParams, sends = false } = {}) {
  const error = h("div", { class: "field-error ap-actions__error", role: "alert", hidden: true });
  const answer = async (decision, approvedParams, withAnswer) => {
    try {
      await decide(decision, approvedParams, withAnswer, { sends });
    } catch (e) {
      // What the password's refusal says, under its field.
      if (e?.refused && e.data?.sendPassword) {
        sendPassword.show(e.data.sendPassword);
        sendPassword.error.show("Enter your password.");
        sendPassword.input.focus();
      } else if (e?.refused) {
        sendPassword.input.value = "";
        sendPassword.error.show(sendPasswordRefusal(e.message));
        sendPassword.input.focus();
      } else {
        error.textContent = answerFailedText(e);
        error.hidden = false;
      }
    }
  };
  const sendPassword = sendPasswordField(() => approveBtn.click());
  const rejectBtn = h("button", {
    class: "btn-outline",
    type: "button",
    text: "Reject",
    onclick: () => answer("reject"),
  });
  const approveBtn = h("button", {
    class: "btn-primary",
    type: "button",
    text: approveText,
    disabled: Boolean(approveDisabled),
    title: approveTitle || undefined,
    // It ignores a click for a moment once the window shows (clickGuard.js).
    onclick: guarded(async () => {
      let approvedParams = null;
      try {
        approvedParams = typeof getApprovedParams === "function" ? getApprovedParams() : null;
      } catch (e) {
        error.textContent = e?.message ?? String(e);
        error.hidden = false;
        return;
      }
      error.hidden = true;
      if (!sendPassword.asked()) {
        await answer("approve", approvedParams);
        return;
      }
      if (!sendPassword.input.value) {
        sendPassword.error.show("Enter your password.");
        sendPassword.input.focus();
        return;
      }
      // A moment, as an unlock: the wallet derives its key from the password.
      const wasOff = approveBtn.disabled;
      approveBtn.disabled = true;
      approveBtn.textContent = "Checking…";
      await answer("approve", approvedParams, { sendPassword: sendPassword.input.value });
      approveBtn.disabled = wasOff;
      approveBtn.textContent = approveText;
    }),
  });
  // A transaction waits for the connection: offline, nothing would go out.
  const offline = sends ? holdWhileOffline(approveBtn, { text: "You're offline.", className: "ap-actions__error" }) : null;
  const tooSmall = popupConnect ? holdWhileTooSmall(approveBtn) : null;
  return { nodes: [error, offline, tooSmall, sendPassword.el, rejectBtn, approveBtn].filter(Boolean), approveBtn, rejectBtn, error, sendPassword };
}

/** What the web wallet's connect window says while it's too small to review a request in. */
export const MIN_REVIEW_VIEWPORT = Object.freeze({ width: 320, height: 440 });
export const VIEWPORT_TOO_SMALL_TEXT = `Enlarge this window to at least ${MIN_REVIEW_VIEWPORT.width}×${MIN_REVIEW_VIEWPORT.height} to review.`;

const viewportTooSmall = () => {
  const w = Number(window.innerWidth ?? 0);
  const h = Number(window.innerHeight ?? 0);
  return !(w >= MIN_REVIEW_VIEWPORT.width && h >= MIN_REVIEW_VIEWPORT.height);
};

// Approve stays off while the window is too small to show what it approves (a
// shrunken popup hides the facts under it), re-checked as the window resizes;
// it's as it was once the window is big enough again.
function holdWhileTooSmall(button) {
  const line = h("p", { class: "ap-sub ap-actions__error ap-viewport", role: "status", hidden: true, text: VIEWPORT_TOO_SMALL_TEXT });
  let held = false;
  let wasDisabled = false;
  let shown = false;
  const check = () => {
    // A later screen replaced this bar: stop listening.
    if (button.isConnected) shown = true;
    else if (shown) {
      window.removeEventListener?.("resize", check);
      window.visualViewport?.removeEventListener?.("resize", check);
      return;
    }
    const small = viewportTooSmall();
    if (small && !held) {
      held = true;
      wasDisabled = button.disabled;
      button.disabled = true;
    } else if (!small && held) {
      held = false;
      button.disabled = wasDisabled;
    }
    button.toggleAttribute?.("data-viewport-held", held);
    line.hidden = !held;
  };
  window.addEventListener?.("resize", check);
  window.visualViewport?.addEventListener?.("resize", check);
  check();
  // A click that comes anyway (the button re-enabled meanwhile) does nothing while it's too small.
  button.addEventListener(
    "click",
    (event) => {
      if (!viewportTooSmall()) return;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      check();
    },
    true
  );
  return line;
}

export async function renderNotification() {
  const seq = ++renderSeq;
  if (!rid) {
    renderError("Missing request id.");
    return;
  }

  // One kept through a stop of the wallet's background waits for its site to ask again.
  const pending = await untilTakenUp(() => send({ type: "DUSK_GET_PENDING", rid }), (p) => p?.waking);
  if (pending?.waking) {
    giveUp();
    return;
  }
  // The node's network, by the chain ID it gave, for what the window knows only by the node.
  noteChainId(pending?.nodeUrl, pending?.chainId);
  if (!pending) {
    approvalLive = false;
    stopActivityHeartbeat();
    renderError("This request is no longer waiting: it was handled or it expired. You can close this window.");
    return;
  }

  approvalLive = true;
  startActivityHeartbeat();

  const {
    kind,
    origin,
    params,
    hasVault,
    isUnlocked,
    accounts,
    accountCount,
    selectedAccountIndex,
    addresses,
    accountNames,
    duskNames,
    contacts,
    permissionAccountIndex,
  } = pending;
  // Normalize request kind defensively. In some environments the value might
  // include whitespace or differ in casing (e.g. service worker restarts,
  // serialization quirks). The UI should still render the correct screen.
  const kindNorm = String(kind ?? "")
    .trim()
    .toLowerCase();
  shownKind = kindNorm;

  // The network: a transaction's own, which it was approved for, a
  // signature's chain, or the wallet's.
  const nodeUrl = String(params?.nodeUrl ?? pending.nodeUrl ?? "");
  const chainRefused = String(pending.chainRefusal ?? "");
  // The wallet's prover and archiver, which go with its own node.
  const endpoints = nodeUrl === String(pending.nodeUrl ?? "") ? { proverUrl: String(pending.proverUrl ?? ""), archiverUrl: String(pending.archiverUrl ?? "") } : {};
  showNetwork(
    String(params?.networkName ?? "") || chainName(params?.chainId) || String(pending.networkName ?? "") || (nodeUrl ? networkNameFromNodeUrl(nodeUrl) : ""),
    { nodeUrl, chainId: pending.chainId ?? null, ...endpoints }
  );

  const accountsArr = Array.isArray(accounts) ? accounts : [];
  const permIdxRaw =
    permissionAccountIndex === null || permissionAccountIndex === undefined
      ? null
      : Number(permissionAccountIndex);
  const permIdx = permIdxRaw !== null && Number.isFinite(permIdxRaw) && permIdxRaw >= 0 ? Math.floor(permIdxRaw) : null;
  const selIdxRaw = Number(selectedAccountIndex ?? 0);
  const selIdx = Number.isFinite(selIdxRaw) && selIdxRaw >= 0 ? Math.floor(selIdxRaw) : 0;
  const idxForOrigin = permIdx ?? selIdx;
  const activeAccount = accountsArr[idxForOrigin] ?? accountsArr[0] ?? "";
  // The checked .dusk names of the wallet's own profiles. A recipient's name
  // is the engine's to look up (recipientName).
  const nameOf = (account) => {
    const name = duskNames && typeof duskNames === "object" ? duskNames[account] : "";
    return typeof name === "string" ? name : "";
  };
  const nameMap = accountNames && typeof accountNames === "object" ? accountNames : {};
  // A profile's label: the one the user gave it, or its number.
  const profileLabel = (i) => String(nameMap?.[String(i)] ?? "").trim() || `Profile ${i + 1}`;
  // With more than one wallet, the name of the one the request is bound to,
  // first wherever a profile signs or pays: "Wallet 2 · alice.dusk".
  const walletName = String(pending.walletName ?? "").trim();
  const inWallet = (el) => (walletName ? h("span", { class: "ap-wallet" }, [`${walletName} · `, el]) : el);

  // The profile that signs or pays: its verified .dusk name over its short
  // account, or the account in full without one; the wallet's name before
  // the name, or over the account.
  const profileValue = (account = activeAccount) => {
    const name = nameOf(account);
    if (!account || !name) {
      return h("span", { class: "named-address" }, [walletName ? h("span", { text: walletName }) : null, h("code", { text: account || "(none)" })]);
    }
    return h("span", { class: "named-address" }, [inWallet(h("span", { class: "dusk-name", text: name, title: name })), shortAddressEl(account)]);
  };
  // The paying profile in one line: "alice.dusk · Public".
  const payerLine = (rail) => {
    const name = nameOf(activeAccount);
    return h("span", {}, [
      inWallet(name ? h("span", { text: name, title: activeAccount }) : shortMono(activeAccount)),
      h("span", { class: "kv-muted", text: ` · ${rail}` }),
    ]);
  };

  // Who the wallet knows an account or address as: one of its profiles, by
  // its public account or shielded address, or a contact. A site picks
  // the address, so it must be the saved one exactly: base58 tells cases
  // apart.
  const ownAddresses = Array.isArray(addresses) ? addresses : [];
  // The accounts and addresses a bridge call may name as its `to`: the wallet's own.
  const own = [...accountsArr, ...ownAddresses].filter(Boolean);
  const savedContacts = Array.isArray(contacts) ? contacts : [];
  // Whether the contacts were read, so one that isn't among them can be said
  // to be no contact: they open only while the wallet is unlocked.
  const contactsRead = Boolean(isUnlocked) && Array.isArray(contacts);
  const knownAs = (to) => {
    const own = [accountsArr.indexOf(to), ownAddresses.indexOf(to)].find((i) => i >= 0);
    if (own !== undefined) return { label: profileLabel(own), source: "your profile", own: accountsArr[own] === to };
    const contact = savedContacts.find((c) => String(c?.address ?? "").trim() === to);
    const label = String(contact?.name ?? "").trim();
    return label ? { label, source: "contact", own: false } : null;
  };

  /**
   * A Dusk recipient: the .dusk name the recipient set for its public
   * account, which the engine checks points back to it, leads; your own label
   * for it (a profile, a contact) follows as a tag, so a label never
   * hides what the chain says. Until the name comes, and without one, the
   * short address leads. The name is asked for once the window shows; it
   * replaces the short address in its line, so nothing moves and Approve
   * never waits for it.
   */
  const recipient = (address) => {
    const to = String(address ?? "").trim();
    const known = to ? knownAs(to) : null;
    const lead = h("span", { class: "ap-recipient__lead mono", text: shortAddress(to) || "(missing)", title: to });
    // Shown with a name a node the wallet doesn't know gave.
    const note = nameCheckNoteEl(nodeUrl, { className: "ap-recipient__note", hidden: true });
    const showName = (name) => {
      lead.textContent = name;
      lead.title = `${name} · ${to}`;
      lead.classList.remove("mono");
    };
    const ownName = known?.own ? nameOf(to) : "";
    if (ownName) {
      showName(ownName);
    } else if (!known?.own && classifyDuskIdentifier(to) === "account" && duskNamesNetwork(nodeUrl)) {
      send({ type: "DUSK_UI_RECIPIENT_NAME", rid, recipient: to })
        .then((res) => {
          const name = res?.ok ? res.result : null;
          if (typeof name !== "string" || !name) return;
          showName(name);
          if (note) note.hidden = false;
        })
        .catch(() => {});
    }
    // An account or a shielded address that's none of your profiles or
    // contacts says so, in the words Send's Review uses.
    const stranger = !known && contactsRead && ["account", "address"].includes(classifyDuskIdentifier(to));
    const tag = known
      ? h("span", { class: "ap-recipient__tag", title: known.label }, [
          h("span", { class: "ap-recipient__label", text: known.label }),
          h("span", { class: "ap-recipient__source", text: ` · ${known.source}` }),
        ])
      : stranger
        ? h("span", { class: "ap-recipient__tag ap-recipient__tag--stranger" }, [h("span", { class: "ap-recipient__source", text: NOT_A_CONTACT_TEXT })])
        : null;
    return { lead, tag, known, note };
  };

  // "to wallet-both.dusk", and under it your label for it, for a head's
  // `to` line; `prefix` in place of "to ".
  const toLine = (address, { network = "", prefix = "to " } = {}) => {
    const r = recipient(address);
    return h("span", { class: "ap-recipient" }, [
      h("span", { class: "ap-recipient__line" }, [
        h("span", { class: "ap-recipient__to", text: prefix }),
        r.lead,
        network ? h("span", { class: "ap-recipient__to", text: ` ${network}` }) : null,
      ]),
      r.tag,
      r.note,
    ]);
  };
  // An address without a name, as every Dusk app shortens it: "to
  // 0x96BA…893e on DuskEVM", or a Dusk contract's ID 6…6.
  const plainTo = (value, network, { evm = true, prefix = "to " } = {}) =>
    h("span", { class: "ap-recipient" }, [
      h("span", { class: "ap-recipient__line" }, [
        h("span", { class: "ap-recipient__to", text: prefix }),
        shortMono(value, evm ? shortEvmAddress(value) : undefined),
        network ? h("span", { class: "ap-recipient__to", text: ` ${network}` }) : null,
      ]),
    ]);
  // A summary's `to` (summary.js) as its head's line: a Dusk account by its
  // name, any other address as it is.
  const headTo = (to) => {
    if (!to?.address) return null;
    if (to.network === "dusk") return toLine(to.address, { network: to.on ?? "", prefix: to.prefix });
    return plainTo(to.address, to.on, { evm: to.network !== "contract", prefix: to.prefix });
  };

  const site = [siteChip(origin), sitePunycodeWarning(origin)];

  // Sozu's stDUSK on this network, by the name and symbol the wallet gives it
  // on Home and Staking, rather than the token's own capitals; null for any
  // other contract, whatever it calls itself.
  const sozuStDusk = (contractId) => {
    const known = sozuConfigOf(chainIdForNode(nodeUrl))?.contracts?.["staked-dusk"];
    const id = contractIdText(contractId);
    return known && id && contractIdText(known) === id ? makeSozuStDuskToken(id) : null;
  };

  if (!hasVault) {
    show(
      [
        site,
        requestHead({ title: "No wallet yet", sub: "Create or import one, then try again on the site." }),
      ],
      [
        h("button", { class: "btn-outline", type: "button", text: "Reject", onclick: () => decide("reject").catch((e) => renderError(answerFailedText(e))) }),
        h("button", {
          class: "btn-primary",
          type: "button",
          text: "Set up wallet",
          onclick: async () => {
            try {
              await tabsCreate({ url: runtimeGetURL("full.html") });
            } catch {
              // ignore
            }
            closeWindow();
          },
        }),
      ]
    );
    return;
  }

  if (!isUnlocked) {
    renderLocked();
    return;
  }

  if (chainRefused) {
    renderChainRefused();
    return;
  }

  switch (kindNorm) {
    case "connect":
      return renderConnect();
    case "switch_network":
      return renderSwitchNetwork();
    case "sign_message":
      return renderSignMessage();
    case "sign_auth":
      return renderSignAuth();
    case "sign_typed_data":
      return renderSignTypedData();
    case "watch_asset":
      return renderWatchAsset();
    case "send_tx":
      return renderSendTx();
    default:
      renderError(`Unknown kind: ${kindNorm || String(kind)}`);
  }

  // ---- A node that contradicts its chain ----------------------------------

  // What the site asks, why nothing is signed on this node, and Reject.
  function renderChainRefused() {
    const summary = requestSummary(kindNorm, params, { own });
    show(
      [
        site,
        requestHead({ title: summary.title, amount: summary.amount, to: headTo(summary.to) }),
        warning("Can't sign on this node", chainRefused),
      ],
      decisionBar({ approveDisabled: true }).nodes
    );
  }

  // ---- Locked --------------------------------------------------------------

  // What the site asks, then the password, with Reject beside Unlock: no
  // need to unlock to say no.
  function renderLocked() {
    const summary = requestSummary(kindNorm, params, { own });
    const pwd = passwordInput({
      id: "approval-password",
      autocomplete: "current-password",
      placeholder: "Password",
      onEnter: () => unlock(),
    });
    const errLine = h("div", { id: "approval-unlock-error", class: "field-error", role: "alert", hidden: true });
    const showError = (text) => {
      errLine.textContent = text || "";
      errLine.hidden = !text;
      if (text) {
        pwd.setAttribute("aria-invalid", "true");
        pwd.setAttribute("aria-describedby", "approval-unlock-error");
      } else {
        pwd.removeAttribute("aria-invalid");
        pwd.removeAttribute("aria-describedby");
      }
    };
    pwd.addEventListener("input", () => showError(""));

    const unlockBtn = h("button", { class: "btn-primary", type: "button", text: "Unlock" });
    let busy = false;
    const unlock = async () => {
      if (busy) return;
      let focusPassword = false;
      busy = true;
      unlockBtn.disabled = true;
      pwd.disabled = true;
      unlockBtn.textContent = "Unlocking…";
      showError("");

      try {
        const res = await send({ type: "DUSK_UI_UNLOCK", password: pwd.value });
        if (res?.error) {
          showError(res.error.message || "Unlock failed");
          focusPassword = true;
          return;
        }
        pwd.value = "";
        await renderNotification();
      } catch (error) {
        showError(error?.message || "Unlock failed");
        focusPassword = true;
      } finally {
        pwd.value = "";
        busy = false;
        unlockBtn.disabled = false;
        pwd.disabled = false;
        unlockBtn.textContent = "Unlock";
        if (focusPassword) pwd.focus();
      }
    };
    unlockBtn.addEventListener("click", unlock);

    show(
      [
        site,
        requestHead({ title: summary.title, amount: summary.amount, node: summary.node, to: headTo(summary.to), sub: summary.sub }),
        // What's asked shows above; the field needs no words of its own.
        h("div", { class: "ap-unlock" }, [
          h("label", { for: "approval-password", class: "sr-only", text: "Password" }),
          pwd,
          errLine,
          popupConnect
            ? h("div", { class: "muted", style: "font-size:12px;margin-top:8px;text-align:center;", text: "Each popup starts locked and clears keys when it closes." })
            : null,
        ].filter(Boolean)),
      ],
      [h("button", { class: "btn-outline", type: "button", text: "Reject", onclick: () => decide("reject").catch((e) => showError(answerFailedText(e))) }), unlockBtn]
    );
    pwd.focus?.({ preventScroll: true });
  }

  // ---- Connect -------------------------------------------------------------

  // A card per profile: its label, its .dusk name when the wallet checked it
  // lately, and its short account, muted. With more than one profile the
  // cards are native radios, so arrow keys pick one and screen readers read
  // each card, the full account included. Then what the site will see and
  // what it can't do, worded for this request: a site that asks for the
  // shielded address says so in the title.
  function renderConnect() {
    const requestedShielded = Boolean(params?.shieldedReceiveAddress);
    // How long it stays connected: as it's set, and connected already, until when.
    const endsAt = Number(params?.endsAt ?? 0);
    const lastsDays = params?.stays ? 0 : Math.round(Number(params?.lastsMs ?? 0) / 86_400_000);
    const lastsText = endsAt > 0 ? `until ${fullDateText(endsAt)}, or until you disconnect it` : lastsDays > 0 ? `for ${lastsDays === 1 ? "a day" : `${lastsDays} days`}, or until you disconnect it` : "until you disconnect it";
    const currentAccountIndexRaw = Number(params?.currentAccountIndex);
    const currentAccountIndex =
      params?.currentAccountIndex != null && Number.isFinite(currentAccountIndexRaw) && currentAccountIndexRaw >= 0
        ? Math.floor(currentAccountIndexRaw)
        : null;
    const currentShieldedGrant = Boolean(params?.currentGrants?.shieldedReceiveAddress);
    const count = Math.max(1, Number(accountCount ?? (accountsArr.length || 1)) || 1);
    const displayAccounts = accountsArr.length ? accountsArr : Array.from({ length: count }, () => "");

    const choosing = displayAccounts.length > 1;
    let selected = Math.max(0, Math.min(idxForOrigin, displayAccounts.length - 1));
    const options = displayAccounts.map((acct, i) => {
      const account = String(acct ?? "");
      const name = nameOf(account);
      const radio = choosing
        ? h("input", { class: "sr-only", type: "radio", name: "connect-profile", value: String(i) })
        : null;
      radio?.addEventListener("change", () => {
        if (radio.checked) pick(i);
      });
      const card = h(choosing ? "label" : "div", { class: "name-option profile-option" }, [
        radio,
        h("span", { class: "name-option__main" }, [
          h("span", { class: "name-option__dot", "aria-hidden": "true" }),
          h("span", { class: "name-option__label", text: profileLabel(i) }),
          name ? h("span", { class: "dusk-name", text: name, title: name }) : null,
          account ? shortAddressEl(account, { className: "name-option__addr" }) : null,
        ]),
      ]);
      return { card, radio };
    });

    // The site keeps a shielded address it has for the profile picked.
    const sharesShielded = () =>
      requestedShielded || (currentAccountIndex !== null && selected === currentAccountIndex && currentShieldedGrant);
    // What the site gets, for the profile picked above, and what it can't do;
    // a share alone, to a site connected with that profile, moves nothing.
    const factsHost = h("div", { class: "ap-facts-host" });
    const drawFacts = () => {
      const connected = currentAccountIndex !== null && currentAccountIndex === selected;
      const shareOnly = requestedShielded && connected;
      setChildren(factsHost, [
        facts(
          [
            shareOnly ? null : { icon: "eye", title: "Sees your public account, .dusk name and balance", sub: `${lastsText[0].toUpperCase()}${lastsText.slice(1)}` },
            sharesShielded() ? { icon: "shield", title: "Gets your shielded address", sub: "It can send you shielded payments, not see your shielded balance." } : null,
            shareOnly ? null : { icon: "lock", title: "Can't move funds or get a signature without your approval" },
          ],
          { label: "What the site gets" }
        ),
      ]);
    };
    const pick = (index) => {
      selected = index;
      options.forEach(({ card, radio }, i) => {
        card.classList.toggle("is-checked", i === index);
        if (radio) radio.checked = i === index;
      });
      drawFacts();
    };
    pick(selected);

    const summary = requestSummary("connect", params);
    // A heading where there's a choice or a wallet to name; a lone profile's card says what it is.
    const profilesTitle = choosing ? `Choose a profile${walletName ? ` in ${walletName}` : ""}` : walletName ? `Profile in ${walletName}` : "";
    const bar = decisionBar({
      approveText: requestedShielded && currentAccountIndex !== null ? "Share" : "Connect",
      getApprovedParams: () => ({ accountIndex: selected, shieldedReceiveAddress: sharesShielded() }),
    });
    show(
      [
        site,
        // A site never connected here before, which a look-alike of a site you use is.
        requestHead({ title: summary.title, sub: params?.firstConnection === true ? FIRST_CONNECTION_TEXT : null }),
        h("section", { class: "ap-profiles", ...(profilesTitle ? { "aria-labelledby": "connect-profile-label" } : { "aria-label": "Profile" }) }, [
          profilesTitle ? sectionTitle(profilesTitle, "connect-profile-label") : null,
          h(
            "div",
            {
              class: "name-choice",
              ...(choosing && { role: "radiogroup", "aria-labelledby": "connect-profile-label" }),
            },
            options.map((o) => o.card)
          ),
        ]),
        factsHost,
      ],
      bar.nodes
    );
  }

  // ---- Switch network ------------------------------------------------------

  // The host of the node it goes to in large type, what that choice means,
  // and the network it leaves by its name, a custom node's with its host;
  // the addresses in full and the chain IDs a site sees sit under Details.
  function renderSwitchNetwork() {
    const from = params?.from ?? {};
    const to = params?.to ?? {};
    const summary = requestSummary("switch_network", params);
    const net = (n) => (n.nodeUrl ? networkTextOf(n.nodeUrl) : String(n.networkName ?? "Unknown"));
    // A network's own name on the button; a custom node's host is too long for it.
    const toName = String(to.networkName ?? "").trim();
    const named = toName && !["Custom", "Unknown"].includes(toName);
    show(
      [
        site,
        requestHead({ title: summary.title, node: summary.node, sub: "Applies to every site." }),
        summary.sub ? note(summary.sub, "eye", { className: "ap-visible" }) : null,
        group([kv("From", net(from))]),
        details("Details", [
          group(
            [
              from.nodeUrl ? kv("From node", mono(from.nodeUrl), { stack: true }) : null,
              to.nodeUrl ? kv("To node", mono(to.nodeUrl), { stack: true }) : null,
              to.chainId ? kv("Chain ID sites see", mono(to.chainId)) : null,
            ],
            { className: "group--inset" }
          ),
        ]),
      ],
      decisionBar({ approveText: named ? `Switch to ${toName}` : "Switch" }).nodes
    );
  }

  // ---- Sign a message ------------------------------------------------------

  function renderSignMessage() {
    const chainId = String(params?.chainId ?? "");
    const messageHash = String(params?.messageHash ?? "");
    const messageLen = Number(params?.messageLen ?? 0) || 0;
    const preview = params?.messagePreview && typeof params.messagePreview === "object" ? params.messagePreview : null;
    const hashLine = messageHash
      ? `${messageLen} bytes · sha256=${messageHash.slice(0, 12)}…${messageHash.slice(-8)}`
      : `${messageLen} bytes`;

    let message;
    if (preview?.kind === "text") {
      const box = h("div", {
        class: "ap-message",
        text: String(preview.text ?? ""),
        title: preview.truncated ? "Preview shortened; the hash covers the full message." : undefined,
      });
      message = h("section", { class: "ap-message-wrap", ...(preview.truncated ? { "aria-labelledby": "ap-message-title" } : { "aria-label": "Message" }) }, [
        preview.truncated ? sectionTitle("Message, shortened", "ap-message-title") : null,
        box,
        goesOnNote(box, "message"),
        preview.truncated ? h("p", { class: "ap-sub", text: "Shortened here. The hash under Details covers all of it." }) : null,
        preview.needsReview ? warning(TEXT_REVIEW_TITLE, reviewWords(preview.checks ?? { hidden: true }, "message", "sign it")) : null,
      ]);
    } else {
      const reason = String(preview?.reason ?? "");
      const reasonText =
        reason === "too_large"
          ? "It's too large to show."
          : reason === "invalid_utf8"
            ? "It isn't readable text."
            : reason === "control_characters"
              ? "It contains hidden control characters."
              : "It isn't shown.";
      message = h("section", { class: "ap-message-wrap", "aria-label": "Message" }, [
        h("div", { class: "ap-message ap-message--bytes" }, [
          h("div", { class: "ap-message__title", text: `${messageLen} bytes` }),
          h("div", { class: "ap-sub", text: `${reasonText} Only sign it if you trust this site.` }),
        ]),
      ]);
    }

    show(
      [
        site,
        requestHead({ title: "Sign this message?" }),
        message,
        group([kv("Account", profileValue())]),
        note("Signing sends no transaction and moves no funds.", "info"),
        details("Details", [
          group(
            [
              kv("Message hash", mono(hashLine), { stack: true }),
              kv("Chain ID", mono(chainId || "—")),
            ],
            { className: "group--inset" }
          ),
        ]),
      ],
      decisionBar({ approveText: "Sign" }).nodes
    );
  }

  // ---- Sign in -------------------------------------------------------------

  function renderSignAuth() {
    const chainId = String(params?.chainId ?? "");
    const nonce = String(params?.nonce ?? "");
    const statement = safeText(String(params?.statement ?? "").trim(), { keepLines: true });
    const statementBox = statement.text ? h("div", { class: "ap-message", text: statement.text }) : null;
    const nonceShown = safeText(nonce).text;
    const expiresAt = String(params?.expiresAt ?? "").trim();

    show(
      [
        site,
        requestHead({ title: "Sign in to this site?" }),
        statementBox
          ? h("section", { class: "ap-message-wrap", "aria-labelledby": "ap-statement-title" }, [
              sectionTitle("The site's statement", "ap-statement-title"),
              statementBox,
              goesOnNote(statementBox, "statement"),
              statement.flagged ? warning(TEXT_REVIEW_TITLE, reviewWords(statement.checks, "statement", "sign in")) : null,
            ])
          : null,
        group([kv("Account", profileValue()), expiresAt ? kv("Expires", dateText(expiresAt)) : null]),
        note("Sign in only to sites you trust. It moves no funds.", "info"),
        details("Details", [
          group([kv("Nonce", mono(nonceShown || "—"), { stack: nonceShown.length > 24 }), kv("Chain ID", mono(chainId || "—"))], { className: "group--inset" }),
        ]),
      ],
      decisionBar({ approveText: "Sign in" }).nodes
    );
  }

  // ---- Sign typed data -----------------------------------------------------

  async function renderSignTypedData() {
    const digestHex = String(params?.digestHex ?? "");
    let disclosure;
    try {
      disclosure = prepareTypedDataDisclosure(
        {
          domain: params?.domain,
          types: params?.types,
          primaryType: params?.primaryType,
          message: params?.message,
          origin,
        },
        digestHex
      );
    } catch {
      show(
        [
          site,
          requestHead({ title: "Sign typed data?" }),
          h("div", {
            class: "err",
            role: "alert",
            text: "Can't show the full signing request safely, so it can't be signed. Reject it and ask the site for a smaller or corrected one.",
          }),
        ],
        decisionBar({ approveText: "Sign", approveDisabled: true }).nodes
      );
      return;
    }
    // Both views use the same digest-checked snapshot, not a second read of params.
    const { domain, primaryType } = disclosure.input;
    const originPreview = sanitizeStringForDisplay(disclosure.input.origin);
    const domainName = sanitizeStringForDisplay(domain.name);
    const domainVersion = sanitizeStringForDisplay(domain.version);
    const domainChainId = sanitizeStringForDisplay(domain.chainId);
    const verifyingContract = domain.verifyingContract;
    const { rows, truncated } = await flattenTypedMessage(disclosure.input);
    // Text shaping and normalization differences are not necessarily malicious;
    // distinguish their review notice from ordinary preview-size limits.
    const typedRows = [originPreview, domainName, domainVersion, domainChainId, ...rows];
    const hasTextSafetyWarning = typedRows.some((row) => textNeedsReview(row.flags));
    const typedChecks = textChecks(typedRows.flatMap((row) => row.flags));

    // A row's value as the wallet will sign it, its flags in the tooltip, and
    // a notice when the preview cut it.
    const displayRow = (label, row) =>
      kv(
        label,
        [
          h("code", { text: row.display, title: row.flags.length ? row.flags.join(", ") : "" }),
          row.flags.includes("truncated") ? h("span", { class: "ap-kv-note", text: "Text truncated; the full value is signed." }) : null,
        ],
        { stack: true }
      );

    show(
      [
        site,
        requestHead({ title: "Sign typed data?" }),
        group([
          displayRow("Request from", originPreview),
          kv("Account", profileValue()),
          displayRow("Domain name", domainName),
          displayRow("Domain version", domainVersion),
          displayRow("Chain ID", domainChainId),
          displayRow("Verifying contract", { display: verifyingContract || "None (32 zero bytes)", flags: [] }),
          kv("Primary type", h("code", { text: primaryType }), { stack: true }),
        ]),
        h("details", { class: "advanced ap-details" }, [
          h("summary", { text: "Full signing request" }),
          h("div", { class: "ap-details__body" }, [
            h("p", {
              class: "ap-sub",
              text: "Complete values and declared schema, including bytes and omitted preview content. Non-ASCII characters use JSON \\uXXXX escapes; originals are not normalized. Unused types and extra metadata do not contribute to the digest.",
            }),
            h("textarea", {
              class: "ap-code",
              readonly: true,
              rows: 12,
              wrap: "off",
              spellcheck: false,
              dir: "ltr",
              "aria-label": "Full signing request",
              text: disclosure.json,
            }),
          ]),
        ]),
        sectionTitle("Message fields", "ap-typed-fields"),
        group(rows.map((row) => displayRow(`${row.path} · ${row.type}`, row))),
        truncated
          ? h("p", {
              class: "ap-sub",
              text: [
                truncated.omittedCount > 0 ? `${truncated.omittedCount} more field(s) not shown.` : "",
                truncated.depthLimited ? "Some fields are nested deeper than this screen shows." : "",
                "Full signing request, above, has every value; the digest covers them all.",
              ]
                .filter(Boolean)
                .join(" "),
            })
          : null,
        h("details", { class: "advanced ap-details" }, [
          h("summary", { text: "Digest" }),
          h("div", { class: "ap-details__body" }, [
            h("p", { class: "ap-sub", text: "Check it against the digest the site shows." }),
            h("code", { class: "ap-digest", text: digestHex || "—" }),
          ]),
        ]),
        hasTextSafetyWarning
          ? warning(
              TEXT_REVIEW_TITLE,
              [
                typedChecks.hidden ? "Some origin, domain or message text contains controls, formatting characters, line separators or non-NFC sequences. The preview may use placeholders or escapes. Inspect the originals in Full signing request before signing." : "",
                numbersText(typedChecks),
              ].filter(Boolean).join(" ")
            )
          : null,
        note("A signature can commit you to what these fields say. Check each one. It sends no transaction.", "info"),
      ],
      decisionBar({ approveText: "Sign" }).nodes
    );
  }

  // ---- Add a token or NFT --------------------------------------------------

  async function renderWatchAsset() {
    const type = String(params?.type ?? "").trim().toUpperCase();
    const options = params?.options && typeof params.options === "object" ? params.options : {};
    const contractId = String(options?.contractId ?? "");
    const tokenId = options?.tokenId != null ? String(options.tokenId) : "";

    let meta = null;
    let tokenUri = "";
    let ownedKnown = false;
    let owned = true;

    if (type === "DRC20") {
      meta = await sendResult({ type: "DUSK_UI_DRC20_GET_METADATA", contractId }).catch(() => null);
    } else if (type === "DRC721") {
      meta = await sendResult({ type: "DUSK_UI_DRC721_GET_METADATA", contractId }).catch(() => null);
      if (tokenId) {
        try {
          const ownerStr = accountEnumToString(await sendResult({ type: "DUSK_UI_DRC721_OWNER_OF", contractId, tokenId }));
          ownedKnown = Boolean(ownerStr);
          owned = ownerStr === String(activeAccount ?? "");
        } catch {
          ownedKnown = false;
          owned = true;
        }
        tokenUri = String(await sendResult({ type: "DUSK_UI_DRC721_TOKEN_URI", contractId, tokenId }).catch(() => ""));
      }
    }

    const nft = type === "DRC721";
    // A token by its name and symbol in the title; an NFT's under it.
    const own = nft ? null : sozuStDusk(contractId);
    const name = String(own?.name ?? meta?.name ?? "").trim();
    const symbol = String(own?.symbol ?? meta?.symbol ?? "").trim();
    const title = !nft && symbol ? `Add ${name ? `${name} (${symbol})` : symbol}?` : requestSummary("watch_asset", params).title;
    const label = nft ? [name, symbol].filter(Boolean).join(" · ") : "";
    const bar = decisionBar({ approveText: nft ? "Import NFT" : "Add token", approveDisabled: nft && ownedKnown && !owned });
    show(
      [
        site,
        requestHead({ title, sub: label || undefined }),
        group([
          kv("Standard", type || "(missing)"),
          kv("Contract", contractId ? shortMono(contractIdText(contractId)) : "(missing)"),
          nft ? kv("Token ID", mono(tokenId || "(missing)")) : null,
          kv("Account", profileValue()),
        ]),
        nft && ownedKnown && !owned
          ? warning("Not yours", "The connected profile doesn't own this NFT, so it can't be imported.")
          : null,
        details("Details", [
          group(
            [
              contractId ? kv("Contract ID", mono(contractId), { stack: true }) : null,
              meta ? kv("On-chain details", h("code", { text: JSON.stringify(meta, null, 2) }), { stack: true }) : null,
              nft && tokenUri ? kv("Token URI", mono(tokenUri), { stack: true }) : null,
            ],
            { className: "group--inset" }
          ),
        ]),
      ],
      bar.nodes
    );
  }

  // ---- Transactions --------------------------------------------------------

  async function renderSendTx() {
    const txKind = String(params?.kind ?? "").toLowerCase();
    const txChainId = String(params?.chainId ?? "");
    const privacy = String(params?.privacy ?? (txKind === TX_KIND.CONTRACT_CALL ? "public" : "")).trim().toLowerCase();
    const shielded = privacy === "shielded";
    const rail = shielded ? "Shielded" : "Public";
    const gas = params?.gas ?? null;
    // Who a public transaction shows as: the profile's verified .dusk name,
    // or its account when it has none.
    const myName = nameOf(activeAccount);
    const me = myName ? `your name ${myName}` : "your account";

    // The network's lines, which most people skip: the chain the signature
    // carries, and apart from it the ID sites are told, a custom node's own.
    // The network itself is the header's.
    const signsFor = chainIdForNode(nodeUrl);
    const networkRows = () => [
      signsFor !== null ? kv("Signs for", chainWords(signsFor)) : null,
      txChainId ? kv("Chain ID sites see", mono(txChainId)) : null,
      nodeUrl ? kv("Node", mono(nodeUrl), { stack: true }) : null,
    ];

    // A fee the site chose, compared with the network's price once that's
    // read: a warning with a way back from twice that, a note otherwise.
    const fromSite = params?.feeFromSite ?? {};
    const siteFee = h("div", { class: "ap-site-fee", hidden: !fromSite.limit && !fromSite.price });
    const showSiteFee = (networkPrice, gasEditor) => {
      const given = safeBigInt(gas?.price, 0n);
      const asked = safeBigInt(networkPrice, 0n);
      if (fromSite.price && asked > 0n && given >= asked * 2n) {
        const times = (Number((given * 10n) / asked) / 10).toLocaleString(amountLocale(), { maximumFractionDigits: 1 });
        const reset = h("button", {
          class: "text-btn text-btn--inline",
          type: "button",
          text: "Use network price",
          onclick: () => {
            gasEditor.setGas?.(gasEditor.networkGas);
            siteFee.hidden = true;
          },
        });
        setChildren(siteFee, [warning(`This site chose a high fee: ${times}× the network's price`, "", [reset])]);
      } else if (fromSite.price) {
        const compared =
          asked <= 0n
            ? "This site chose the fee."
            : given === asked
              ? "This site chose the fee, at the network's price."
              : given > asked
                ? "This site chose the fee, above the network's price."
                : "This site chose the fee, below the network's price. It may take longer to go through.";
        setChildren(siteFee, [note(compared)]);
      } else if (fromSite.limit) {
        const most = gas?.limit != null && gas?.price != null ? ` of up to ${formatFee(safeBigInt(gas.limit, 0n) * safeBigInt(gas.price, 0n), { max: true })} DUSK` : "";
        setChildren(siteFee, [note(`This site chose the gas limit, for a fee${most} at the network's price.`)]);
      }
    };

    // The one fee editor, as on every Review: the fee and the total, then
    // Custom fee. A limit under the transaction's minimum says so while it's
    // typed, and "Use the network's price" puts back the request's limit at
    // the price the node asks now.
    const minimum = getMinimumGas(txKind, { privacy })?.limit ?? null;
    const gasEditorFor = (amountLux, extraLux = []) => {
      const gasEditor = document.createElement("dusk-gas-editor");
      gasEditor.amountLux = amountLux;
      gasEditor.extraLux = extraLux;
      gasEditor.maxDecimals = UI_DISPLAY_DECIMALS;
      gasEditor.helpText = "The fee is at most the gas limit times the gas price.";
      gasEditor.minLimit = minimum;
      gasEditor.networkGas = gas;
      gasEditor.setGas(gas);
      showSiteFee(null, gasEditor);
      // Said of the site's own fee, until it's changed here.
      const chosenLux = safeBigInt(gas?.limit, 0n) * safeBigInt(gas?.price, 0n);
      gasEditor.addEventListener("dusk-gas-fee", (event) => {
        siteFee.hidden = (!fromSite.limit && !fromSite.price) || event?.detail?.feeLux !== chosenLux;
      });
      if (gas?.limit != null) {
        send({ type: "DUSK_UI_GET_CACHED_GAS_PRICE" })
          .then((res) => {
            const stats = res?.result ?? res;
            if (!gasStatsRead(stats)) return;
            // Both wallets' one rule: the minimum while what waits fits in a block, else the mempool's median, under a ceiling, said over it.
            const rule = defaultGasPriceOf(stats);
            const price = rule.price.toString();
            gasEditor.networkGas = { limit: String(gas.limit), price };
            gasEditor.busyMedian = rule.busy ? String(rule.median) : null;
            showSiteFee(price, gasEditor);
          })
          .catch(() => {});
      }
      return gasEditor;
    };

    // Whether what pays covers what's sent and the fee: in the bar, above the
    // buttons, so what keeps Approve off is in view with it.
    const available = /^\d+$/.test(String(pending.payBalance ?? "")) ? BigInt(pending.payBalance) : null;
    const guardFor = (gasEditor, bar, sendsLux, ready = () => true) => {
      const pay = payGuard({ editor: gasEditor, availableLux: available, sendsLux, shielded, button: bar.approveBtn, ready, gas });
      pay.el.classList.add("ap-actions__error");
      bar.nodes.splice(1, 0, pay.el);
      // Above the amount chosen in Settings, the password, as the fee changes too.
      const terms = pending.sendPassword;
      if (terms) {
        const asksAt = (feeLux) => terms.always || safeBigInt(terms.moves, 0n) + feeLux > safeBigInt(terms.limit, 0n);
        const draw = (feeLux) => (asksAt(feeLux) ? bar.sendPassword.show(terms) : bar.sendPassword.hide());
        draw(safeBigInt(gas?.limit, 0n) * safeBigInt(gas?.price, 0n));
        gasEditor.addEventListener("dusk-gas-fee", (event) => {
          if (event?.detail?.feeLux != null) draw(event.detail.feeLux);
        });
      }
      return pay;
    };

    if (txKind === TX_KIND.TRANSFER) {
      const to = String(params?.to ?? "").trim();
      const amountLux = safeBigInt(params?.amount, 0n).toString();
      const memo = String(params?.memo ?? "");
      const gasEditor = gasEditorFor(amountLux);
      // To the bridge's account: the memo is the address the bridge pays
      // out to on another chain, and one that isn't an address there is
      // flagged, as are its fee taking the whole amount and a route it
      // doesn't pay out on now.
      const service = bridgeServiceTransfer({ nodeUrl, to, memo, amount: amountLux });
      // The button says what it does, and how much; to a bridge that pays
      // nothing out of it, that it sends anyway, never that it bridges.
      const nothingArrives = Boolean(service) && (!service.running || !service.recipientOk || service.arrivesLux <= 0n);
      // A route the bridge doesn't pay out on now: nothing goes, fail closed,
      // as Send's Review does; Reject is the answer.
      const paused = Boolean(service) && !service.running;
      const approveText = paused ? `Paused on ${service.chain}` : nothingArrives ? "Send anyway" : `${service ? "Bridge" : "Pay"} ${formatDuskExact(amountLux)} DUSK`;
      // A recipient the network's file blocks: why, at the top, and no Approve.
      const blocked = blockedRecipient(to, chainIdForNode(nodeUrl));
      const stopped = Boolean(blocked) || paused;
      // Paused: no fee of your own to set on a transfer that can't go.
      if (paused) gasEditor.customHidden = true;
      const bar = decisionBar({ approveText, approveDisabled: stopped, getApprovedParams: () => gasEditor.readOverrideGas(gas), sends: true });
      const pay = guardFor(gasEditor, bar, safeBigInt(amountLux, 0n), () => !stopped);
      submitOnGasEnter(gasEditor, bar.approveBtn, { ready: () => !stopped && pay.covered() });
      // A public transfer shows on chain for good: say what, only what
      // applies, and under which name. A shielded one gets no line.
      const visible = `Public: anyone can see the amount, ${memo && !service ? "memo, " : ""}${me} and the recipient.`;
      const amount = { value: formatDuskExact(amountLux), unit: "DUSK" };
      // The recipient in full on the main view unless it's a contact or one
      // of your profiles, which the head names: then under Details. To a
      // bridge, its payout's recipient shows in full in its row, and the
      // bridge's own account, which the tag vouches for, under Details; the
      // head says what arrives once the bridge takes its fee.
      const toRow = () => kv("To", h("code", { class: "ap-address", text: to || "(missing)" }), { stack: true, className: "ap-to-row" });
      const named = !service && Boolean(knownAs(to));
      const head = service
        ? requestHead({
            title: `Bridge to ${service.chain}`,
            amount,
            // Paused, the banner above says it all: no fee taken, nothing arrives.
            sub: paused ? undefined : bridgeServiceLine(service),
            tag: headTag("Known bridge account"),
          })
        : requestHead({ title: "Pay", amount, to: toLine(to) });
      // A paused route, first and calm, as Send's Review says it: nothing goes,
      // nothing is charged; no fee or total to contradict it.
      const offNote = paused ? bridgeServiceWarnings(service).find((w) => w.kind === "off") : null;
      const pausedBanner = offNote
        ? h("div", { class: "callout review-paused ap-paused", role: "status" }, [h("div", { class: "callout-title", text: offNote.title }), h("div", { class: "muted", text: offNote.text })])
        : null;

      show(
        [
          pausedBanner,
          site,
          head,
          blocked ? warning(BLOCKED_TITLE, blocked) : null,
          // What everyone sees, under the amount, before the fee: in view without scrolling.
          shielded ? null : note(visible, "eye", { className: "ap-visible" }),
          ...(service && !paused ? bridgeServiceWarnings(service).map((w) => warning(w.title, w.text)) : []),
          service && !service.recipientOk
            ? warning(`The memo isn't an address on ${service.chain}`, "The bridge pays out to the memo's address. Reject this and check it on the site.")
            : null,
          paused ? null : siteFee,
          paused ? null : gasEditor,
          group([
            kv("From", shielded ? inWallet(h("span", { text: "Your shielded balance" })) : payerLine(rail)),
            service || named ? null : toRow(),
            service
              ? kv(`Recipient on ${service.chain}`, h("code", { class: "ap-address", text: safeText(memo).text || "(none)" }), { stack: true })
              : memo
                ? kv("Memo", safeTextEl(memo), { stack: memo.length > 24 })
                : null,
          ]),
          details("Details", [
            group(
              [
                service
                  ? kv("To", [h("span", { class: "ap-kv-note", text: `The bridge's account for ${service.chain}` }), h("code", { class: "ap-address", text: to })], { stack: true, className: "ap-to-row" })
                  : named
                    ? toRow()
                    : null,
                ...networkRows(),
              ],
              { className: "group--inset" }
            ),
          ]),
        ],
        bar.nodes
      );
      return;
    }

    if (txKind === TX_KIND.CONTRACT_CALL) {
      return renderContractCall({ networkRows, gasEditorFor, guardFor, siteFee, rail, me });
    }

    renderError(`Unknown transaction kind: ${txKind || "(missing kind)"}`);
  }

  async function renderContractCall({ networkRows, gasEditorFor, guardFor, siteFee, rail, me }) {
    const gas = params?.gas ?? null;
    const amountLux = safeBigInt(params?.amount, 0n).toString();
    const depositLux = safeBigInt(params?.deposit, 0n).toString();
    const gasEditor = gasEditorFor(amountLux, [depositLux]);

    const contractIdRaw = params?.contractId;
    let contractIdHex = "";
    try {
      contractIdHex =
        typeof contractIdRaw === "string"
          ? contractIdRaw.startsWith("0x")
            ? contractIdRaw
            : `0x${contractIdRaw}`
          : `0x${bytesToHex(toBytes(contractIdRaw))}`;
    } catch {
      contractIdHex = String(contractIdRaw ?? "");
    }

    // As every Dusk app writes a contract ID: without 0x.
    const contractShown = contractIdText(contractIdHex);

    const fnName = String(params?.fnName ?? "");
    const fnNameTrim = fnName.trim();
    const fnNameLower = fnNameTrim.toLowerCase();

    const argsBytes = callArgs(params);
    const argsOk = Boolean(argsBytes);
    const argsHex = argsOk ? `0x${bytesToHex(argsBytes)}` : "";
    const argsHash = argsOk ? await sha256Hex(argsBytes) : "";
    const callData = argsOk ? argsLine(argsBytes, argsHash) : String(params?.fnArgs ?? "");
    const display = params?.display;
    const sendsLux = safeBigInt(amountLux, 0n) + safeBigInt(depositLux, 0n);

    // The call as a person checks it: the contract and the DUSK it sends,
    // and whom its amount pays when the site names someone.
    const amountTo = String(params?.to ?? "").trim();
    // `contract`: false where a token's row names it already. `inHead`: the
    // head shows the DUSK it sends, so an amount or a deposit alone is said
    // there, and only both are broken down here.
    const callRows = ({ from = false, contract = true, inHead = false } = {}) => {
      const [sendsAmount, sendsDeposit] = [safeBigInt(amountLux, 0n) > 0n, safeBigInt(depositLux, 0n) > 0n];
      const breakdown = !inHead || (sendsAmount && sendsDeposit);
      return group([
        from ? kv("From", payerLine(rail)) : null,
        contract ? kv("Contract", contractValueEl(contractLabel(contractShown, nodeUrl), shortMono(contractShown))) : null,
        sendsAmount && breakdown ? kv("Amount", `${formatDuskExact(amountLux)} DUSK`) : null,
        sendsAmount && amountTo ? kv("Amount to", h("code", { class: "ap-address", text: amountTo }), { stack: true }) : null,
        sendsDeposit && breakdown ? kv("Deposit", `${formatDuskExact(depositLux)} DUSK`) : null,
      ]);
    };
    // Under Details: what the call names in full (`rows`), the network, the
    // function, its arguments' size and hash (the line a site can show to
    // match), the bytes, and the site's words.
    const detailsBlock = (rows = []) =>
      details("Details", [
        group(
          [
            ...rows,
            ...networkRows(),
            kv("Contract ID", mono(contractShown), { stack: true }),
            // The site's name for it, as a memo is shown: what reorders text shows as its code.
            kv("Method", fnName ? safeTextEl(fnName, { mono: true }) : mono("(none)")),
            kv("Call data", mono(callData), { stack: true }),
          ],
          { className: "group--inset" }
        ),
        details("Raw call data", [h("code", { class: "ap-raw", text: argsHex || String(params?.fnArgs ?? "") })]),
        siteDetails(display),
      ]);
    // What everyone sees of a send, as on Send's Review; other calls have no such line.
    const sendVisible = (what) => (rail === "Public" ? note(`Public: anyone can see ${what} and ${me}.`, "eye", { className: "ap-visible" }) : null);
    // Reject and Approve, with the box to type MAX in: an allowance that is or
    // may be unlimited waits for MAX, and any approval for gas that will do.
    // While the token is being read, Approve stays off.
    const maxGatedBar = (gated, approveText, { reading = false, typeMax = "Type MAX to approve" } = {}) => {
      const bar = decisionBar({
        approveText,
        approveDisabled: gated || reading,
        approveTitle: gated && !reading ? "Type MAX to enable approval" : "",
        getApprovedParams: () => gasEditor.readOverrideGas(gas),
        sends: true,
      });
      const ackInput = textInput({
        placeholder: typeMax,
        "aria-label": typeMax,
        onEnter: () => bar.approveBtn.click(),
        oninput: () => pay.draw(),
      });
      const acknowledged = () => !reading && (!gated || String(ackInput.value ?? "").trim().toUpperCase() === "MAX");
      const pay = guardFor(gasEditor, bar, sendsLux, acknowledged);
      submitOnGasEnter(gasEditor, bar.approveBtn, { ready: () => acknowledged() && pay.covered() });
      return { bar, ackInput, pay };
    };

    // A known DuskEVM bridge call: what it does, read from its arguments,
    // above the call and its bytes.
    const bridge = argsOk ? bridgeCallOf(params, { own }) : null;
    if (bridge) {
      const approveText =
        bridge.kind === "deposit"
          ? `Bridge ${formatDuskExact(bridge.amountLux)} DUSK`
          : bridge.kind === "prove"
            ? "Prove withdrawal"
            : `Claim ${withdrawalAmount(bridge.amountWei).value} DUSK`;
      const bar = decisionBar({ approveText, getApprovedParams: () => gasEditor.readOverrideGas(gas), sends: true });
      const pay = guardFor(gasEditor, bar, sendsLux);
      submitOnGasEnter(gasEditor, bar.approveBtn, { ready: () => pay.covered() });
      const summary = requestSummary("send_tx", params, { own });
      let head;
      let decoded;
      if (bridge.kind === "deposit") {
        // Sent as the bridge expects (bridgeCallOf): its deposit is what it
        // bridges. Its recipient shows in full, in its row.
        head = requestHead({
          title: summary.title,
          amount: summary.amount,
          tag: headTag("Known DuskEVM bridge call"),
        });
        decoded = group([
          kv("DuskEVM recipient", h("code", { class: "ap-address", text: bridge.recipient }), { stack: true }),
          kv("Amount", `${formatDuskExact(bridge.amountLux)} DUSK`),
          kv("From", payerLine(rail)),
          bridge.extraDataBytes ? kv("Extra data", `${bridge.extraDataBytes} bytes`) : null,
        ]);
      } else {
        // What it costs leads, then the withdrawal and whom it pays, and the
        // cost follows the fee as Custom fee changes it.
        head = requestHead({
          title: summary.title,
          amount: summary.amount,
          to: headTo(summary.to),
          sub: summary.sub,
          tag: headTag("Known DuskEVM bridge call"),
        });
        const cost = head.querySelector(".ap-amount");
        gasEditor.addEventListener("dusk-gas-fee", (event) => cost.replaceChildren(...amountParts(withdrawalCost(event.detail?.feeLux ?? null))));
        const amount = withdrawalAmount(bridge.amountWei);
        decoded = group([
          kv(
            bridge.recipient.kind === "account" ? "Pays to" : "Pays to contract",
            h("code", { class: "ap-address", text: bridge.recipient.kind === "account" ? bridge.recipient.account : bridge.recipient.contractId }),
            { stack: true }
          ),
          kv("Amount", `${amount.value} ${amount.unit}`),
          kv("Sent from DuskEVM", h("code", { class: "ap-address", text: bridge.from }), { stack: true }),
          bridge.proofSubmitter ? kv("Proved by", h("code", { class: "ap-address", text: bridge.proofSubmitter }), { stack: true }) : null,
        ]);
      }

      show(
        [
          site,
          head,
          decoded,
          siteFee,
          gasEditor,
          callRows(),
          detailsBlock(),
        ],
        bar.nodes
      );
      return;
    }

    const wantsDrc20 = argsOk && DRC20_CALL_NAMES.includes(fnNameLower);
    const wantsDrc721 = argsOk && ["approve", "set_approval_for_all", "transfer_from"].includes(fnNameLower);

    // A token call as the engine reads it with each token driver
    // (drc20Calls.js): the call, `unread` when a driver reads it but not as
    // one the wallet can show, or when the engine couldn't read it, or null.
    const tokenCall = wantsDrc20
      ? await sendResult({ type: "DUSK_UI_DRC20_DECODE_INPUT", fnName: fnNameTrim, fnArgs: argsHex }).catch(() => ({ unread: true }))
      : null;
    const drc20 = tokenCall?.fn ? tokenCall : null;

    let drcKind = drc20 ? "DRC20" : "";
    let decoded = null;

    if (!tokenCall && wantsDrc721) {
      try {
        decoded = await sendResult({ type: "DUSK_UI_DRC721_DECODE_INPUT", fnName: fnNameTrim, fnArgs: argsHex });
        drcKind = "DRC721";
      } catch {
        // ignore
      }
    }

    // Token standards: what the call moves or allows, in the token's units,
    // which only the token's own details say: its name, symbol and decimals.
    // The window shows at once, saying it's reading the token, with Approve
    // off; then the amount in the token's units, or, where the token can't
    // be read, the call's raw units beside its contract, never a figure the
    // wallet scaled for a token it couldn't name.
    if (drc20) {
      const units = drc20.amount;
      const isApprove = drc20.fn === "approve";
      const isIncrease = drc20.fn === "increase_allowance";
      const isTransfer = drc20.fn === "transfer";
      const isMax = (isApprove || isIncrease) && safeBigInt(units, -1n) === MAX_U64;
      // Whom it names: a public account as a payment's recipient; a contract
      // or a shielded address as it is, and which it is.
      const kindOf = (party) => (party.kind === "contract" ? "contract" : party.kind === "shielded" ? "shielded address" : "");
      const partyValue = (party) => [
        kindOf(party) ? h("span", { class: "ap-kv-note", text: `A ${kindOf(party)}` }) : null,
        h("code", { class: "ap-address", text: party.value }),
      ];
      const partyTo = (party) => (kindOf(party) ? plainTo(party.value, "", { evm: false, prefix: `to ${kindOf(party)} ` }) : toLine(party.value));
      // Drawn once: it asks for the recipient's .dusk name.
      const toEl = drc20.to ? partyTo(drc20.to) : null;
      // The spender, who can move the token: in full, its first and last six
      // characters in bold to check, as a look-alike of a shortened ID is
      // cheap to make; a contract the network names (Sozu's pool) by that
      // name and 6…6, its whole ID under Details.
      const spenderLabel = (party) => (party.kind === "contract" ? contractLabel(contractIdText(party.value), nodeUrl) : null);
      const spenderValue = (party) => {
        const label = spenderLabel(party);
        if (label) return contractValueEl(label, shortMono(party.value));
        return [kindOf(party) ? h("span", { class: "ap-kv-note", text: `A ${kindOf(party)}` }) : null, fullAddressEl(party.value, { className: "ap-address" })];
      };
      const title = isApprove
        ? "Allow spending?"
        : isIncrease
          ? "Allow more spending?"
          : drc20.fn === "decrease_allowance"
            ? "Allow less spending?"
            : "Send tokens";
      // The button names what it does and how much, once the token's read.
      const approveText = (token, exact) => {
        if (!token) return isTransfer ? "Approve transfer" : isApprove || isIncrease ? "Approve spending" : "Approve";
        if (isMax) return `Approve all ${token.symbol}`;
        if (isApprove) return `Approve ${exact} ${token.symbol}`;
        if (isIncrease) return `Approve ${exact} ${token.symbol} more`;
        return drc20.fn === "decrease_allowance" ? "Approve" : `Send ${exact} ${token.symbol}`;
      };

      // `token`: undefined while it's read, null when it couldn't be, else
      // its name, symbol and decimals (tokenDetails).
      const drawToken = (token) => {
        const reading = token === undefined;
        // Exact, as an approval shows DUSK: every decimal the token has. The
        // most there is says what it is, its figure under Details.
        const exact = token ? groupThousands(formatTokenUnits(units, token.decimals, { maxFrac: token.decimals })) : "";
        const amount = token ? { value: isMax ? "Unlimited" : exact, unit: token.symbol } : reading ? null : { value: String(units), unit: "units" };
        const { bar, ackInput } = maxGatedBar(isMax, approveText(token, exact), { reading });
        const named = drc20.spender && spenderLabel(drc20.spender);
        // A recipient that's a contact or one of your profiles: named in the head, in full under Details.
        const toNamed = Boolean(drc20.to && knownAs(drc20.to.value));
        show(
          [
            site,
            requestHead({ title, amount, to: toEl, sub: reading ? "Reading the token…" : null }),
            token === null ? note("Couldn't read this token, so the amount is in its raw units.", "alert", { className: "ap-token-unread" }) : null,
            // A transfer names whom it pays; an allowance moves nothing yet.
            drc20.to ? sendVisible("this transfer") : null,
            group([
              kv("From", payerLine(rail)),
              drc20.to && !toNamed ? kv("To", partyValue(drc20.to), { stack: true }) : null,
              drc20.spender ? kv("Spender", spenderValue(drc20.spender), { stack: !named }) : null,
              drc20.owner ? kv("Owner", partyValue(drc20.owner), { stack: true }) : null,
              kv("Token", token ? contractValueEl(token.name ? `${token.name} (${token.symbol})` : token.symbol, shortMono(contractShown)) : shortMono(contractShown)),
            ]),
            isMax && !reading
              ? warning("Unlimited allowance", `The spender can move all your ${token?.symbol ?? "tokens of this contract"}, now and later. Only continue if you trust it.`, [ackInput])
              : null,
            callRows({ contract: false }),
            siteFee,
            gasEditor,
            detailsBlock([
              drc20.to && toNamed ? kv("To", partyValue(drc20.to), { stack: true }) : null,
              named ? kv("Spender ID", mono(contractIdText(drc20.spender.value)), { stack: true }) : null,
              kv("Units", mono(units)),
              isMax && token ? kv("Amount", `${exact} ${token.symbol}`) : null,
            ]),
          ],
          bar.nodes
        );
      };

      drawToken(undefined);
      const meta = await sendResult({ type: "DUSK_UI_DRC20_GET_METADATA", contractId: contractIdHex, driver: drc20.driver }).catch(() => null);
      // The window drew something else meanwhile: the wallet locked, say.
      if (seq !== renderSeq) return;
      // Sozu's stDUSK by the names the wallet gives it, the decimals the token's.
      const own = sozuStDusk(contractShown);
      const token = tokenDetails(meta);
      drawToken(token && own ? { ...token, name: own.name, symbol: own.symbol } : token);
      return;
    }

    const drcMeta = drcKind === "DRC721" ? await sendResult({ type: "DUSK_UI_DRC721_GET_METADATA", contractId: contractIdHex }).catch(() => null) : null;

    if (drcKind === "DRC721" && decoded && typeof decoded === "object") {
      const sym = String(drcMeta?.symbol ?? "").trim() || "NFT";
      const name = String(drcMeta?.name ?? "").trim() || "DRC721";

      const approvedStr = accountEnumToString(decoded?.approved);
      const operatorStr = accountEnumToString(decoded?.operator);
      const fromStr = accountEnumToString(decoded?.from);
      const toStr = accountEnumToString(decoded?.to);
      const tokenIdStr =
        decoded?.token_id != null ? String(decoded.token_id) : decoded?.tokenId != null ? String(decoded.tokenId) : "";

      const isApprove = fnNameLower === "approve";
      const isSetApprovalForAll = fnNameLower === "set_approval_for_all";
      const isTransferFrom = fnNameLower === "transfer_from";
      const approvedBool = Boolean(decoded?.approved);

      const bar = decisionBar({
        approveText: isTransferFrom ? "Send NFT" : "Approve",
        getApprovedParams: () => gasEditor.readOverrideGas(gas),
        sends: true,
      });
      const pay = guardFor(gasEditor, bar, sendsLux);
      submitOnGasEnter(gasEditor, bar.approveBtn, { ready: () => pay.covered() });

      show(
        [
          site,
          requestHead({
            title: isTransferFrom ? "Send an NFT" : isSetApprovalForAll ? "Allow all your NFTs?" : "Allow an NFT?",
            to: isTransferFrom && toStr ? toLine(toStr) : null,
            sub: `${name} (${sym})${tokenIdStr ? ` · #${tokenIdStr}` : ""}`,
          }),
          isTransferFrom ? sendVisible("this transfer") : null,
          group([
            kv("From", payerLine(rail)),
            tokenIdStr ? kv("Token ID", mono(tokenIdStr)) : null,
            isApprove ? kv("Approved", h("code", { class: "ap-address", text: approvedStr || "(missing)" }), { stack: true }) : null,
            isSetApprovalForAll ? kv("Operator", h("code", { class: "ap-address", text: operatorStr || "(missing)" }), { stack: true }) : null,
            isSetApprovalForAll ? kv("Approved for all", approvedBool ? "Yes" : "No") : null,
            isTransferFrom ? kv("Owner", h("code", { class: "ap-address", text: fromStr || "(missing)" }), { stack: true }) : null,
            isTransferFrom ? kv("To", h("code", { class: "ap-address", text: toStr || "(missing)" }), { stack: true }) : null,
            kv("Collection", shortMono(contractShown)),
          ]),
          isSetApprovalForAll && approvedBool
            ? warning("High risk", "This lets the operator move all of your NFTs in this collection.")
            : null,
          callRows(),
          siteFee,
          gasEditor,
          detailsBlock(),
        ],
        bar.nodes
      );
      return;
    }

    // Any other call: the wallet can't read its arguments, so it says so. One
    // to the bridge's contracts that isn't a transfer it knows, such as a
    // withdrawal off the bridge's route, gets a warning, as does a token call
    // a driver reads but not as one the wallet can show. Such a call that sets
    // an allowance may be unlimited, so it waits for MAX.
    const unreadAllowance = Boolean(tokenCall) && ["approve", "increase_allowance"].includes(fnNameLower);
    // A call that only deposits DUSK says so on its button; any other, Approve.
    const depositOnly = safeBigInt(depositLux, 0n) > 0n && safeBigInt(amountLux, 0n) === 0n;
    const { bar, ackInput } = maxGatedBar(unreadAllowance, !unreadAllowance && depositOnly ? `Deposit ${formatDuskExact(depositLux)} DUSK` : "Approve", {
      typeMax: "Type MAX to approve anyway",
    });
    const summary = requestSummary("send_tx", params, { own });
    const bridgeUnchecked = callsBridge({ nodeUrl: params?.nodeUrl, contractId: contractIdHex });
    // One line of what can't be read, and for a token call that may set an
    // allowance, that it may be unlimited, with the box to type MAX in.
    const unchecked = bridgeUnchecked
      ? warning("Can't check this bridge call", "It isn't a transfer the wallet knows for this network. Reject it unless you know why the site sent it.")
      : tokenCall
        ? warning(
            "Can't read this token call",
            `Its amount and accounts can't be shown.${unreadAllowance ? " It may allow unlimited spending." : ""} Reject it unless you know what the site sent.`,
            unreadAllowance ? [ackInput] : []
          )
        : note("Can't read this call's arguments. Check them on the site first.", "alert", { className: "ap-opaque" });
    show(
      [
        site,
        requestHead({
          title: summary.title,
          amount: sendsLux > 0n ? { value: formatDuskExact(sendsLux), unit: "DUSK" } : null,
        }),
        callRows({ from: true, inHead: true }),
        unchecked,
        // A bridge call read as an allowance still waits for MAX.
        unreadAllowance && bridgeUnchecked ? warning("It may allow unlimited spending", "", [ackInput]) : null,
        siteFee,
        gasEditor,
        detailsBlock(),
      ],
      bar.nodes
    );
  }
}

let themeInstalled = false;

export function mountNotification() {
  // The Calm Look, as Settings' Appearance says, following it while open.
  if (!themeInstalled) {
    themeInstalled = true;
    installTheme();
  }
  renderNotification().catch((e) => renderError(e?.message ?? String(e)));
}

let unsubscribeWallet = null;

/**
 * Mounts the approval window on another transport: the standalone web wallet's
 * isolated connect window (web/connect.js), which answers its own requests.
 * The extension's notification.html keeps mounting through mountNotification.
 * @param {{
 *   send: (message: object) => Promise<any>,
 *   subscribe?: (listener: (message: object) => void) => (() => void) | void,
 *   rid: string,
 *   closeWindow?: () => void,
 *   isPopupConnect?: boolean,
 * }} options
 */
export function mountNotificationApp({ send: sendFn, subscribe, rid: requestId, closeWindow: close, isPopupConnect = false } = {}) {
  if (typeof sendFn === "function") sendImpl = sendFn;
  if (typeof close === "function") closeImpl = close;
  rid = String(requestId ?? "");
  popupConnect = Boolean(isPopupConnect);
  approvalLive = false;
  endedSaid = false;
  handingOver = false;
  shownKind = "";
  stopActivityHeartbeat();
  try {
    unsubscribeWallet?.();
  } catch {
    // ignore
  }
  unsubscribeWallet = null;
  if (typeof subscribe === "function") {
    const off = subscribe(onWalletMessage);
    unsubscribeWallet = typeof off === "function" ? off : null;
  }
  mountNotification();
}
