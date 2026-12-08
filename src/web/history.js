// Unified standalone web URL & browser history controller.
// Replaces systemBack.js on __DUSK_TARGET__ === "web" so there is a single owner
// of pushState / replaceState / popstate with zero dual-listener fighting.
//
// History entries store ONLY { duskWeb: 1, index, route, flowId, depth } — never
// secrets, mnemonics, passwords, or Send drafts.

import {
  isWebPublicRoute,
  normalizeBasePath,
  pathnameForWebRoute,
  publicParentRouteOf,
  titleForWebScreen,
} from "./routes.js";

const HISTORY_VERSION = 1;
const CONFIRM_ROUTES = /*#__PURE__*/ new Set([
  "confirm",
  "convert_confirm",
  "stake_confirm",
  "sozu_confirm",
  "asset_token_confirm",
]);

function makeLoadPrefix() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID().slice(0, 8);
    }
  } catch {
    // fallback
  }
  return Math.random().toString(16).slice(2, 10);
}

function isWebState(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    value.duskWeb === HISTORY_VERSION &&
    Number.isInteger(value.index) &&
    value.index >= 0 &&
    typeof value.route === "string"
  );
}

/**
 * Install the standalone web URL/history controller.
 * Implements the `{ sync(), stepIn() }` interface expected by popup/app.js.
 *
 * @param {object} opts
 * @param {string} [opts.base] - Normalized deploy base path (e.g. "/" or "/wallet/")
 * @param {() => {
 *   route: string,
 *   hasVault: boolean,
 *   isUnlocked: boolean,
 *   context: any,
 *   waitingLink: boolean,
 *   txDetailFrom?: string | null,
 *   sentDoneRoute?: string | null,
 *   contactsMode?: string | null,
 *   overlayCount: number,
 *   menuOpen: boolean,
 *   screenKey: string,
 * }} opts.getScreen
 * @param {() => (null | (() => void))} opts.backStep
 * @param {() => boolean} [opts.asks]
 * @param {(route: string) => void} opts.onNavigate
 * @param {Window} [opts.win]
 * @returns {{ sync: () => void, stepIn: () => void, destroy: () => void }}
 */
export function installWebHistory({
  base = "/",
  getScreen,
  backStep,
  asks = () => false,
  onNavigate,
  win = globalThis.window,
}) {
  const history = win?.history;
  const loc = win?.location;
  const doc = win?.document ?? globalThis.document;
  if (typeof history?.pushState !== "function" || !loc) {
    return { sync() {}, stepIn() {}, destroy() {} };
  }

  const normBase = normalizeBasePath(base);
  // Random per-page-load prefix guarantees pre-reload history flowIds can never collide
  // with newly issued flowIds after a reload.
  const loadPrefix = makeLoadPrefix();

  // Monotonic index for this tab's session history entries.
  let currentIndex = isWebState(history.state) ? history.state.index : 0;
  let currentEntry = isWebState(history.state)
    ? { ...history.state }
    : { duskWeb: HISTORY_VERSION, index: currentIndex, route: "", flowId: null, depth: 0 };

  // In-memory registry of currently alive ephemeral sub-flows (`flowId -> { route, context, key, guard? }`)
  // and the active stack of pushed/current sub-flows above the current public route.
  // Any history entry referencing a flowId absent here (after reload, lock, reset, payment, or leaving)
  // is dead and will never be restored by browser Forward/Back.
  let nextFlowSeq = 1;
  const liveFlows = new Map();
  const flowStack = [];
  const nextFlowId = () => `f-${loadPrefix}-${nextFlowSeq++}`;

  let lastContext = null;
  let lastRoute = "";
  let lastScreenKey = "";
  let lastOverlayCount = 0;
  let lastMenuOpen = false;
  // Top-level public route sitting underneath the currently pushed sub-flow stack
  // (e.g. "home" when opening Add wallet from the header menu on Home).
  let flowBaseRoute = currentEntry.depth === 0 ? currentEntry.route : "";

  // User-interaction tracking: retain transient gesture window (5s, matching browser
  // userActivation) across async `render({ forceRefresh: true })` awaits, and consume
  // it on push or popstate so background/timer redraws never push history entries.
  const INTERACTION_WINDOW_MS = 5_000;
  let lastInteractionAt = 0;
  let afterPop = false;
  let handlingPop = false;
  let suppressPopTarget = null;
  let suppressTimer = null;
  let pendingSyncAfterSuppress = false;
  let preservePressingAfterSuppress = false;
  let interactSyncTimer = null;
  // Active multi-entry Back unwind target when jumping across multiple live sub-flow steps
  // (e.g. Check phrase -> Recovery phrase -> Add wallet via history.go(-2)).
  let unwindTarget = null;
  let syncedDuringStep = false;
  let steppingBack = false;
  // Set when a guarded Back (`asks()`) opened a confirmation dialog: if the user clicks
  // "Leave" / "Go back", the resulting transition replaces (or steps back) instead of
  // pushing a duplicate entry onto the stack.
  let pendingGuardLeave = false;

  function clearSuppress() {
    suppressPopTarget = null;
    pendingSyncAfterSuppress = false;
    preservePressingAfterSuppress = false;
    if (suppressTimer) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  }

  function popBack(steps, nextEntry, { thenSync = false, preservePressing = false } = {}) {
    if (steps <= 0 || currentIndex < steps) return false;
    const targetIdx = currentIndex - steps;
    clearSuppress();
    suppressPopTarget = targetIdx;
    pendingSyncAfterSuppress = thenSync;
    preservePressingAfterSuppress = preservePressing;
    currentEntry = { ...nextEntry, index: targetIdx };
    currentIndex = targetIdx;
    lastInteractionAt = 0;
    suppressTimer = setTimeout(() => {
      const shouldSync = pendingSyncAfterSuppress;
      const keepPress = preservePressingAfterSuppress;
      clearSuppress();
      if (keepPress) {
        afterPop = false;
        lastInteractionAt = Date.now();
      }
      if (shouldSync) sync();
    }, 300);
    try {
      history.go(-steps);
      return true;
    } catch {
      clearSuppress();
      return false;
    }
  }

  const pressing = () => {
    if (afterPop || handlingPop) return false;
    if (lastInteractionAt > 0 && Date.now() - lastInteractionAt < INTERACTION_WINDOW_MS) return true;
    return Boolean(win.navigator?.userActivation?.isActive);
  };

  const ensureAskGuardEntry = () => {
    // On a directly opened route (index === 0, no prior same-document entry behind us)
    // whose form now requires confirmation (`asks()`), push a single same-document guard
    // entry while the user is typing so browser Back fires `popstate` instead of leaving
    // the document without asking.
    if (currentIndex === 0 && currentEntry.flowId === null && asks() && pressing()) {
      const screen = getScreen();
      const parent = publicParentRouteOf(screen.route, screen);
      const flowId = nextFlowId();
      liveFlows.set(flowId, { route: screen.route, context: screen.context, key: screen.screenKey, guard: true });
      flowStack.length = 0;
      flowStack.push({ flowId, route: parent, key: screen.screenKey, index: currentIndex + 1, depth: 1, guard: true });
      commitPush(
        { duskWeb: HISTORY_VERSION, index: currentIndex + 1, route: parent, flowId, depth: 1 },
        buildUrl(parent, { keepCurrentUrl: true })
      );
    }
  };

  const scheduleInteractSync = () => {
    if (interactSyncTimer) clearTimeout(interactSyncTimer);
    interactSyncTimer = setTimeout(() => {
      interactSyncTimer = null;
      const screen = getScreen();
      // Only sync here for DOM-only menu/dialog opens and dismissals on the same route;
      // route transitions sync from setApp() once render() has painted the destination screen.
      if (screen.route !== lastRoute) return;
      if (screen.overlayCount === lastOverlayCount && screen.menuOpen === lastMenuOpen) return;
      sync();
    }, 0);
  };

  const onInteract = () => {
    if (steppingBack) return;
    unwindTarget = null;
    afterPop = false;
    lastInteractionAt = Date.now();
    // Menus and askConfirm() dialogs mutate DOM outside setApp(); sync on the next tick
    // so opening/dismissing them pushes/pops ephemeral history entries even on a fresh route.
    scheduleInteractSync();
  };

  const onInputInteract = () => {
    if (steppingBack) return;
    unwindTarget = null;
    afterPop = false;
    lastInteractionAt = Date.now();
    // Schedule after the view's own input listener has updated `data-back-asks`.
    setTimeout(ensureAskGuardEntry, 0);
  };

  const onKeyInteract = (event) => {
    if (event?.key === "Enter" || event?.key === "Escape" || event?.key === " ") {
      onInteract();
    }
  };

  doc?.addEventListener?.("click", onInteract, true);
  doc?.addEventListener?.("keydown", onKeyInteract, true);
  doc?.addEventListener?.("input", onInputInteract, true);

  function updateTitle(screen) {
    try {
      if (!doc) return;
      doc.title = titleForWebScreen({
        route: screen.route,
        hasVault: screen.hasVault,
        isUnlocked: screen.isUnlocked,
        waitingLink: screen.waitingLink,
        txDetailFrom: screen.txDetailFrom,
        sentDoneRoute: screen.sentDoneRoute,
        contactsMode: screen.contactsMode,
      });
    } catch {
      // ignore
    }
  }

  function evictAllFlows() {
    liveFlows.clear();
    flowStack.length = 0;
    unwindTarget = null;
  }

  function evictConfirmFlows() {
    for (const [id, meta] of liveFlows.entries()) {
      if (CONFIRM_ROUTES.has(meta.route)) liveFlows.delete(id);
    }
    for (let i = flowStack.length - 1; i >= 0; i--) {
      if (!liveFlows.has(flowStack[i].flowId)) flowStack.splice(i, 1);
    }
  }

  function isFlowAlive(flowId, screen) {
    if (!flowId) return false;
    const meta = liveFlows.get(flowId);
    if (!meta) return false;
    if (meta.context !== screen.context) return false;
    return true;
  }

  function buildUrl(publicRoute, { keepCurrentUrl = false } = {}) {
    if (keepCurrentUrl) {
      return `${loc.pathname}${loc.search}${loc.hash}`;
    }
    const targetPath = pathnameForWebRoute(publicRoute, normBase);
    // Preserve non-payment query/hash only if staying on the exact same pathname.
    if (loc.pathname === targetPath) {
      return `${targetPath}${loc.search}${loc.hash}`;
    }
    return targetPath;
  }

  function commitReplace(entry, url) {
    clearSuppress();
    currentEntry = { ...entry };
    currentIndex = entry.index;
    if (entry.depth === 0) flowBaseRoute = entry.route;
    try {
      history.replaceState(currentEntry, "", url);
    } catch {
      // ignore
    }
  }

  function commitPush(entry, url) {
    clearSuppress();
    currentEntry = { ...entry };
    currentIndex = entry.index;
    if (entry.depth === 0) flowBaseRoute = entry.route;
    lastInteractionAt = 0;
    try {
      history.pushState(currentEntry, "", url);
    } catch {
      // ignore
    }
  }

  function noteSettled(screen) {
    lastRoute = screen.route;
    lastScreenKey = screen.screenKey;
    lastOverlayCount = screen.overlayCount;
    lastMenuOpen = screen.menuOpen;
  }

  function advanceUnwind() {
    while (unwindTarget) {
      const current = getScreen();
      if (current.screenKey === unwindTarget.key || unwindTarget.remaining <= 0) {
        unwindTarget = null;
        noteSettled(current);
        updateTitle(current);
        return true;
      }
      // If a previous async Back step has not finished mounting its new DOM yet, wait for
      // setApp() -> sync() before invoking the next Back handler.
      if (unwindTarget.waitingForSync) {
        return true;
      }
      const step = backStep();
      if (!step) {
        // Cannot step back further through intermediate screen: fall back cleanly to parent route.
        const fallback = isWebPublicRoute(unwindTarget.route) ? unwindTarget.route : "home";
        unwindTarget = null;
        evictAllFlows();
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: fallback, flowId: null, depth: 0 },
          buildUrl(fallback)
        );
        handlingPop = true;
        try {
          if (current.hasVault || fallback === "options") onNavigate(fallback);
        } finally {
          handlingPop = false;
          const settled = getScreen();
          noteSettled(settled);
          updateTitle(settled);
        }
        return true;
      }
      const beforeOverlay = current.overlayCount;
      const beforeMenu = current.menuOpen;
      syncedDuringStep = false;
      unwindTarget.remaining -= 1;
      steppingBack = true;
      handlingPop = true;
      try {
        step();
      } finally {
        steppingBack = false;
        handlingPop = false;
      }
      const after = getScreen();
      // Only treat the Back step as synchronously rendered if setApp() -> sync() actually ran
      // inside step() or a DOM-only overlay/menu closed synchronously. Handlers that mutate
      // state.route synchronously and await render() still have the OLD Back button mounted in DOM,
      // so we MUST wait for render() -> setApp() -> sync() before invoking the next Back handler.
      const domUpdatedSync =
        syncedDuringStep ||
        after.overlayCount !== beforeOverlay ||
        after.menuOpen !== beforeMenu;
      if (!domUpdatedSync) {
        unwindTarget.waitingForSync = true;
        return true;
      }
      if (after.screenKey === unwindTarget.key || unwindTarget.remaining <= 0) {
        unwindTarget = null;
        noteSettled(after);
        updateTitle(after);
        return true;
      }
    }
    return false;
  }

  function sync() {
    const screen = getScreen();
    updateTitle(screen);
    if (handlingPop) {
      syncedDuringStep = true;
      return;
    }
    if (unwindTarget) {
      unwindTarget.waitingForSync = false;
      advanceUnwind();
      return;
    }
    if (suppressPopTarget !== null) {
      pendingSyncAfterSuppress = true;
      return;
    }

    // Context change (lock, wallet switch, network switch, reset): kill all ephemeral flows.
    if (lastContext !== null && screen.context !== lastContext) {
      evictAllFlows();
      pendingGuardLeave = false;
    }
    lastContext = screen.context;

    const lockedScreen =
      screen.hasVault &&
      !screen.isUnlocked &&
      screen.route !== "options" &&
      screen.route !== "wallet_reset" &&
      screen.route !== "restore";
    const isPublicTop =
      !lockedScreen &&
      screen.hasVault &&
      screen.overlayCount === 0 &&
      !screen.menuOpen &&
      !screen.subScreen &&
      isWebPublicRoute(screen.route) &&
      !(screen.route === "contacts" && screen.contactsMode === "pick");

    // Special rule: Review/Confirm -> Sent replaces history and kills the confirm flow
    // so Back/Forward can never re-enter a paid review.
    if (screen.route === "sent" && CONFIRM_ROUTES.has(lastRoute)) {
      evictConfirmFlows();
      pendingGuardLeave = false;
      const parent = publicParentRouteOf("sent", screen);
      const flowId = nextFlowId();
      liveFlows.set(flowId, { route: "sent", context: screen.context, key: screen.screenKey });
      commitReplace(
        { duskWeb: HISTORY_VERSION, index: currentIndex, route: parent, flowId, depth: 0 },
        buildUrl(parent)
      );
      lastRoute = screen.route;
      lastScreenKey = screen.screenKey;
      lastOverlayCount = screen.overlayCount;
      lastMenuOpen = screen.menuOpen;
      return;
    }

    // Locked screen waiting for password: keep existing URL/route intact (e.g. `/wallet/dashboard/send`
    // waiting to unlock) and ensure history.state is stamped cleanly without pushing.
    if (lockedScreen) {
      evictAllFlows();
      pendingGuardLeave = false;
      const parent = publicParentRouteOf(screen.route, screen);
      if (!isWebState(history.state) || currentEntry.flowId !== null) {
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: parent, flowId: null, depth: 0 },
          buildUrl(parent, { keepCurrentUrl: true })
        );
      }
      lastRoute = "locked";
      lastScreenKey = screen.screenKey;
      lastOverlayCount = screen.overlayCount;
      lastMenuOpen = screen.menuOpen;
      return;
    }

    // Top-level bookmarkable route (Dashboard, Activity, Send, Receive, Shield, Stake, Contacts, Settings).
    if (isPublicTop) {
      const leavingGuard = pendingGuardLeave && screen.route !== lastRoute;
      if (leavingGuard) pendingGuardLeave = false;
      // If user clicked Cancel on a guarded Back dialog and stayed on the same screen, clear pendingGuardLeave.
      if (pendingGuardLeave && screen.route === lastRoute && screen.overlayCount === 0) {
        pendingGuardLeave = false;
      }

      // Keep an active same-document `asks()` guard entry intact while still on that route with `asks()`.
      const currentMeta = currentEntry.flowId ? liveFlows.get(currentEntry.flowId) : null;
      if (currentMeta?.guard && currentMeta.route === screen.route && asks()) {
        noteSettled(screen);
        return;
      }

      // If dismissing an overlay/menu pushed ON TOP of an active depth-1 `asks()` discard guard
      // for this same route, pop ONLY the entries above the guard so Browser Back still triggers
      // the discard confirmation instead of leaving the document.
      const baseGuard = flowStack[0];
      if (
        baseGuard?.guard &&
        baseGuard.route === screen.route &&
        isFlowAlive(baseGuard.flowId, screen) &&
        asks() &&
        currentEntry.depth > baseGuard.depth
      ) {
        for (let i = 1; i < flowStack.length; i++) {
          liveFlows.delete(flowStack[i].flowId);
        }
        flowStack.length = 1;
        const stepsToGuard = currentEntry.depth - baseGuard.depth;
        if (
          popBack(stepsToGuard, {
            duskWeb: HISTORY_VERSION,
            index: baseGuard.index,
            route: baseGuard.route,
            flowId: baseGuard.flowId,
            depth: baseGuard.depth,
          })
        ) {
          noteSettled(screen);
          return;
        }
      }

      evictAllFlows();
      const targetUrl = buildUrl(screen.route);
      const needsInit = !isWebState(history.state) || currentEntry.route === "";
      const routeChanged = currentEntry.route !== screen.route || currentEntry.flowId !== null;
      const leavingPushedFlow = currentEntry.flowId !== null && currentEntry.depth > 0;

      if (needsInit || leavingGuard) {
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: screen.route, flowId: null, depth: 0 },
          targetUrl
        );
      } else if (leavingPushedFlow) {
        // Leaving any pushed sub-flow or dialog back to a top-level route (whether back
        // to the flow's base route such as Home -> Add wallet -> Back -> Home, or finishing
        // onto a different route such as Settings -> Add wallet -> phrase -> Finish -> Home):
        // always pop all pushed sub-flow entries first so zero dead/duplicate entries remain,
        // then let sync() advance from the base route if the destination route differs.
        const baseRoute = flowBaseRoute || currentEntry.route;
        const needFollowUp = baseRoute !== screen.route;
        const popped = popBack(
          currentEntry.depth,
          {
            duskWeb: HISTORY_VERSION,
            index: currentIndex - currentEntry.depth,
            route: baseRoute,
            flowId: null,
            depth: 0,
          },
          { thenSync: needFollowUp, preservePressing: needFollowUp && pressing() }
        );
        if (popped) {
          noteSettled(screen);
          return;
        }
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: screen.route, flowId: null, depth: 0 },
          targetUrl
        );
      } else if (routeChanged) {
        if (pressing() && currentEntry.route !== screen.route) {
          commitPush(
            { duskWeb: HISTORY_VERSION, index: currentIndex + 1, route: screen.route, flowId: null, depth: 0 },
            targetUrl
          );
        } else {
          commitReplace(
            { duskWeb: HISTORY_VERSION, index: currentIndex, route: screen.route, flowId: null, depth: 0 },
            targetUrl
          );
        }
      }
      lastRoute = screen.route;
      lastScreenKey = screen.screenKey;
      lastOverlayCount = screen.overlayCount;
      lastMenuOpen = screen.menuOpen;
      ensureAskGuardEntry();
      return;
    }

    // Ephemeral sub-flow, onboarding step, restore, menu, or dialog overlay.
    const parent = publicParentRouteOf(screen.route, screen);
    const targetUrl = buildUrl(parent);
    const screenChanged = screen.screenKey !== lastScreenKey;
    const isRootOnboard = screen.route === "onboard_welcome" && screen.overlayCount === 0 && !screen.menuOpen;

    if (isRootOnboard) {
      const prevDepth = currentEntry.flowId !== null ? currentEntry.depth : 0;
      evictAllFlows();
      pendingGuardLeave = false;
      if (prevDepth > 0 && popBack(prevDepth, { duskWeb: HISTORY_VERSION, index: currentIndex - prevDepth, route: "", flowId: null, depth: 0 })) {
        noteSettled(screen);
        return;
      }
      commitReplace(
        { duskWeb: HISTORY_VERSION, index: currentIndex, route: "", flowId: null, depth: 0 },
        buildUrl("")
      );
      lastRoute = screen.route;
      lastScreenKey = screen.screenKey;
      lastOverlayCount = screen.overlayCount;
      lastMenuOpen = screen.menuOpen;
      return;
    }

    if (!isWebState(history.state)) {
      const flowId = nextFlowId();
      liveFlows.set(flowId, { route: screen.route, context: screen.context, key: screen.screenKey });
      flowStack.length = 0;
      flowStack.push({ flowId, route: parent, key: screen.screenKey, index: currentIndex, depth: 0 });
      commitReplace(
        { duskWeb: HISTORY_VERSION, index: currentIndex, route: parent, flowId, depth: 0 },
        targetUrl
      );
    } else if (screenChanged) {
      const leavingGuard = pendingGuardLeave && screen.route !== lastRoute && screen.overlayCount === 0;
      if (leavingGuard) pendingGuardLeave = false;

      // In-app Back from a deeper sub-flow to an earlier sub-flow on the active stack:
      // evict the abandoned deeper flow(s) and pop their pushed entries instead of pushing again.
      const hitIdx = flowStack.findIndex((f) => f.key === screen.screenKey && isFlowAlive(f.flowId, screen));
      if (hitIdx >= 0 && hitIdx < flowStack.length - 1) {
        for (let i = hitIdx + 1; i < flowStack.length; i++) {
          liveFlows.delete(flowStack[i].flowId);
        }
        flowStack.length = hitIdx + 1;
        const targetFlow = flowStack[hitIdx];
        const steps = currentEntry.depth - targetFlow.depth;
        if (
          steps > 0 &&
          popBack(steps, {
            duskWeb: HISTORY_VERSION,
            index: targetFlow.index,
            route: targetFlow.route,
            flowId: targetFlow.flowId,
            depth: targetFlow.depth,
          })
        ) {
          noteSettled(screen);
          return;
        }
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: targetFlow.route, flowId: targetFlow.flowId, depth: targetFlow.depth },
          targetUrl
        );
        noteSettled(screen);
        return;
      }

      const flowId = nextFlowId();
      if (pressing() && !leavingGuard) {
        liveFlows.set(flowId, { route: screen.route, context: screen.context, key: screen.screenKey });
        const nextIndex = currentIndex + 1;
        const nextDepth = currentEntry.depth + 1;
        flowStack.push({ flowId, route: parent, key: screen.screenKey, index: nextIndex, depth: nextDepth });
        commitPush(
          { duskWeb: HISTORY_VERSION, index: nextIndex, route: parent, flowId, depth: nextDepth },
          targetUrl
        );
      } else {
        const keepDepth = currentEntry.depth;
        const top = flowStack[flowStack.length - 1];
        // A redraw while a discard-confirmation dialog is open on top of a depth-1 `asks()` guard
        // (with `!pressing()`, e.g. right after Browser Back) MUST preserve `guard: true` on that
        // entry so choosing "Stay" keeps the guard intact instead of popping back to depth 0.
        const preserveGuard = Boolean(top?.guard && top.route === parent && screen.route === parent);
        liveFlows.set(flowId, {
          route: screen.route,
          context: screen.context,
          key: screen.screenKey,
          ...(preserveGuard ? { guard: true } : {}),
        });
        const entry = {
          flowId,
          route: parent,
          key: screen.screenKey,
          index: currentIndex,
          depth: keepDepth,
          ...(preserveGuard ? { guard: true } : {}),
        };
        if (flowStack.length > 0) {
          flowStack[flowStack.length - 1] = entry;
        } else {
          flowStack.push(entry);
        }
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: parent, flowId, depth: keepDepth },
          targetUrl
        );
      }
    }

    noteSettled(screen);
  }

  function stepIn() {
    const screen = getScreen();
    updateTitle(screen);
    const activation = win.navigator?.userActivation;
    if (activation && !activation.hasBeenActive) return;
    afterPop = false;
    lastInteractionAt = Date.now();
    sync();
    lastInteractionAt = 0;
  }

  function onPopState(event) {
    const raw = event?.state ?? history.state;
    const target = isWebState(raw) ? raw : null;

    // Suppress the synthetic history.go() we issued to stay on a guarded `asks()` screen
    // or to pop an abandoned ephemeral sub-flow on in-app Back/Cancel/Finish.
    if (suppressPopTarget !== null) {
      const expected = suppressPopTarget;
      const shouldSync = pendingSyncAfterSuppress;
      const keepPress = preservePressingAfterSuppress;
      clearSuppress();
      if (target && target.index === expected) {
        currentEntry = { ...target };
        currentIndex = target.index;
        if (target.depth === 0) flowBaseRoute = target.route;
        if (keepPress) {
          afterPop = false;
          lastInteractionAt = Date.now();
        }
        if (shouldSync) sync();
        return;
      }
    }

    const screen = getScreen();
    unwindTarget = null;
    if (interactSyncTimer) {
      clearTimeout(interactSyncTimer);
      interactSyncTimer = null;
    }
    const prevIndex = currentIndex;
    const prevEntry = { ...currentEntry };
    const nextIndex = target ? target.index : 0;
    const goingBack = nextIndex < prevIndex;

    afterPop = true;
    lastInteractionAt = 0;

    // Guarded screen (`asks()`, e.g., Import/Send with typed data) or an unpushed overlay/menu on Back:
    // restore the history position cleanly (preserving Forward stack!) and let `backStep()`
    // open the confirmation dialog or dismiss the overlay.
    if (goingBack && (asks() || (!prevEntry.flowId && (screen.overlayCount > 0 || screen.menuOpen)))) {
      const delta = prevIndex - nextIndex;
      if (delta > 0) {
        suppressPopTarget = prevIndex;
        try {
          history.go(delta);
        } catch {
          clearSuppress();
        }
      }
      if (asks()) pendingGuardLeave = true;
      const step = backStep();
      if (step) {
        steppingBack = true;
        try {
          step();
        } finally {
          steppingBack = false;
        }
      }
      return;
    }

    // Update tracked position to the entry the browser traversed to.
    if (target) {
      currentEntry = { ...target };
      currentIndex = target.index;
      if (target.depth === 0) flowBaseRoute = target.route;
    } else {
      currentIndex = 0;
      currentEntry = { duskWeb: HISTORY_VERSION, index: 0, route: "home", flowId: null, depth: 0 };
      flowBaseRoute = "home";
    }

    // Stepping back out of an ephemeral sub-flow evicts it so a subsequent Forward
    // replaces it cleanly with its parent instead of desyncing history from screen.
    if (goingBack && prevEntry.flowId) {
      liveFlows.delete(prevEntry.flowId);
      while (flowStack.length > 0 && flowStack[flowStack.length - 1].flowId !== (target?.flowId ?? null)) {
        const popped = flowStack.pop();
        if (popped?.flowId) liveFlows.delete(popped.flowId);
      }
    }

    // Ephemeral flow entry: check liveness. Dead flows (after payment, lock, reset, reload,
    // or Forward past a finished review) NEVER resurrect — replace cleanly with parent route.
    if (target?.flowId) {
      if (!isFlowAlive(target.flowId, screen)) {
        const safeRoute = isWebPublicRoute(target.route) ? target.route : "home";
        commitReplace(
          { duskWeb: HISTORY_VERSION, index: currentIndex, route: safeRoute, flowId: null, depth: 0 },
          buildUrl(safeRoute)
        );
        handlingPop = true;
        try {
          if (screen.hasVault || safeRoute === "options") onNavigate(safeRoute);
        } finally {
          handlingPop = false;
          const settled = getScreen();
          noteSettled(settled);
          updateTitle(settled);
        }
        return;
      }

      // Live flow reached via Back from one or more deeper sub-steps: unwind every skipped
      // step (synchronously or across async renders) until the target flow screen is visible.
      const stepsBack = prevIndex - nextIndex;
      const targetMeta = liveFlows.get(target.flowId);
      if (goingBack && prevEntry.flowId && stepsBack > 0 && backStep()) {
        unwindTarget = {
          key: targetMeta?.key ?? "",
          remaining: stepsBack,
          route: target.route,
          flowId: target.flowId,
        };
        advanceUnwind();
        return;
      }
      return;
    }

    // Going back ONE step from an ephemeral flow directly to its own parent (e.g.
    // Change password -> Settings, Import -> Welcome, Review -> Send, Native staking -> Stake):
    // let the screen's own Back handler clean up form state. Multi-entry browser Back jumps
    // (e.g. Dashboard <- Send <- Review jumping straight to Dashboard) fall through to
    // onNavigate(destRoute) so the UI always lands on the actual target route.
    const stepsBack = prevIndex - nextIndex;
    const targetRouteRaw = target ? target.route : "home";
    if (goingBack && prevEntry.flowId && stepsBack === 1 && targetRouteRaw === prevEntry.route) {
      const step = backStep();
      if (step) {
        steppingBack = true;
        handlingPop = true;
        try {
          step();
        } finally {
          steppingBack = false;
          handlingPop = false;
          const settled = getScreen();
          noteSettled(settled);
          updateTitle(settled);
        }
        return;
      }
    }

    // Top-level bookmarkable route traversal (Back OR Forward!).
    // Locked wallets with a vault still update the intended post-unlock route (the renderer
    // keeps showing the locked view until unlock) so Back while locked stays aligned with URL.
    const destRoute = target && isWebPublicRoute(target.route) ? target.route : "home";
    if (destRoute !== screen.route) {
      handlingPop = true;
      try {
        if (screen.hasVault || destRoute === "options" || screen.route === "options") {
          onNavigate(destRoute);
        }
      } finally {
        handlingPop = false;
        const settled = getScreen();
        lastRoute = settled.route;
        lastScreenKey = settled.screenKey;
        updateTitle(settled);
      }
    }
  }

  win.addEventListener?.("popstate", onPopState);

  function destroy() {
    clearSuppress();
    unwindTarget = null;
    if (interactSyncTimer) {
      clearTimeout(interactSyncTimer);
      interactSyncTimer = null;
    }
    doc?.removeEventListener?.("click", onInteract, true);
    doc?.removeEventListener?.("keydown", onKeyInteract, true);
    doc?.removeEventListener?.("input", onInputInteract, true);
    win.removeEventListener?.("popstate", onPopState);
  }

  return { sync, stepIn, destroy };
}
