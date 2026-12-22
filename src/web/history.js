// Unified standalone web URL & browser history controller.
// Replaces systemBack.js on __DUSK_TARGET__ === "web" (single owner of pushState/replaceState/popstate).
//
// Invariants:
// - History entries store ONLY { duskWeb: 1, index, route, flowId, depth, guard } — never secrets/drafts.
// - `history.state` is the source of truth: `commitState` updates tracking only after browser calls succeed,
//   and `goTo()` never mutates `currentEntry` optimistically before `popstate` (or 1s fallback re-read).
// - Direct-entry discard confirmation uses a `depth: 0, guard: true` entry so menus/redraws never clobber it.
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
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID().slice(0, 8);
  } catch {}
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

const isLockedView = (s) =>
  s.hasVault && !s.isUnlocked && s.route !== "options" && s.route !== "wallet_reset" && s.route !== "restore";

const isPublicTopScreen = (s) =>
  !isLockedView(s) &&
  s.hasVault &&
  s.overlayCount === 0 &&
  !s.menuOpen &&
  !s.subScreen &&
  isWebPublicRoute(s.route) &&
  !(s.route === "contacts" && s.contactsMode === "pick");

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

  let currentEntry =
    readWebState(history.state) ?? { duskWeb: HISTORY_VERSION, index: 0, route: "", flowId: null, depth: 0, guard: false };
  let flowBaseRoute = currentEntry.depth === 0 ? currentEntry.route : "";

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
  let pendingGo = null;
  let unwindTarget = null;
  let pendingGuardBounce = null;

  const pressing = () =>
    !afterPop &&
    !handlingPop &&
    ((lastInteractionAt > 0 && Date.now() - lastInteractionAt < INTERACTION_WINDOW_MS) ||
      Boolean(win.navigator?.userActivation?.isActive));

  const adoptEntry = (entry) => {
    currentEntry = entry;
    if (entry.depth === 0) flowBaseRoute = entry.route;
  };

  const makeFlow = (flowId, index, depth, route, screen) => ({
    flowId,
    index,
    depth,
    route,
    key: screen.screenKey,
    context: screen.context,
    confirm: CONFIRM_ROUTES.has(screen.route),
  });

  const noteSettled = (screen) => {
    lastRoute = screen.route;
    lastScreenKey = screen.screenKey;
    lastOverlayCount = screen.overlayCount;
    lastMenuOpen = screen.menuOpen;
  };

  const updateTitle = (screen) => {
    try {
      if (doc) doc.title = titleForWebScreen(screen);
    } catch {}
  };

  const evictAllFlows = () => {
    flowStack.length = 0;
    unwindTarget = null;
  };

  const findAliveFlow = (flowId, screen) =>
    flowId ? flowStack.find((f) => f.flowId === flowId && f.context === screen.context) ?? null : null;

  const buildUrl = (publicRoute, { keepCurrentUrl = false } = {}) => {
    if (keepCurrentUrl) return `${loc.pathname}${loc.search}${loc.hash}`;
    const targetPath = pathnameForWebRoute(publicRoute, normBase);
    return loc.pathname === targetPath ? `${targetPath}${loc.search}${loc.hash}` : targetPath;
  };

  const clearPendingGo = () => {
    if (!pendingGo) return;
    clearTimeout(pendingGo.timer);
    pendingGo = null;
  };

  const clearInteractTimer = () => {
    if (!interactSyncTimer) return;
    clearTimeout(interactSyncTimer);
    interactSyncTimer = null;
  };

  function runStep(step, { asPop = false } = {}) {
    if (!step) return;
    steppingBack = true;
    if (asPop) handlingPop = true;
    try {
      step();
    } finally {
      steppingBack = false;
      if (asPop) handlingPop = false;
    }
  }

  function commitState(method, entry, url) {
    clearPendingGo();
    const { guard, ...rest } = entry;
    const next = { ...rest, duskWeb: HISTORY_VERSION, ...(guard ? { guard: true } : {}) };
    try {
      history[method](next, "", url);
    } catch {
      return false;
    }
    adoptEntry({ guard: false, ...next });
    if (method === "pushState") lastInteractionAt = 0;
    return true;
  }

  const commitReplace = (entry, url) => commitState("replaceState", entry, url);
  const commitPush = (entry, url) => commitState("pushState", entry, url);

  function goTo(delta, { needSync = false, preservePressing = false, navigateRoute = null } = {}) {
    if (!delta || currentEntry.index + delta < 0) return false;
    clearPendingGo();
    lastInteractionAt = 0;
    const pending = {
      expectedIndex: currentEntry.index + delta,
      needSync,
      preservePressing,
      navigateRoute,
      timer: setTimeout(() => {
        if (pendingGo !== pending) return;
        clearPendingGo();
        const actual = readWebState(history.state);
        if (actual) adoptEntry(actual);
        if (pending.preservePressing) {
          afterPop = false;
          lastInteractionAt = Date.now();
        }
        if (pending.navigateRoute && actual?.index === pending.expectedIndex && getScreen().route !== pending.navigateRoute) {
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
      if (actual) adoptEntry(actual);
      return false;
    }
  }

  function ensureAskGuard() {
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
    commitPush({ index: 1, route: parent, flowId: null, depth: 0, guard: true }, buildUrl(parent, { keepCurrentUrl: true }));
  }

  function markInteract() {
    unwindTarget = null;
    afterPop = false;
    lastInteractionAt = Date.now();
  }

  const onInteract = () => {
    if (steppingBack) return;
    markInteract();
    clearInteractTimer();
    interactSyncTimer = setTimeout(() => {
      interactSyncTimer = null;
      const screen = getScreen();
      if (screen.route === lastRoute && (screen.overlayCount !== lastOverlayCount || screen.menuOpen !== lastMenuOpen)) {
        sync();
      }
    }, 0);
  };

  const onInputInteract = () => {
    if (steppingBack) return;
    markInteract();
    setTimeout(ensureAskGuard, 0);
  };

  const onKeyInteract = (e) => {
    if (e?.key === "Enter" || e?.key === "Escape" || e?.key === " ") onInteract();
  };

  doc?.addEventListener?.("click", onInteract, true);
  doc?.addEventListener?.("keydown", onKeyInteract, true);
  doc?.addEventListener?.("input", onInputInteract, true);

  function navigateTo(route, screen) {
    handlingPop = true;
    try {
      if (screen.hasVault || route === "options" || screen.route === "options") onNavigate(route);
    } finally {
      handlingPop = false;
      const settled = getScreen();
      noteSettled(settled);
      updateTitle(settled);
    }
  }

  function bounceUnwindGuard(target) {
    const stopIndex = currentEntry.index + target.remaining;
    if (Array.isArray(target.evictedFlows)) {
      for (let i = target.evictedFlows.length - 1; i >= 0; i--) {
        if (target.evictedFlows[i].index <= stopIndex) flowStack.push(target.evictedFlows[i]);
      }
    }
    pendingGuardBounce = { targetIndex: currentEntry.index, targetRoute: currentEntry.route };
    unwindTarget = null;
    goTo(stopIndex - currentEntry.index);
    runStep(backStep());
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
      if (unwindTarget.remaining > 0 && asks()) return bounceUnwindGuard(unwindTarget);
      if (unwindTarget.done(current) || unwindTarget.remaining <= 0) return finishUnwind(current, unwindTarget);
      if (unwindTarget.waitingForSync) return true;
      const step = backStep();
      if (!step) {
        const fallback = unwindTarget.fallbackRoute;
        evictAllFlows();
        if (fallback && isWebPublicRoute(fallback)) {
          commitReplace({ index: currentEntry.index, route: fallback, flowId: null, depth: 0, guard: false }, buildUrl(fallback));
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
      runStep(step, { asPop: true });
      const after = getScreen();
      if (!syncedDuringStep && after.overlayCount === beforeOverlay && after.menuOpen === beforeMenu) {
        unwindTarget.waitingForSync = true;
        return true;
      }
      if (unwindTarget.remaining > 0 && asks()) return bounceUnwindGuard(unwindTarget);
      if (unwindTarget.done(after) || unwindTarget.remaining <= 0) return finishUnwind(after, unwindTarget);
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

    // Review/Confirm -> Sent replaces history and evicts confirm flows.
    if (screen.route === "sent" && CONFIRM_ROUTES.has(lastRoute)) {
      for (let i = flowStack.length - 1; i >= 0; i--) {
        if (flowStack[i].confirm) flowStack.splice(i, 1);
      }
      pendingGuardBounce = null;
      const parent = publicParentRouteOf("sent", screen);
      const flowId = nextFlowId();
      flowStack.push(makeFlow(flowId, currentEntry.index, 0, parent, screen));
      commitReplace({ index: currentEntry.index, route: parent, flowId, depth: 0, guard: false }, buildUrl(parent));
      noteSettled(screen);
      return;
    }

    // Locked screen: preserve URL on passive lock/refresh, but update URL/history when
    // leaving locked Settings/Restore/Reset (e.g. in-app Back from locked Settings).
    if (isLockedView(screen)) {
      const leavingLockedPublic = lastRoute === "options" || lastRoute === "wallet_reset" || lastRoute === "restore";
      const parent = publicParentRouteOf(screen.route, screen);
      if (leavingLockedPublic && currentEntry.depth > 0) {
        evictAllFlows();
        pendingGuardBounce = null;
        const needFollowUp = (flowBaseRoute || currentEntry.route) !== parent;
        if (goTo(-currentEntry.depth, { needSync: needFollowUp, preservePressing: needFollowUp && pressing() })) {
          noteSettled({ ...screen, route: "locked" });
          return;
        }
      }
      evictAllFlows();
      pendingGuardBounce = null;
      const needsInit = !readWebState(history.state) || currentEntry.route === "";
      if (needsInit) {
        commitReplace({ index: currentEntry.index, route: parent, flowId: null, depth: 0, guard: false }, buildUrl(parent, { keepCurrentUrl: true }));
      } else if ((leavingLockedPublic || pressing()) && isWebPublicRoute(parent) && currentEntry.route !== parent) {
        if (pressing()) {
          commitPush({ index: currentEntry.index + 1, route: parent, flowId: null, depth: 0, guard: false }, buildUrl(parent));
        } else {
          commitReplace({ index: currentEntry.index, route: parent, flowId: null, depth: 0, guard: false }, buildUrl(parent));
        }
      } else if (currentEntry.flowId !== null || currentEntry.guard) {
        commitReplace({ index: currentEntry.index, route: parent, flowId: null, depth: 0, guard: false }, buildUrl(parent, { keepCurrentUrl: true }));
      }
      noteSettled({ ...screen, route: "locked" });
      return;
    }

    // Top-level bookmarkable route.
    if (isPublicTopScreen(screen)) {
      const bounce = pendingGuardBounce;
      if (bounce && screen.route === lastRoute && screen.overlayCount === 0) pendingGuardBounce = null;

      if (currentEntry.depth > 0) {
        evictAllFlows();
        const needFollowUp = (flowBaseRoute || currentEntry.route) !== screen.route;
        if (goTo(-currentEntry.depth, { needSync: needFollowUp, preservePressing: needFollowUp && pressing() })) {
          noteSettled(screen);
          return;
        }
      }

      evictAllFlows();
      if (bounce && screen.route !== lastRoute) {
        pendingGuardBounce = null;
        const delta = bounce.targetIndex - currentEntry.index;
        const isDirectGuard = currentEntry.guard && bounce.targetIndex === 0 && bounce.targetRoute === lastRoute;
        if (delta !== 0 && isWebPublicRoute(bounce.targetRoute) && !isDirectGuard) {
          const navAfter = bounce.targetRoute !== screen.route ? bounce.targetRoute : null;
          if (goTo(delta, { navigateRoute: navAfter })) {
            noteSettled(getScreen());
            return;
          }
        }
        commitReplace({ index: currentEntry.index, route: screen.route, flowId: null, depth: 0, guard: false }, buildUrl(screen.route));
        noteSettled(screen);
        ensureAskGuard();
        return;
      }

      if (currentEntry.guard && currentEntry.route === screen.route) {
        noteSettled(screen);
        return;
      }

      const targetUrl = buildUrl(screen.route);
      const needsInit = !readWebState(history.state) || currentEntry.route === "";
      if (needsInit) {
        commitReplace({ index: currentEntry.index, route: screen.route, flowId: null, depth: 0, guard: false }, targetUrl);
      } else if (currentEntry.route !== screen.route || currentEntry.flowId !== null) {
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

    if (screen.route === "onboard_welcome" && screen.overlayCount === 0 && !screen.menuOpen) {
      const prevDepth = currentEntry.depth;
      evictAllFlows();
      pendingGuardBounce = null;
      if (!(prevDepth > 0 && goTo(-prevDepth, { needSync: true }))) {
        commitReplace({ index: currentEntry.index, route: "", flowId: null, depth: 0, guard: false }, buildUrl(""));
      }
      noteSettled(screen);
      return;
    }

    if (!readWebState(history.state)) {
      const flowId = nextFlowId();
      if (commitReplace({ index: currentEntry.index, route: parent, flowId, depth: 0, guard: false }, targetUrl)) {
        flowStack.length = 0;
        flowStack.push(makeFlow(flowId, currentEntry.index, 0, parent, screen));
      }
      noteSettled(screen);
      return;
    }

    if (screen.screenKey !== lastScreenKey) {
      const leavingGuard = Boolean(pendingGuardBounce && screen.route !== lastRoute && screen.overlayCount === 0);
      if (leavingGuard) pendingGuardBounce = null;

      const hitIdx = flowStack.findIndex((f) => f.key === screen.screenKey && f.context === screen.context);
      if (hitIdx >= 0 && hitIdx < flowStack.length - 1) {
        flowStack.length = hitIdx + 1;
        const target = flowStack[hitIdx];
        const delta = target.index - currentEntry.index;
        if (!(delta < 0 && goTo(delta))) {
          commitReplace({ index: currentEntry.index, route: target.route, flowId: target.flowId, depth: target.depth, guard: false }, targetUrl);
        }
        noteSettled(screen);
        return;
      }

      if (pressing() && !leavingGuard) {
        const flowId = nextFlowId();
        const nextIndex = currentEntry.index + 1;
        const nextDepth = currentEntry.depth + 1;
        if (commitPush({ index: nextIndex, route: parent, flowId, depth: nextDepth, guard: false }, targetUrl)) {
          flowStack.push(makeFlow(flowId, nextIndex, nextDepth, parent, screen));
        }
      } else if (!((currentEntry.depth === 0 || pendingGuardBounce) && (screen.overlayCount > 0 || screen.menuOpen))) {
        const flowId = nextFlowId();
        const keepDepth = currentEntry.depth;
        if (commitReplace({ index: currentEntry.index, route: parent, flowId, depth: keepDepth, guard: false }, targetUrl)) {
          const item = makeFlow(flowId, currentEntry.index, keepDepth, parent, screen);
          if (flowStack.length) flowStack[flowStack.length - 1] = item;
          else flowStack.push(item);
        }
      }
    }

    noteSettled(screen);
  }

  function stepIn() {
    updateTitle(getScreen());
    const activation = win.navigator?.userActivation;
    if (activation && !activation.hasBeenActive) return;
    afterPop = false;
    lastInteractionAt = Date.now();
    sync();
    lastInteractionAt = 0;
  }

  function onPopState(event) {
    const actual = readWebState(event?.state ?? history.state);

    if (pendingGo) {
      const { expectedIndex, needSync, preservePressing, navigateRoute } = pendingGo;
      clearPendingGo();
      if (actual?.index === expectedIndex) {
        adoptEntry(actual);
        if (preservePressing) {
          afterPop = false;
          lastInteractionAt = Date.now();
        }
        if (navigateRoute && getScreen().route !== navigateRoute) navigateTo(navigateRoute, getScreen());
        else if (needSync) sync();
        return;
      }
    }

    const screen = getScreen();
    unwindTarget = null;
    clearInteractTimer();

    const prev = currentEntry;
    const nextEntry = actual ?? { duskWeb: HISTORY_VERSION, index: 0, route: "home", flowId: null, depth: 0, guard: false };
    const delta = nextEntry.index - prev.index;
    const goingBack = delta < 0;
    afterPop = true;
    lastInteractionAt = 0;

    // Block Forward traversals while an unpushed modal / pending discard dialog is open,
    // preserving the recorded pendingGuardBounce destination until Stay or Leave is chosen.
    if (delta > 0 && screen.overlayCount > 0 && (pendingGuardBounce || (prev.depth === 0 && !prev.flowId))) {
      currentEntry = nextEntry;
      goTo(-delta);
      return;
    }

    // Bidirectional discard guard (`asks()` on Back/Forward) and unpushed overlay/menu on Back.
    if ((delta !== 0 && asks()) || (goingBack && prev.depth === 0 && !prev.flowId && (screen.overlayCount > 0 || screen.menuOpen))) {
      if (asks()) pendingGuardBounce = { targetIndex: nextEntry.index, targetRoute: nextEntry.route };
      currentEntry = nextEntry;
      goTo(-delta);
      runStep(backStep());
      return;
    }

    adoptEntry(nextEntry);

    const evictedFlows = [];
    if (goingBack && prev.flowId) {
      while (flowStack.length && flowStack[flowStack.length - 1].index > nextEntry.index) evictedFlows.push(flowStack.pop());
      if (nextEntry.flowId === null) while (flowStack.length) evictedFlows.push(flowStack.pop());
    }

    const stepsBack = prev.index - nextEntry.index;

    if (nextEntry.flowId) {
      const alive = findAliveFlow(nextEntry.flowId, screen);
      if (!alive) {
        const safeRoute = isWebPublicRoute(nextEntry.route) ? nextEntry.route : "home";
        commitReplace({ index: nextEntry.index, route: safeRoute, flowId: null, depth: 0, guard: false }, buildUrl(safeRoute));
        navigateTo(safeRoute, screen);
        return;
      }
      if (goingBack && stepsBack > 0 && backStep()) {
        unwindTarget = { remaining: stepsBack, done: (s) => s.screenKey === alive.key, fallbackRoute: nextEntry.route, evictedFlows };
        advanceUnwind();
      }
      return;
    }

    const destRoute = isWebPublicRoute(nextEntry.route) ? nextEntry.route : "home";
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

    if (destRoute !== screen.route) navigateTo(destRoute, screen);
  }

  win.addEventListener?.("popstate", onPopState);

  function destroy() {
    clearPendingGo();
    clearInteractTimer();
    unwindTarget = null;
    pendingGuardBounce = null;
    doc?.removeEventListener?.("click", onInteract, true);
    doc?.removeEventListener?.("keydown", onKeyInteract, true);
    doc?.removeEventListener?.("input", onInputInteract, true);
    win.removeEventListener?.("popstate", onPopState);
  }

  return { sync, stepIn, destroy };
}
