// Unified standalone web URL & browser history controller.
// Replaces systemBack.js on __DUSK_TARGET__ === "web" so there is a single owner
// of pushState / replaceState / popstate with zero dual-listener fighting.
//
// History entries store ONLY { duskWeb: 1, index, route, flowId, depth, guard } —
// never secrets, mnemonics, passwords, or Send drafts.
//
// Design invariants:
// - `history.state` is the single source of truth: `commitPush`/`commitReplace`
//   only update local tracking after browser calls succeed, and `goTo()` never
//   mutates `currentEntry` optimistically before `popstate` (or 1s fallback re-read).
// - Direct-entry discard confirmation uses a `depth: 0, guard: true` entry rather
//   than masquerading as an ephemeral sub-flow, so opening/dismissing menus or
//   redrawing during a confirmation dialog never clobbers the guard.
// - `asks()` guards BOTH Browser Back and Browser Forward.

import {
  isWebPublicRoute,
  normalizeBasePath,
  pathnameForWebRoute,
  publicParentRouteOf,
  titleForWebScreen,
} from "./routes.js";

const HISTORY_VERSION = 1;
const INTERACTION_WINDOW_MS = 5_000;
const TRAVERSAL_SETTLE_MS = 1_000;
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

function readWebState(value) {
  if (
    !value ||
    typeof value !== "object" ||
    value.duskWeb !== HISTORY_VERSION ||
    !Number.isInteger(value.index) ||
    value.index < 0 ||
    typeof value.route !== "string"
  ) {
    return null;
  }
  return {
    duskWeb: HISTORY_VERSION,
    index: value.index,
    route: value.route,
    flowId: typeof value.flowId === "string" && value.flowId ? value.flowId : null,
    depth: Number.isInteger(value.depth) && value.depth > 0 ? value.depth : 0,
    guard: value.guard === true,
  };
}

function isLockedView(screen) {
  return (
    screen.hasVault &&
    !screen.isUnlocked &&
    screen.route !== "options" &&
    screen.route !== "wallet_reset" &&
    screen.route !== "restore"
  );
}

function isPublicTopScreen(screen) {
  return (
    !isLockedView(screen) &&
    screen.hasVault &&
    screen.overlayCount === 0 &&
    !screen.menuOpen &&
    !screen.subScreen &&
    isWebPublicRoute(screen.route) &&
    !(screen.route === "contacts" && screen.contactsMode === "pick")
  );
}

/**
 * Install the standalone web URL/history controller.
 * Implements the `{ sync(), stepIn(), destroy() }` interface expected by popup/app.js.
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
  const loadPrefix = makeLoadPrefix();
  let nextFlowSeq = 1;
  const nextFlowId = () => `f-${loadPrefix}-${nextFlowSeq++}`;

  const initial = readWebState(history.state);
  let currentEntry = initial ?? { duskWeb: HISTORY_VERSION, index: 0, route: "", flowId: null, depth: 0, guard: false };
  let flowBaseRoute = currentEntry.depth === 0 ? currentEntry.route : "";

  // Single live stack of ephemeral sub-flows/overlays created in this page load.
  // Each item: { flowId, index, depth, route, key, context, confirm }.
  const flowStack = [];
  let lastContext = null;
  let lastRoute = "";
  let lastScreenKey = "";
  let lastOverlayCount = 0;
  let lastMenuOpen = false;

  let lastInteractionAt = 0;
  let afterPop = false;
  let handlingPop = false;
  let steppingBack = false;
  let syncedDuringStep = false;
  let interactSyncTimer = null;

  // Pending self-issued history.go(delta): currentEntry is NEVER advanced until
  // popstate confirms (or 1000ms fallback re-reads history.state).
  let pendingGo = null;
  // Active multi-step Back unwind (covers live sub-flows, same-route sub-screens, and no-vault onboarding).
  let unwindTarget = null;
  // Recorded when `asks()` bounces a Back or Forward popstate so clicking "Leave"
  // pops back cleanly instead of creating a duplicate route entry.
  let pendingGuardBounce = null;

  const pressing = () => {
    if (afterPop || handlingPop) return false;
    if (lastInteractionAt > 0 && Date.now() - lastInteractionAt < INTERACTION_WINDOW_MS) return true;
    return Boolean(win.navigator?.userActivation?.isActive);
  };

  function noteSettled(screen) {
    lastRoute = screen.route;
    lastScreenKey = screen.screenKey;
    lastOverlayCount = screen.overlayCount;
    lastMenuOpen = screen.menuOpen;
  }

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
    flowStack.length = 0;
    unwindTarget = null;
  }

  function findAliveFlow(flowId, screen) {
    if (!flowId) return null;
    return flowStack.find((f) => f.flowId === flowId && f.context === screen.context) ?? null;
  }

  function buildUrl(publicRoute, { keepCurrentUrl = false } = {}) {
    if (keepCurrentUrl) return `${loc.pathname}${loc.search}${loc.hash}`;
    const targetPath = pathnameForWebRoute(publicRoute, normBase);
    return loc.pathname === targetPath ? `${targetPath}${loc.search}${loc.hash}` : targetPath;
  }

  function clearPendingGo() {
    if (!pendingGo) return;
    clearTimeout(pendingGo.timer);
    pendingGo = null;
  }

  function commitReplace(entry, url) {
    clearPendingGo();
    const { guard, ...rest } = entry;
    const next = { ...rest, duskWeb: HISTORY_VERSION, ...(guard ? { guard: true } : {}) };
    try {
      history.replaceState(next, "", url);
    } catch {
      return false;
    }
    currentEntry = { guard: false, ...next };
    if (next.depth === 0) flowBaseRoute = next.route;
    return true;
  }

  function commitPush(entry, url) {
    clearPendingGo();
    const { guard, ...rest } = entry;
    const next = { ...rest, duskWeb: HISTORY_VERSION, ...(guard ? { guard: true } : {}) };
    try {
      history.pushState(next, "", url);
    } catch {
      return false;
    }
    currentEntry = { guard: false, ...next };
    if (next.depth === 0) flowBaseRoute = next.route;
    lastInteractionAt = 0;
    return true;
  }

  function goTo(delta, { needSync = false, preservePressing = false, navigateRoute = null } = {}) {
    if (!delta) return false;
    const expectedIndex = currentEntry.index + delta;
    if (expectedIndex < 0) return false;
    clearPendingGo();
    lastInteractionAt = 0;
    const pending = {
      expectedIndex,
      needSync,
      preservePressing,
      navigateRoute,
      timer: setTimeout(() => {
        if (pendingGo !== pending) return;
        clearPendingGo();
        const actual = readWebState(history.state);
        if (actual) {
          currentEntry = actual;
          if (actual.depth === 0) flowBaseRoute = actual.route;
        }
        if (pending.preservePressing) {
          afterPop = false;
          lastInteractionAt = Date.now();
        }
        if (
          pending.navigateRoute &&
          actual &&
          actual.index === pending.expectedIndex &&
          getScreen().route !== pending.navigateRoute
        ) {
          navigateTo(pending.navigateRoute, getScreen());
        } else {
          sync();
        }
      }, TRAVERSAL_SETTLE_MS),
    };
    pendingGo = pending;
    try {
      history.go(delta);
      return true;
    } catch {
      clearPendingGo();
      const actual = readWebState(history.state);
      if (actual) {
        currentEntry = actual;
        if (actual.depth === 0) flowBaseRoute = actual.route;
      }
      return false;
    }
  }

  function ensureAskGuard() {
    // On a directly opened route (index 0, no prior same-document entry behind us)
    // whose form now requires confirmation, push a depth-0 guard entry so Browser Back
    // triggers `popstate` instead of leaving the document without asking.
    if (
      pendingGo ||
      currentEntry.index !== 0 ||
      currentEntry.depth !== 0 ||
      currentEntry.flowId !== null ||
      currentEntry.guard ||
      !asks() ||
      !pressing()
    ) {
      return;
    }
    const screen = getScreen();
    const parent = publicParentRouteOf(screen.route, screen);
    commitPush(
      { index: 1, route: parent, flowId: null, depth: 0, guard: true },
      buildUrl(parent, { keepCurrentUrl: true })
    );
  }

  function scheduleInteractSync() {
    if (interactSyncTimer) clearTimeout(interactSyncTimer);
    interactSyncTimer = setTimeout(() => {
      interactSyncTimer = null;
      const screen = getScreen();
      // Only sync here for DOM-only menu/dialog toggles on the same route;
      // route transitions sync from setApp() once render() paints the new screen.
      if (screen.route !== lastRoute) return;
      if (screen.overlayCount === lastOverlayCount && screen.menuOpen === lastMenuOpen) return;
      sync();
    }, 0);
  }

  const onInteract = () => {
    if (steppingBack) return;
    unwindTarget = null;
    afterPop = false;
    lastInteractionAt = Date.now();
    scheduleInteractSync();
  };

  const onInputInteract = () => {
    if (steppingBack) return;
    unwindTarget = null;
    afterPop = false;
    lastInteractionAt = Date.now();
    // Wait for the view's input handler to update `data-back-asks`.
    setTimeout(ensureAskGuard, 0);
  };

  const onKeyInteract = (event) => {
    if (event?.key === "Enter" || event?.key === "Escape" || event?.key === " ") onInteract();
  };

  doc?.addEventListener?.("click", onInteract, true);
  doc?.addEventListener?.("keydown", onKeyInteract, true);
  doc?.addEventListener?.("input", onInputInteract, true);

  function navigateTo(route, screen) {
    handlingPop = true;
    try {
      if (screen.hasVault || route === "options" || screen.route === "options") {
        onNavigate(route);
      }
    } finally {
      handlingPop = false;
      const settled = getScreen();
      noteSettled(settled);
      updateTitle(settled);
    }
  }

  function bounceUnwindGuard(target) {
    // Unwinding an ephemeral overlay/menu/sub-flow crossed past a guarded dirty form
    // (remaining > 0 while asks() is true): restore any flows at or below stopIndex,
    // bounce the browser back to the form's guard/base index, and trigger its discard dialog.
    const stopIndex = currentEntry.index + target.remaining;
    if (Array.isArray(target.evictedFlows)) {
      for (let i = target.evictedFlows.length - 1; i >= 0; i--) {
        if (target.evictedFlows[i].index <= stopIndex) flowStack.push(target.evictedFlows[i]);
      }
    }
    pendingGuardBounce = { targetIndex: currentEntry.index, targetRoute: currentEntry.route };
    unwindTarget = null;
    goTo(stopIndex - currentEntry.index);
    const step = backStep();
    if (step) {
      steppingBack = true;
      try {
        step();
      } finally {
        steppingBack = false;
      }
    }
    const settled = getScreen();
    noteSettled(settled);
    updateTitle(settled);
    return true;
  }

  function finishUnwind(screen, target) {
    unwindTarget = null;
    if (target.navigateAfter && target.fallbackRoute && isWebPublicRoute(target.fallbackRoute) && target.fallbackRoute !== screen.route) {
      navigateTo(target.fallbackRoute, screen);
      return true;
    }
    noteSettled(screen);
    updateTitle(screen);
    return true;
  }

  function advanceUnwind() {
    while (unwindTarget) {
      const current = getScreen();
      if (unwindTarget.remaining > 0 && asks()) {
        return bounceUnwindGuard(unwindTarget);
      }
      if (unwindTarget.done(current) || unwindTarget.remaining <= 0) {
        return finishUnwind(current, unwindTarget);
      }
      if (unwindTarget.waitingForSync) return true;
      const step = backStep();
      if (!step) {
        const fallback = unwindTarget.fallbackRoute;
        unwindTarget = null;
        evictAllFlows();
        if (fallback && isWebPublicRoute(fallback)) {
          commitReplace(
            { index: currentEntry.index, route: fallback, flowId: null, depth: 0, guard: false },
            buildUrl(fallback)
          );
          navigateTo(fallback, current);
        } else {
          noteSettled(current);
          updateTitle(current);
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
      // Handlers that mutate state.route synchronously and await render() still have the old
      // Back button in the DOM; wait for render() -> setApp() -> sync() before the next step.
      const domUpdatedSync =
        syncedDuringStep ||
        after.overlayCount !== beforeOverlay ||
        after.menuOpen !== beforeMenu;
      if (!domUpdatedSync) {
        unwindTarget.waitingForSync = true;
        return true;
      }
      if (unwindTarget.remaining > 0 && asks()) {
        return bounceUnwindGuard(unwindTarget);
      }
      if (unwindTarget.done(after) || unwindTarget.remaining <= 0) {
        return finishUnwind(after, unwindTarget);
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
    if (pendingGo) {
      pendingGo.needSync = true;
      return;
    }

    if (lastContext !== null && screen.context !== lastContext) {
      evictAllFlows();
      pendingGuardBounce = null;
    }
    lastContext = screen.context;

    // Review/Confirm -> Sent replaces history and evicts confirm flows so Back/Forward
    // can never re-enter a completed review.
    if (screen.route === "sent" && CONFIRM_ROUTES.has(lastRoute)) {
      for (let i = flowStack.length - 1; i >= 0; i--) {
        if (flowStack[i].confirm) flowStack.splice(i, 1);
      }
      pendingGuardBounce = null;
      const parent = publicParentRouteOf("sent", screen);
      const flowId = nextFlowId();
      flowStack.push({ flowId, index: currentEntry.index, depth: 0, route: parent, key: screen.screenKey, context: screen.context, confirm: false });
      commitReplace({ index: currentEntry.index, route: parent, flowId, depth: 0, guard: false }, buildUrl(parent));
      noteSettled(screen);
      return;
    }

    // Locked screen waiting for password: preserve current URL and stamp state cleanly.
    if (isLockedView(screen)) {
      evictAllFlows();
      pendingGuardBounce = null;
      const parent = publicParentRouteOf(screen.route, screen);
      if (!readWebState(history.state) || currentEntry.flowId !== null || currentEntry.guard) {
        commitReplace(
          { index: currentEntry.index, route: parent, flowId: null, depth: 0, guard: false },
          buildUrl(parent, { keepCurrentUrl: true })
        );
      }
      lastRoute = "locked";
      lastScreenKey = screen.screenKey;
      lastOverlayCount = screen.overlayCount;
      lastMenuOpen = screen.menuOpen;
      return;
    }

    // Top-level bookmarkable route.
    if (isPublicTopScreen(screen)) {
      const bounce = pendingGuardBounce;
      if (bounce && screen.route === lastRoute && screen.overlayCount === 0) {
        // User clicked "Stay" on the discard dialog.
        pendingGuardBounce = null;
      }

      // Leaving a pushed sub-flow or overlay back to a top-level route (same or different):
      // pop the entire ephemeral depth back to depth 0 first; sync() advances after popstate
      // if the destination differs from the base route.
      if (currentEntry.depth > 0) {
        evictAllFlows();
        const needFollowUp = (flowBaseRoute || currentEntry.route) !== screen.route;
        if (goTo(-currentEntry.depth, { needSync: needFollowUp, preservePressing: needFollowUp && pressing() })) {
          noteSettled(screen);
          return;
        }
      }

      evictAllFlows();
      const leavingGuard = Boolean(bounce && screen.route !== lastRoute);
      if (leavingGuard) {
        pendingGuardBounce = null;
        const delta = bounce.targetIndex - currentEntry.index;
        const isDirectGuard = currentEntry.guard && bounce.targetIndex === 0 && bounce.targetRoute === lastRoute;
        const resumeDest = delta !== 0 && isWebPublicRoute(bounce.targetRoute) && !isDirectGuard;
        if (resumeDest) {
          const navAfter = bounce.targetRoute !== screen.route ? bounce.targetRoute : null;
          if (goTo(delta, { navigateRoute: navAfter })) {
            noteSettled(getScreen());
            return;
          }
        }
        commitReplace(
          { index: currentEntry.index, route: screen.route, flowId: null, depth: 0, guard: false },
          buildUrl(screen.route)
        );
        noteSettled(screen);
        ensureAskGuard();
        return;
      }

      // Preserve an active depth-0 `guard: true` entry while staying on the same route.
      if (currentEntry.guard && currentEntry.route === screen.route) {
        noteSettled(screen);
        return;
      }

      const targetUrl = buildUrl(screen.route);
      const needsInit = !readWebState(history.state) || currentEntry.route === "";
      const routeChanged = currentEntry.route !== screen.route || currentEntry.flowId !== null;
      if (needsInit) {
        commitReplace({ index: currentEntry.index, route: screen.route, flowId: null, depth: 0, guard: false }, targetUrl);
      } else if (routeChanged) {
        if (pressing() && currentEntry.route !== screen.route) {
          commitPush({ index: currentEntry.index + 1, route: screen.route, flowId: null, depth: 0, guard: false }, targetUrl);
        } else {
          commitReplace({ index: currentEntry.index, route: screen.route, flowId: null, depth: 0, guard: false }, targetUrl);
        }
      }
      noteSettled(screen);
      ensureAskGuard();
      return;
    }

    // Ephemeral sub-flow, onboarding step, restore, menu, or dialog overlay.
    const parent = publicParentRouteOf(screen.route, screen);
    const targetUrl = buildUrl(parent);
    const screenChanged = screen.screenKey !== lastScreenKey;

    if (screen.route === "onboard_welcome" && screen.overlayCount === 0 && !screen.menuOpen) {
      const prevDepth = currentEntry.depth;
      evictAllFlows();
      pendingGuardBounce = null;
      if (prevDepth > 0 && goTo(-prevDepth)) {
        noteSettled(screen);
        return;
      }
      commitReplace({ index: currentEntry.index, route: "", flowId: null, depth: 0, guard: false }, buildUrl(""));
      noteSettled(screen);
      return;
    }

    if (!readWebState(history.state)) {
      const flowId = nextFlowId();
      if (commitReplace({ index: currentEntry.index, route: parent, flowId, depth: 0, guard: false }, targetUrl)) {
        flowStack.length = 0;
        flowStack.push({ flowId, index: currentEntry.index, depth: 0, route: parent, key: screen.screenKey, context: screen.context, confirm: CONFIRM_ROUTES.has(screen.route) });
      }
      noteSettled(screen);
      return;
    }

    if (screenChanged) {
      const leavingGuard = Boolean(pendingGuardBounce && screen.route !== lastRoute && screen.overlayCount === 0);
      if (leavingGuard) pendingGuardBounce = null;

      // In-app Back from a deeper sub-flow to an earlier live sub-flow on the stack: pop abandoned steps.
      const hitIdx = flowStack.findIndex((f) => f.key === screen.screenKey && f.context === screen.context);
      if (hitIdx >= 0 && hitIdx < flowStack.length - 1) {
        flowStack.length = hitIdx + 1;
        const target = flowStack[hitIdx];
        const delta = target.index - currentEntry.index;
        if (delta < 0 && goTo(delta)) {
          noteSettled(screen);
          return;
        }
        commitReplace({ index: currentEntry.index, route: target.route, flowId: target.flowId, depth: target.depth, guard: false }, targetUrl);
        noteSettled(screen);
        return;
      }

      if (pressing() && !leavingGuard) {
        const flowId = nextFlowId();
        const nextIndex = currentEntry.index + 1;
        const nextDepth = currentEntry.depth + 1;
        if (commitPush({ index: nextIndex, route: parent, flowId, depth: nextDepth, guard: false }, targetUrl)) {
          flowStack.push({ flowId, index: nextIndex, depth: nextDepth, route: parent, key: screen.screenKey, context: screen.context, confirm: CONFIRM_ROUTES.has(screen.route) });
        }
      } else if ((currentEntry.depth === 0 || pendingGuardBounce) && (screen.overlayCount > 0 || screen.menuOpen)) {
        // Non-pressing overlay/dialog on top of a depth-0 entry or guarded bounce
        // (e.g. discard confirmation opened by guarded Back/Forward): keep entry & guard intact.
      } else {
        const flowId = nextFlowId();
        const keepDepth = currentEntry.depth;
        if (commitReplace({ index: currentEntry.index, route: parent, flowId, depth: keepDepth, guard: false }, targetUrl)) {
          const item = { flowId, index: currentEntry.index, depth: keepDepth, route: parent, key: screen.screenKey, context: screen.context, confirm: CONFIRM_ROUTES.has(screen.route) };
          if (flowStack.length > 0) flowStack[flowStack.length - 1] = item;
          else flowStack.push(item);
        }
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
    const actual = readWebState(event?.state ?? history.state);

    // Acknowledge our own self-issued history.go() before treating anything as user navigation.
    if (pendingGo) {
      const expected = pendingGo.expectedIndex;
      const shouldSync = pendingGo.needSync;
      const keepPress = pendingGo.preservePressing;
      const navRoute = pendingGo.navigateRoute;
      clearPendingGo();
      if (actual && actual.index === expected) {
        currentEntry = actual;
        if (actual.depth === 0) flowBaseRoute = actual.route;
        if (keepPress) {
          afterPop = false;
          lastInteractionAt = Date.now();
        }
        if (navRoute && getScreen().route !== navRoute) {
          navigateTo(navRoute, getScreen());
        } else if (shouldSync) {
          sync();
        }
        return;
      }
    }

    const screen = getScreen();
    unwindTarget = null;
    if (interactSyncTimer) {
      clearTimeout(interactSyncTimer);
      interactSyncTimer = null;
    }

    const prev = currentEntry;
    const nextEntry = actual ?? { duskWeb: HISTORY_VERSION, index: 0, route: "home", flowId: null, depth: 0, guard: false };
    const delta = nextEntry.index - prev.index;
    const goingBack = delta < 0;

    afterPop = true;
    lastInteractionAt = 0;

    // Bidirectional discard guard (`asks()` on Back OR Forward) and unpushed overlay/menu on Back:
    // bounce browser back to `prev.index` without overwriting Forward history, then run `backStep()`.
    if ((delta !== 0 && asks()) || (goingBack && prev.depth === 0 && !prev.flowId && (screen.overlayCount > 0 || screen.menuOpen))) {
      if (asks()) {
        pendingGuardBounce = { targetIndex: nextEntry.index, targetRoute: nextEntry.route };
      }
      // Browser is currently at nextEntry.index; bounce back by `-delta` to prev.index.
      currentEntry = nextEntry;
      goTo(-delta);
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

    currentEntry = nextEntry;
    if (nextEntry.depth === 0) flowBaseRoute = nextEntry.route;

    // Stepping back evicts every deeper ephemeral flow so Forward can never resurrect it;
    // keep a local copy during unwind so a mid-unwind discard-guard bounce can restore flows
    // at or below the bounced index.
    const evictedFlows = [];
    if (goingBack && prev.flowId) {
      while (flowStack.length > 0 && flowStack[flowStack.length - 1].index > nextEntry.index) {
        evictedFlows.push(flowStack.pop());
      }
      if (nextEntry.flowId === null) {
        while (flowStack.length > 0) evictedFlows.push(flowStack.pop());
      }
    }

    // Ephemeral flow destination: verify liveness; dead flows replace cleanly with parent route.
    if (nextEntry.flowId) {
      const alive = findAliveFlow(nextEntry.flowId, screen);
      if (!alive) {
        const safeRoute = isWebPublicRoute(nextEntry.route) ? nextEntry.route : "home";
        commitReplace({ index: nextEntry.index, route: safeRoute, flowId: null, depth: 0, guard: false }, buildUrl(safeRoute));
        navigateTo(safeRoute, screen);
        return;
      }
      const stepsBack = prev.index - nextEntry.index;
      if (goingBack && stepsBack > 0 && backStep()) {
        unwindTarget = {
          remaining: stepsBack,
          done: (s) => s.screenKey === alive.key,
          fallbackRoute: nextEntry.route,
          evictedFlows,
        };
        advanceUnwind();
      }
      return;
    }

    // Depth-0 destination (public route or no-vault onboarding root).
    const stepsBack = prev.index - nextEntry.index;
    const destRoute = isWebPublicRoute(nextEntry.route) ? nextEntry.route : "home";

    // Going back from ephemeral sub-steps/overlays (including same-route menus, cross-route
    // multi-entry Back jumps over a menu/sub-flow, and no-vault onboarding): unwind skipped
    // ephemeral layers via backStep() first so any exposed dirty form still triggers its guard.
    const unwindNoVault = goingBack && !screen.hasVault && stepsBack > 0 && screen.route !== "onboard_welcome" && Boolean(backStep());
    const unwindEphemeral =
      goingBack &&
      prev.depth > 0 &&
      stepsBack > 0 &&
      ((stepsBack === 1 && nextEntry.route === prev.route) || !isPublicTopScreen(screen)) &&
      Boolean(backStep());

    if (unwindNoVault || unwindEphemeral) {
      const sameDest = !unwindNoVault && destRoute === screen.route;
      unwindTarget = {
        remaining: stepsBack,
        done: unwindNoVault
          ? (s) => s.route === "onboard_welcome" && s.overlayCount === 0 && !s.menuOpen
          : sameDest
          ? (s) => isPublicTopScreen(s) && s.route === destRoute
          : (s) => isPublicTopScreen(s),
        fallbackRoute: unwindNoVault ? "" : destRoute,
        navigateAfter: !unwindNoVault && !sameDest,
        evictedFlows,
      };
      advanceUnwind();
      return;
    }

    if (destRoute !== screen.route) {
      navigateTo(destRoute, screen);
    }
  }

  win.addEventListener?.("popstate", onPopState);

  function destroy() {
    clearPendingGo();
    unwindTarget = null;
    pendingGuardBounce = null;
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
