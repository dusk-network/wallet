import { formatDusk, formatDuskExact, groupThousands, safeBigInt } from "../../../shared/amount.js";
import { TX_KIND } from "../../../shared/constants.js";
import { h } from "../../lib/dom.js";
import { assetsSectionsView, ensureAssetsLoaded } from "./assets.js";
import { activityRail, activityView, recentActivitySection } from "./activityView.js";
import { isDesktopShell } from "../../lib/layout.js";
import { activityRows } from "../activity.js";
import { networkForNode } from "../../../shared/nodeNetwork.js";
import { bracketTitle } from "../../components/BracketTitle.js";
import { actionIcon, iconSvg } from "../../components/ActionIcon.js";
import { balance, balancesHidden, shieldedLuxOf } from "../../components/Balance.js";
import { keptSendDraft } from "../../lib/sendDraft.js";
import { shortAddress } from "../../lib/strings.js";
import { contactNameText } from "../../lib/contactNames.js";
import { againDraft, checksMeanwhile, sameSentMeanwhile, sentMeanwhileText, unsentOf, waitingOf, wentOf } from "../../lib/waiting.js";
import { safeTextEl } from "../../components/SafeText.js";
import { ownProfileName } from "../../components/ProfileName.js";
import { NOT_SENT_TEXT } from "../../../shared/waitingSends.js";
import { lastReadText, whenAtText } from "./txRow.js";
import { CANCEL_FAILED_TEXT, NOT_SENT_CHOSEN_TEXT, UNCLEAR_TEXT, WENT_ALREADY_TEXT, appLeaveText, reasonText } from "./sent.js";
import { isTauriRuntime } from "../../../platform/runtime.js";
import { isPhone } from "../../lib/device.js";
import { recoveryLinks } from "../../../web/legacy/recovery.js";

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

// In the wallet's words: what a node says of it is that node's to choose.
const BALANCE_UNREAD = "Couldn't read your balance from this node. Try again in a moment.";
// A balance read before, kept while it can't be read again, as the web wallet says it.
const BALANCE_STALE = "Your balance may be out of date.";
const BALANCE_OFFLINE = "Your balance may be out of date until you're back online.";
const SHIELDED_UNREAD = "Couldn't read your shielded balance from this node. Try again in a moment.";

export function homeView(ov, { state, actions } = {}) {
  const hidden = balancesHidden(ov);
  const hasBalance = Boolean(ov?.balance?.value);
  const pubLux = safeBigInt(ov?.balance?.value, 0n);
  const balFull = hasBalance ? formatDuskExact(pubLux) : "—";
  const balDusk = hasBalance ? formatDusk(pubLux) : "—";

  // Shielded balance
  // If we can't compute it yet (sync in progress), we still show the row
  // and surface progress in the subtitle.
  const shieldedSync = ov?.shieldedSync || null;
  const shieldedError = ov?.shieldedError ? String(ov.shieldedError) : "";
  // Chen's and Lena's: "Shielded · Not synced 0 DUSK" after an import and each
  // cold start, "Shielded · Sync failed 0 DUSK" and "Shielded · can't be read
  // now 0 DUSK" opened with no signal. A 0 that's no reading now is a dash,
  // with what it is, and no total; what notes were kept from before still show.
  const shieldLux = shieldedLuxOf(ov);
  const hasShieldValue = shieldLux !== null;
  // Always show the shielded row for Dusk. If values aren't available yet,
  // we show placeholders + sync state.
  const showShielded = true;
  const shieldFull = hasShieldValue ? formatDuskExact(shieldLux) : "—";
  const shieldDusk = hasShieldValue ? formatDusk(shieldLux) : "—";

  // Total (public + shielded) is only meaningful once shielded value is known.
  const shieldLuxBI = hasShieldValue ? safeBigInt(shieldLux, 0n) : null;

  // When a shielded tx is pending we reserve notes locally to prevent
  // double-spends. That can make the *available* shielded balance drop to 0
  // until the change note is discovered. We keep the hero/asset amount based
  // on the total (value), and show a small "Pending" hint when applicable.
  const shieldSpendLux = ov?.shieldedBalance?.spendable;
  const hasShieldSpendable = shieldSpendLux !== undefined && shieldSpendLux !== null;
  const shieldSpendBI = hasShieldSpendable ? safeBigInt(shieldSpendLux, 0n) : null;
  const reservedLux =
    typeof shieldLuxBI === "bigint" && typeof shieldSpendBI === "bigint"
      ? shieldLuxBI > shieldSpendBI
        ? shieldLuxBI - shieldSpendBI
        : 0n
      : 0n;
  // What's staked, natively and with Sozu, read with the public balance: the
  // total counts it, and is the total only once it's read.
  const stakedLux = /^\d+$/.test(String(ov?.staked?.lux ?? "")) ? BigInt(ov.staked.lux) : null;
  const hasTotal = hasBalance && typeof shieldLuxBI === "bigint";
  const totalLux = hasTotal ? pubLux + shieldLuxBI + (stakedLux ?? 0n) : null;
  const totalFull = hasTotal ? formatDuskExact(totalLux) : null;
  const totalDusk = hasTotal ? formatDusk(totalLux) : null;

  // Shielded status suffix shown in Assets breakdown.
  // We only show a suffix when *not* fully healthy, to avoid "Shielded • Shielded".
  let shieldStatus = null;
  let shieldStatusTitle = shieldedError || shieldedSync?.lastError ? SHIELDED_UNREAD : undefined;
  // No network, or a node that doesn't answer: it can't be read now, which isn't a failure.
  const offlineNow = globalThis.navigator?.onLine === false || ov?.networkStatus?.nodeStatus === "offline";
  if (shieldedSync?.state === "idle") {
    const n = Number(shieldedSync?.notes ?? 0);
    if (n <= 0) shieldStatus = offlineNow ? "can't be read now" : "reading…";
  } else if (shieldedSync?.state === "syncing") {
    const p = Number(shieldedSync.progress ?? 0);
    const pct = Math.max(0, Math.min(100, Math.round(p * 100)));
    // Avoid the UX trap where we show a hard "0%" for a long time.
    // If progress is >0 but rounds to 0, display "<1%" instead.
    shieldStatus = pct === 0 && p > 0 ? "Syncing <1%" : `Syncing ${pct}%`;
  } else if (shieldedSync?.state === "error") {
    shieldStatus = offlineNow ? "can't be read now" : "Sync failed";
    if (offlineNow) shieldStatusTitle = undefined;
  }

  // One read before stays, under the balance's own line: it isn't unavailable.
  if (shieldedError && shieldedSync?.state !== "syncing" && !ov?.shieldedStale) {
    shieldStatus = offlineNow ? "can't be read now" : "Unavailable";
  }
  // A dash says why there's no amount.
  if (!hasShieldValue && !shieldStatus) shieldStatus = offlineNow ? "can't be read now" : shieldedError ? "Unavailable" : "reading…";

  // If everything is synced and error-free but we have locally reserved notes,
  // show a small hint.
  if (!shieldStatus && reservedLux > 0n) {
    shieldStatus = "Pending";
    shieldStatusTitle = hidden ? undefined : `Reserved ${formatDusk(reservedLux)} DUSK`;
  }

  // Home hero shows the total once shielded is available.
  const heroAmt = hasTotal ? totalDusk : balDusk;
  const heroAmtTitle = hasTotal ? totalFull : balFull;
  // One rule on every surface: the total only once all three parts are read.
  const heroLabel = heroLabelOf({ publicKnown: hasBalance, shieldedKnown: typeof shieldLuxBI === "bigint", stakedKnown: stakedLux !== null });

  // Refresh, moved here from the header, sits with the balance it reloads.
  const refreshBtn = h("button", {
    class: "balance-refresh",
    type: "button",
    html: iconSvg("refresh"),
    title: "Refresh",
    "aria-label": "Refresh",
    onclick: () => actions?.refresh?.()?.catch?.(() => {}),
  });
  // Hide balances: every balance shows as •••• until it's pressed again. It's
  // named for what pressing it does: Show balances while they're hidden.
  const eyeLabel = hidden ? "Show balances" : "Hide balances";
  const eyeBtn = h("button", {
    class: "balance-eye",
    type: "button",
    html: iconSvg(hidden ? "eye-off" : "eye"),
    title: eyeLabel,
    "aria-label": eyeLabel,
    onclick: async () => {
      // At once and for the rest of this popup, then saved for the next one.
      state.hideBalances = !hidden;
      if (state.overview) state.overview.hideBalances = !hidden;
      // The page redraws, the eye with it: the focus stays on the eye.
      actions
        ?.render?.()
        ?.then?.(() => document.querySelector("button.balance-eye")?.focus?.())
        ?.catch?.(() => {});
      try {
        const res = await actions?.send?.({ type: "DUSK_UI_SET_HIDE_BALANCES", hideBalances: !hidden });
        if (res?.error) throw new Error(res.error.message);
      } catch (e) {
        actions?.showToast?.(e?.message || "Couldn't save Hide balances.", 2500);
      }
    },
  });
  // "Total balance", then the eye and Refresh.
  const balanceLabel = h("div", { class: "balance-label" }, [
    h("span", { class: "balance-label__text", text: heroLabel }),
    eyeBtn,
    refreshBtn,
  ]);

  // "Public 1,484.92 DUSK · Shielded 0 DUSK · Staked 1.79 DUSK" under the total.
  // Hidden, each is "•••• DUSK" alike, read or not.
  const unit = (amount) => (amount === "—" && !hidden ? null : " DUSK");
  // A figure on one line; its unit may go under it in a narrow column.
  const figure = (amount) => h("span", { class: "balance-split-num" }, [balance(hidden, amount)]);
  // The shielded balance's state, its own line under the label, which stays
  // "Shielded": in place of a figure where there's none to show ("Reading…"),
  // else under it ("Syncing 40%", "Pending").
  const shieldShown = hidden || shieldDusk !== "—";
  const shieldSays = shieldStatus ? `${shieldStatus[0].toUpperCase()}${shieldStatus.slice(1)}` : "";
  const balanceSplit = h("div", { class: "balance-split" }, [
    h("div", { class: "balance-split-item", title: "Visible on chain" }, [
      h("span", { class: "balance-split-label", text: "Public" }),
      h("span", { class: "balance-split-value", title: hidden ? undefined : groupThousands(balFull) }, [
        figure(balDusk),
        unit(balDusk),
      ].filter(Boolean)),
    ]),
    showShielded
      ? h("div", { class: "balance-split-item", title: "Hidden on chain" }, [
          h("span", {
            class: "balance-split-label",
            text: "Shielded",
            title: shieldStatusTitle,
          }),
          shieldShown
            ? h("span", { class: "balance-split-value", title: hidden ? undefined : groupThousands(shieldFull) }, [
                figure(shieldDusk),
                unit(shieldDusk),
              ].filter(Boolean))
            : null,
          shieldSays ? h("span", { class: shieldShown ? "balance-split-status" : "balance-split-status is-alone", text: shieldSays, title: shieldStatusTitle }) : null,
        ].filter(Boolean))
      : null,
    // Staked natively and with Sozu, which the total counts.
    stakedLux !== null && stakedLux > 0n
      ? h("div", { class: "balance-split-item", title: "Native & Sozu staking" }, [
          h("span", { class: "balance-split-label", text: "Staked" }),
          h("span", { class: "balance-split-value", title: hidden ? undefined : groupThousands(formatDuskExact(stakedLux)) }, [
            figure(formatDusk(stakedLux)),
            " DUSK",
          ]),
        ])
      : null,
  ].filter(Boolean));

  const actionBtn = (label, icon, onClick) =>
    h(
      "button",
      {
        class: "action-btn",
        onclick: onClick,
      },
      [
        actionIcon(icon),
        h("div", { class: "action-btn-label", text: label }),
      ]
    );

  const actionBar = h("div", { class: "action-bar" }, [
    actionBtn("Send", "send", () => {
      state.route = "send";
      // What was typed before, left with Back: there again.
      state.draft = keptSendDraft(ov);
      actions?.render?.().catch(() => {});
    }),
    actionBtn("Receive", "receive", () => {
      state.route = "receive";
      actions?.render?.().catch(() => {});
    }),
    actionBtn("Shield", "shield", () => {
      state.route = "convert";
      state.draft = { kind: TX_KIND.SHIELD, amountDusk: "", amountLux: "" };
      actions?.render?.().catch(() => {});
    }),
    actionBtn("Stake", "stake", () => {
      state.route = "stake";
      // Staking opens on its overview.
      if (state.staking) state.staking.screen = "overview";
      actions?.render?.().catch(() => {});
    }),
  ]);

  const dashboardTopbar = h("div", { class: "dashboard-topbar" }, [
    bracketTitle({ class: "dashboard-title", text: "Dashboard" }),
    h("div", { class: "dashboard-top-actions" }, [
      h("button", {
        class: "btn-outline dashboard-top-action",
        text: "Receive",
        onclick: () => {
          state.route = "receive";
          actions?.render?.().catch(() => {});
        },
      }),
      h("button", {
        class: "btn-primary dashboard-top-action",
        text: "Send",
        onclick: () => {
          state.route = "send";
          state.draft = keptSendDraft(ov);
          actions?.render?.().catch(() => {});
        },
      }),
    ]),
  ]);

  // The balance sits on the page, the amount large with a muted unit; the
  // round actions follow it.
  const heroText = heroAmt;
  const hero = h("div", { class: "home-balance home-hero" }, [
    balanceLabel,
    h(
      "div",
      {
        class: !hidden && heroText.length > 11 ? "balance-amount is-long" : "balance-amount",
        title: hidden ? undefined : groupThousands(heroAmtTitle),
      },
      [balance(hidden, heroText), heroAmt === "—" ? null : h("span", { class: "balance-unit", text: " DUSK" })].filter(Boolean)
    ),
    balanceSplit,
    staleNote(ov, hasBalance),
  ].filter(Boolean));

  // Activity: the newest rows, the full list behind See all.
  if (state?.route === "activity") return activityView(ov, { state, actions });

  // A wallet with nothing in it yet: how to get DUSK, in place of empty
  // Tokens and NFTs. Both balances must be known: shielded DUSK still
  // syncing isn't nothing. So must its watched tokens and NFTs, read for it
  // too: one it holds shows in their place, and while they're read, or where
  // they can't be, Tokens and NFTs says so.
  const assets = ensureAssetsLoaded(ov, { state, actions });
  const empty =
    hasBalance &&
    pubLux === 0n &&
    shieldLuxBI === 0n &&
    !stakedLux &&
    shieldedSync?.state !== "syncing" &&
    !activityRows(ov, state).length &&
    Boolean(assets?.loaded) &&
    !assets.error &&
    !(assets.tokens?.length || assets.nfts?.length);
  const getStarted = empty ? getStartedSection(ov, { state, actions }) : null;

  // A desktop's Home (the web wallet's dashboard): the total, its parts and
  // the actions on the page, with the activity in a rail beside it.
  if (isDesktopShell()) {
    return homeDesk(ov, {
      state,
      actions,
      hidden,
      label: h("div", { class: "balance-label" }, [h("span", { class: "balance-label__text", text: heroLabel }), eyeBtn, refreshBtn]),
      total: { text: heroAmt, exact: heroAmtTitle },
      parts: { publicLux: hasBalance ? pubLux : null, shieldedLux: shieldLuxBI, stakedLux, staked: ov?.staked ?? null },
      shieldStatus,
      shieldStatusTitle,
      stale: staleNote(ov, hasBalance),
      waiting: waitingSection(ov, { state, actions }),
      sections: getStarted ? [getStarted] : assetsSectionsView(ov, { state, actions }),
    });
  }

  // Full mode should feel like an app dashboard, while popup remains a compact
  // single-column wallet. CSS handles the responsive collapse.
  return [
    h("div", { class: "wallet-dashboard" }, [
      h("h1", { class: "sr-only", text: "Dusk Wallet" }),
      dashboardTopbar,
      hero,
      h("div", { class: "dashboard-actions" }, [
        bracketTitle({ class: "dashboard-section-label", text: "Actions" }),
        actionBar,
      ]),
      // Payments from Send waiting for the network, and those that weren't sent.
      ...(IS_WEB_BUILD ? recoveryLinks(ov, hidden, { state, actions }) : []),
      waitingSection(ov, { state, actions }),
      // Activity first, then the assets, as on a bank app's home.
      recentActivitySection(ov, { state, actions }),
      ...(getStarted ? [getStarted] : assetsSectionsView(ov, { state, actions })),
    ]),
  ];
}

/**
 * What Home's large amount is: "Total balance" only once public, shielded
 * and staked are all read; "Public and shielded" while the stake isn't;
 * "Public balance" while the shielded balance isn't. Never a total that
 * leaves a part out.
 * @param {{ publicKnown: boolean, shieldedKnown: boolean, stakedKnown: boolean }} known
 */
export function heroLabelOf({ publicKnown, shieldedKnown, stakedKnown }) {
  if (!publicKnown || !shieldedKnown) return "Public balance";
  return stakedKnown ? "Total balance" : "Public and shielded";
}

// "1,484.92" or "—" while it isn't read; hidden with the balances.
const duskOf = (hidden, lux) => (lux === null || lux === undefined ? "—" : balance(hidden, formatDusk(lux)));
const exactOf = (hidden, lux) => (hidden || lux === null || lux === undefined ? undefined : groupThousands(formatDuskExact(lux)));

/**
 * The total's parts as a bar, each as wide as its share: public, shielded and
 * staked, in three shades. Nothing to share out, or balances hidden: the bare track.
 * @returns {HTMLElement}
 */
export function balanceBar({ publicLux, shieldedLux, stakedLux }, { hidden = false } = {}) {
  const parts = [
    ["public", "Public", publicLux],
    ["shielded", "Shielded", shieldedLux],
    ["staked", "Staked", stakedLux],
  ].map(([id, name, lux]) => [id, name, typeof lux === "bigint" && lux > 0n ? lux : 0n]);
  const sum = parts.reduce((acc, [, , lux]) => acc + lux, 0n);
  const shares = sum > 0n && !hidden ? parts.map(([id, name, lux]) => [id, name, Number((lux * 10000n) / sum) / 100]).filter(([, , pct]) => pct > 0) : [];
  const said = shares.length ? shares.map(([, name, pct]) => `${name} ${pct < 1 ? "under 1" : Math.round(pct)}%`).join(", ") : "Nothing to share out";
  return h(
    "div",
    { class: "balance-bar", role: "img", "aria-label": hidden ? "Balances hidden" : said },
    shares.map(([id, , pct]) => h("span", { class: `balance-bar__seg balance-bar__seg--${id}`, style: `flex-grow: ${pct};` }))
  );
}

function homeDesk(ov, { state, actions, hidden, label, total, parts, shieldStatus, shieldStatusTitle, stale, waiting, sections }) {
  const go = (route, setup) => () => {
    state.route = route;
    setup?.();
    actions?.render?.()?.catch?.(() => {});
  };
  const pill = (text, icon, onclick, primary = false) =>
    h("button", { class: primary ? "btn-primary home-pill" : "btn-outline home-pill", type: "button", "data-action": icon, onclick }, [
      h("span", { class: "btn-ico", "aria-hidden": "true", html: iconSvg(icon) }),
      h("span", { text }),
    ]);
  const homeActions = h("div", { class: "home-actions", role: "group", "aria-label": "Actions" }, [
    pill("Send", "send", go("send", () => (state.draft = keptSendDraft(ov))), true),
    pill("Receive", "receive", go("receive")),
    pill("Shield", "shield", go("convert", () => (state.draft = { kind: TX_KIND.SHIELD, amountDusk: "", amountLux: "" }))),
    pill("Stake", "stake", go("stake", () => state.staking && (state.staking.screen = "overview"))),
  ]);

  const legend = h("ul", { class: "balance-legend", "aria-label": "Parts of the total" }, [
    ["public", "Public", parts.publicLux],
    ["shielded", "Shielded", parts.shieldedLux],
    ["staked", "Staked", parts.stakedLux],
  ].map(([id, name, lux]) =>
    h("li", { class: `balance-legend__item balance-legend__item--${id}` }, [
      h("span", { class: "balance-legend__swatch", "aria-hidden": "true" }),
      h("span", { class: "balance-legend__name", text: name }),
      h("span", { class: "balance-legend__value", title: exactOf(hidden, lux) }, [duskOf(hidden, lux), lux === null || lux === undefined ? "" : " DUSK"]),
    ])
  ));

  const hero = h("section", { class: "home-hero-desk", "aria-label": "Balance" }, [
    label,
    h("div", { class: "balance-amount", title: hidden || total.exact === "—" ? undefined : groupThousands(total.exact) }, [
      balance(hidden, total.text),
      total.text === "—" ? null : h("span", { class: "balance-unit", text: " DUSK" }),
    ].filter(Boolean)),
    balanceBar(parts, { hidden }),
    legend,
    stale,
  ].filter(Boolean));

  // What each balance is for, as the web wallet's Home says it.
  const card = (id, title, lux, text, extra = [], status = "") =>
    h("section", { class: `home-card home-card--${id}`, "aria-labelledby": `home-card-${id}` }, [
      h("h2", { class: "home-card__label", id: `home-card-${id}` }, [
        h("span", { class: "balance-legend__swatch", "aria-hidden": "true" }),
        title,
        status ? h("span", { class: "home-card__status", title: shieldStatusTitle, text: ` · ${status}` }) : null,
      ].filter(Boolean)),
      h("div", { class: "home-card__amount", title: exactOf(hidden, lux) }, [duskOf(hidden, lux), lux === null || lux === undefined ? null : h("span", { class: "balance-unit", text: " DUSK" })].filter(Boolean)),
      h("p", { class: "home-card__text", text }),
      ...extra,
    ]);
  const native = /^\d+$/.test(String(parts.staked?.native ?? "")) ? BigInt(parts.staked.native) : null;
  const sozu = /^\d+$/.test(String(parts.staked?.sozu ?? "")) ? BigInt(parts.staked.sozu) : null;
  const split =
    native !== null && sozu !== null && (native > 0n || sozu > 0n)
      ? h("p", { class: "home-card__split" }, ["Native ", duskOf(hidden, native), " · Sozu ", duskOf(hidden, sozu)])
      : null;
  const cards = h("div", { class: "home-cards" }, [
    card("public", "Public", parts.publicLux, "Visible on chain. Staking and the bridge use this balance."),
    card("shielded", "Shielded", parts.shieldedLux, "Amounts and accounts stay hidden on chain.", [], shieldStatus || ""),
    card("staked", "Staking", parts.stakedLux, "Liquid staking through Sozu, a third party.", [
      split,
      h(
        "button",
        { class: "text-btn chain-link home-card__open", type: "button", onclick: go("stake", () => state.staking && (state.staking.screen = "overview")) },
        [h("span", { text: "Open staking" }), h("span", { class: "btn-ico", "aria-hidden": "true", html: iconSvg("chev-r") })]
      ),
    ].filter(Boolean)),
  ]);

  const rail = activityRail(ov, { state, actions });
  return [
    h("div", { class: rail.classList.contains("is-folded") ? "home-desk is-folded" : "home-desk" }, [
      h("div", { class: "home-main" }, [h("h1", { class: "sr-only", text: "Dusk Wallet" }), hero, homeActions, ...(IS_WEB_BUILD ? recoveryLinks(ov, hidden, { state, actions }) : []), waiting, cards, ...sections].filter(Boolean)),
      rail,
    ]),
  ];
}

/**
 * What's said under the balances where they may be out of date, with when
 * they were read last (Lena's wish, the sixth round): offline, as the browser
 * says at once; read before and kept while the node can't give it or doesn't
 * answer, as after opening with no signal; or the parts the node couldn't
 * give now, by name; or not read at all.
 * @returns {HTMLElement | null}
 */
function staleNote(ov, hasBalance) {
  const read = lastReadText(ov?.balanceReadAt);
  const note = (text) => h("div", { class: "muted balance-stale", role: "status", text });
  if (globalThis.navigator?.onLine === false) return note(`${BALANCE_OFFLINE}${read}`);
  if (ov?.balanceStale || (hasBalance && ov?.networkStatus?.nodeStatus === "offline")) return note(`${BALANCE_STALE}${read}`);
  const parts = [ov?.shieldedStale && ["shielded balance", ov.shieldedReadAt], ov?.stakeStale && ["stake", ov.stakeReadAt]].filter(Boolean);
  if (parts.length) return note(`Your ${parts.map(([name]) => name).join(" and ")} couldn't be read just now, so ${parts.length > 1 ? "they" : "it"} may be out of date.${lastReadText(...parts.map(([, at]) => at))}`);
  return ov?.balanceError ? h("div", { class: "muted", text: BALANCE_UNREAD }) : null;
}

/**
 * The payments from Send that wait for the network, each with what it pays,
 * to whom, its memo and when it was made, to tell them apart, and Don't send;
 * those that went out after they waited, as Confirming till the network has
 * run them; and
 * those that stopped waiting without going out, said plainly, with Send it
 * now, which takes it straight to Review, and Don't send. None goes out by
 * itself once it's said not sent, and each is said until it's sent again and
 * handed over, or Don't send drops it.
 * @returns {HTMLElement | null}
 */
function waitingSection(ov, { state, actions } = {}) {
  const waiting = waitingOf(ov);
  const unsent = unsentOf(ov);
  const went = wentOf(ov);
  if (!waiting.length && !unsent.length && !went.length) return null;
  const hidden = balancesHidden(ov);
  const contacts = Array.isArray(state?.addressBook?.items) ? state.addressBook.items : [];
  // To whom: a contact's name, your own profile's, the .dusk name it was sent to, or the address.
  const toText = (send) => {
    const key = String(send.to ?? "").toLowerCase();
    const contact = contactNameText(contacts.find((c) => String(c?.address ?? "").toLowerCase() === key)?.name);
    const own = ownProfileName(ov, send.to);
    return contact || (own ? `your ${own}` : "") || String(send.toName ?? "") || shortAddress(String(send.to ?? ""));
  };
  // "0.01 DUSK to Lucas", its amount hidden with the balances.
  const what = (send) => [balance(hidden, formatDuskExact(send.lux)), ` DUSK to ${toText(send)}`];
  // Its memo and when it was made: "“Hors ligne un” · made at 02:34".
  const madeLine = (send) =>
    h("div", { class: "muted home-waiting__made" }, [
      ...(String(send.memo ?? "").trim() ? ["“", safeTextEl(send.memo), "” · "] : []),
      `made ${whenAtText(Number(send.at) || Date.now())}`,
    ]);
  const refresh = () => {
    state.needsRefresh = true;
    actions?.render?.({ forceRefresh: true })?.catch?.(() => {});
  };
  const button = (text, onclick, className = "btn-outline", { disabled = false } = {}) =>
    h("button", {
      class: `${className} home-waiting__btn`,
      type: "button",
      text,
      disabled,
      onclick: async (event) => {
        if (event?.currentTarget) event.currentTarget.disabled = true;
        await onclick();
      },
    });

  // One state at a time (Chen's, Lena's: "Not sent yet … It's being sent.
  // Cancel" as it went out): Waiting while it waits for the network, Sending
  // while it goes out; gone out, Activity has it as this card goes (the
  // wallet keeps it as sent before it leaves this list). One handed over
  // without a clear answer may have gone out: it's looked up, and has no
  // Don't send. In the app on a phone, one waiting goes out only while the
  // app's open, which it says. "Goes out once the network answers." is kept
  // on purpose: it moves money later without another press.
  const sending = (send) => !send.waits && !send.checks;
  const waitingNote = (send) =>
    send.unclear && send.checks
      ? "It may have gone out already; checking once the network answers."
      : send.unclear && send.waits
        ? UNCLEAR_TEXT
        : send.waits
          ? isTauriRuntime() && isPhone()
            ? `Goes out once the network answers. ${appLeaveText(ov)}`
            : "Goes out once the network answers."
          : "";
  const titleOf = (send) => (sending(send) ? "Sending: " : send.unclear ? "Not confirmed: " : "Waiting: ");
  // Called off, in plain words and no colour: the person chose it (Chen's:
  // a red Send failed for Don't send).
  const cancelled = (res) =>
    actions?.showToast?.(res?.result?.cancelled ? NOT_SENT_CHOSEN_TEXT : res?.error ? CANCEL_FAILED_TEXT : WENT_ALREADY_TEXT);
  // Its account sent something else while it waited (Chen's: one waiting on
  // her first phone went out after she'd paid the same from her second): it
  // goes only on Send it too, which opens its Review, as Send it now does,
  // never paying at once (Chen's: it paid twice before she'd looked). What
  // the account sent is named from the chain, and where it's this same
  // payment, Don't send leads.
  const meanwhile = (send) => sentMeanwhileText(send, { toText: (address) => toText({ to: address }), whenText: whenAtText, hidden });
  const sendItToo = (send) => () => {
    state.draft = againDraft(send, ov);
    state.route = "confirm";
    actions?.render?.()?.catch?.(() => {});
  };
  // While what it sent is read, it says so, its answers off (Chen's,
  // Marek's: "something else", Send it too live, before it named this same
  // payment).
  const heldBox = (send) =>
    h("div", { class: "callout warn home-waiting home-waiting--held", role: "status" }, [
      h("div", { class: "callout-title" }, ["Held: ", ...what(send)]),
      madeLine(send),
      h("p", { class: "muted home-waiting__note", text: meanwhile(send) }),
      h("div", { class: "home-waiting__actions" }, [
        button("Send it too", sendItToo(send), sameSentMeanwhile(send) ? "btn-outline" : "btn-primary", { disabled: checksMeanwhile(send) }),
        button(
          "Don't send",
          async () => {
            cancelled(await Promise.resolve(actions?.send?.({ type: "DUSK_UI_CANCEL_SEND", sendId: send.sendId })).catch(() => null));
            refresh();
          },
          sameSentMeanwhile(send) ? "btn-primary" : "btn-outline",
          { disabled: checksMeanwhile(send) }
        ),
      ]),
    ]);
  const waitingBox = (send) =>
    send.held ? heldBox(send) : h("div", { class: "callout home-waiting", role: "status" }, [
      h("div", { class: "callout-title" }, [titleOf(send), ...what(send)]),
      madeLine(send),
      waitingNote(send) ? h("p", { class: "muted home-waiting__note", text: waitingNote(send) }) : null,
      send.unclear ? null : h("div", { class: "home-waiting__actions" }, [
        button("Don't send", async () => {
          cancelled(await Promise.resolve(actions?.send?.({ type: "DUSK_UI_CANCEL_SEND", sendId: send.sendId })).catch(() => null));
          refresh();
        }),
      ]),
    ].filter(Boolean));

  const unsentBox = (send) =>
    h("div", { class: "callout warn home-waiting home-waiting--unsent", role: "status" }, [
      h("div", { class: "callout-title" }, ["Not sent: ", ...what(send)]),
      madeLine(send),
      h("p", {
        class: "muted home-waiting__note",
        text: send.held ? meanwhile(send) : NOT_SENT_TEXT[send.ended] ?? [reasonText(send.error), "No fee charged."].filter(Boolean).join(" "),
      }),
      h("div", { class: "home-waiting__actions" }, [
        // Straight to Review, with what it pays: sent from there in its
        // place, which it keeps till the payment's handed over. One held as
        // its account sent something else, as it was held: Send it too.
        button(
          send.held ? "Send it too" : "Send it now",
          sendItToo(send),
          // Its account sent this same payment meanwhile: Don't send leads.
          send.held && sameSentMeanwhile(send) ? "btn-outline" : "btn-primary"
        ),
        button(
          "Don't send",
          async () => {
            const res = await Promise.resolve(actions?.send?.({ type: "DUSK_UI_DROP_UNSENT", sendId: send.sendId })).catch(() => null);
            if (res?.result?.dropped) actions?.showToast?.(NOT_SENT_CHOSEN_TEXT);
            refresh();
          },
          send.held && sameSentMeanwhile(send) ? "btn-primary" : "btn-outline"
        ),
      ]),
    ]);

  // Gone out after it waited: Confirming, till the network has run it and the
  // balance is read since (Lena's: no card, no payment and the old balance for
  // 20 s as it went).
  const wentBox = (send) =>
    h("div", { class: "callout home-waiting home-waiting--went", role: "status" }, [h("div", { class: "callout-title" }, ["Confirming: ", ...what(send)]), madeLine(send)]);

  return h("div", { class: "home-waiting-list" }, [...waiting.map(waitingBox), ...went.map(wentBox), ...unsent.map(unsentBox)]);
}

/**
 * How to get DUSK, for a wallet with nothing in it yet: Receive, and where
 * DUSK comes from.
 * @returns {HTMLElement}
 */
function getStartedSection(ov, { state, actions } = {}) {
  const testnet = networkForNode(String(ov?.nodeUrl ?? ""))?.name === "testnet";
  return h("section", { class: "box home-get-started" }, [
    bracketTitle({ text: "Get your first DUSK" }),
    h("div", { class: "group get-started-card" }, [
      h("p", {
        text: testnet ? "Ask someone for test DUSK: they send it to your account." : "Get DUSK from an exchange or a friend: they send it to your account.",
      }),
      h("button", {
        class: "btn-primary",
        type: "button",
        text: "Receive",
        onclick: () => {
          state.route = "receive";
          actions?.render?.()?.catch?.(() => {});
        },
      }),
    ]),
  ]);
}
