// Inpage provider injected into dApp pages.
//
// The provider itself is still EIP-1193-like (`request`, events, state props),
// but discovery is no longer based on a shared `window.dusk` singleton.
// Instead, wallets announce themselves through the Dusk discovery events:
// - `dusk:requestProvider`
// - `dusk:announceProvider`

(function () {
  const DUSK_WALLET_ID = "wallet.dusk.extension";
  const DUSK_BRIDGE_TARGET = "DUSK_WALLET_EXTENSION";
  const DUSK_INPAGE_INSTALLED_KEY = "__DUSK_WALLET_EXTENSION_INPAGE__";

  if (window[DUSK_INPAGE_INSTALLED_KEY]) {
    return;
  }

  try {
    Object.defineProperty(window, DUSK_INPAGE_INSTALLED_KEY, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });
  } catch {
    window[DUSK_INPAGE_INSTALLED_KEY] = true;
  }

  const DUSK_REQUEST_PROVIDER_EVENT = "dusk:requestProvider";
  const DUSK_ANNOUNCE_PROVIDER_EVENT = "dusk:announceProvider";

  const pending = new Map();
  const listeners = new Map();

  const state = {
    profiles: [],
    chainId: null,
    node: null,
    isAuthorized: false,
  };
  // Monotonic epoch incremented on authoritative state pushes and state-mutating RPC
  // completions so delayed read RPC replies (`dusk_profiles`, `dusk_chainId`) cannot
  // revert newer network/session state.
  let stateEpoch = 0;
  const READ_ONLY_STATE_METHODS = new Set(["dusk_profiles", "dusk_chainId"]);

  // Discovery identity is per page/provider, not the stable bridge routing ID.
  // getRandomValues also works on HTTP pages where randomUUID is unavailable.
  const uuidBytes = crypto.getRandomValues(new Uint8Array(16));
  uuidBytes[6] = (uuidBytes[6] & 0x0f) | 0x40;
  uuidBytes[8] = (uuidBytes[8] & 0x3f) | 0x80;
  const discoveryUuid = Array.from(uuidBytes, byte => byte.toString(16).padStart(2, "0"))
    .join("").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

  const walletInfo = Object.freeze({
    uuid: discoveryUuid,
    name: "Dusk Wallet",
    icon:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' x2='1' y1='0' y2='1'%3E%3Cstop stop-color='%237aa2ff'/%3E%3Cstop offset='1' stop-color='%2333d1ff'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' rx='18' fill='%23070b14'/%3E%3Cpath d='M21 16h12.5c11.2 0 18.5 6.5 18.5 16s-7.3 16-18.5 16H21V16Zm11.4 24c6.5 0 10.6-3.1 10.6-8s-4.1-8-10.6-8h-2.7v16h2.7Z' fill='url(%23g)'/%3E%3C/svg%3E",
    rdns: "network.dusk.wallet",
  });

  function profileKey(profile) {
    if (!profile || typeof profile !== "object") return String(profile);
    return [
      String(profile.profileId ?? ""),
      String(profile.account ?? ""),
      String(profile.shieldedAddress ?? ""),
      String(profile.name ?? ""),
    ].join("\u0000");
  }

  function shallowArrayEq(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (profileKey(a[i]) !== profileKey(b[i])) return false;
    }
    return true;
  }

  function emit(event, ...args) {
    const ls = listeners.get(event);
    if (!ls || !ls.length) return;
    for (const fn of ls) {
      try {
        fn(...args);
      } catch (e) {
        console.error("Dusk provider listener error", e);
      }
    }
  }

  function ensurePushSubscribed() {
    try {
      window.postMessage(
        { target: DUSK_BRIDGE_TARGET, walletId: DUSK_WALLET_ID, type: "DUSK_PROVIDER_SUBSCRIBE" },
        window.location.origin
      );
    } catch {
      // ignore
    }
  }

  function on(event, handler) {
    if (typeof handler !== "function") return;
    const ls = listeners.get(event) || [];
    ls.push(handler);
    listeners.set(event, ls);
    ensurePushSubscribed();
  }

  function once(event, handler) {
    if (typeof handler !== "function") return;
    const wrapped = (...args) => {
      removeListener(event, wrapped);
      handler(...args);
    };
    on(event, wrapped);
  }

  function removeListener(event, handler) {
    const ls = listeners.get(event) || [];
    listeners.set(
      event,
      ls.filter((fn) => fn !== handler)
    );
  }

  function removeAllListeners(event) {
    if (typeof event === "string") listeners.delete(event);
    else listeners.clear();
  }

  function setProfiles(next, { emitEvent } = {}) {
    const arr = Array.isArray(next) ? next : [];
    if (shallowArrayEq(state.profiles, arr)) {
      state.profiles = arr;
      return;
    }
    state.profiles = arr;
    if (emitEvent) emit("profilesChanged", arr);
  }

  function setChainId(next, { emitEvent } = {}) {
    const v = typeof next === "string" ? next : null;
    if (state.chainId === v) {
      state.chainId = v;
      return;
    }
    state.chainId = v;
    if (state.node && state.node.chainId !== v) {
      state.node = null;
    }
    if (emitEvent && v) emit("chainChanged", v);
  }

  function setAuthorized(next, { emitEvent, data } = {}) {
    const v = Boolean(next);
    if (state.isAuthorized === v) {
      state.isAuthorized = v;
      return;
    }
    state.isAuthorized = v;
    if (emitEvent) {
      if (v) emit("connect", data);
      else emit("disconnect", data);
    }
  }

  function nodeEq(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.chainId === b.chainId && a.nodeUrl === b.nodeUrl && a.networkName === b.networkName;
  }

  function setNode(next, { emitEvent } = {}) {
    const normalized =
      next && typeof next.chainId === "string" && typeof next.nodeUrl === "string" && next.nodeUrl
        ? {
            chainId: next.chainId,
            nodeUrl: next.nodeUrl,
            networkName: typeof next.networkName === "string" ? next.networkName : "",
          }
        : null;
    if (nodeEq(state.node, normalized)) {
      state.node = normalized;
      return false;
    }
    state.node = normalized;
    if (emitEvent && normalized) emit("duskNodeChanged", { ...normalized });
    return Boolean(normalized);
  }

  function applyProviderState(st, { emitEvents, disconnectData } = {}) {
    if (!st || typeof st !== "object") return { changed: {} };
    const connected = Boolean(st.isConnected);
    const prevAuth = state.isAuthorized;
    const prevChain = state.chainId;
    const prevNode = state.node;
    const prevProfiles = state.profiles;

    const nextChain = connected && typeof st.chainId === "string" ? st.chainId : null;
    const nextNode =
      connected && nextChain && typeof st.nodeUrl === "string" && st.nodeUrl
        ? { chainId: nextChain, nodeUrl: st.nodeUrl, networkName: typeof st.networkName === "string" ? st.networkName : "" }
        : null;
    const nextProfiles = connected && Array.isArray(st.profiles) ? st.profiles : [];

    // Mutate all fields atomically before emitting any event so every listener
    // observes a complete, consistent provider snapshot.
    setChainId(nextChain, { emitEvent: false });
    setNode(nextNode, { emitEvent: false });
    setProfiles(nextProfiles, { emitEvent: false });
    setAuthorized(connected, { emitEvent: false });

    const changed = {
      chain: state.chainId && state.chainId !== prevChain ? state.chainId : null,
      node: state.node && !nodeEq(state.node, prevNode) ? { ...state.node } : null,
      profiles: !shallowArrayEq(state.profiles, prevProfiles) ? state.profiles : null,
      auth: state.isAuthorized !== prevAuth ? state.isAuthorized : null,
      disconnectData,
    };

    if (emitEvents) emitStateDiff(changed);
    return { changed };
  }

  function emitStateDiff(changed) {
    if (!changed) return;
    if (changed.chain) emit("chainChanged", changed.chain);
    if (changed.node) emit("duskNodeChanged", changed.node);
    if (changed.profiles) emit("profilesChanged", changed.profiles);
    if (changed.auth === true) emit("connect", { chainId: state.chainId });
    else if (changed.auth === false) {
      emit("disconnect", changed.disconnectData ?? { code: 4900, message: "Disconnected" });
    }
  }

  // A request's parameters as plain data, as the wallet reads them
  // (background/rpc.js): text, numbers, true and false, lists, bytes, and
  // objects that hold what they hold themselves, with nothing on a prototype
  // of their own and no "__proto__" key. Checked here, on the page's own
  // object: posting it to the wallet copies its own fields only, and would
  // hand on a request the site never made (Marek's: a balance request with
  // the account under "__proto__" came to the wallet as {}, and was answered
  // with the connected profile's balance).
  function plainData(value, depth = 0) {
    if (value === null || typeof value !== "object") return typeof value !== "function" && typeof value !== "symbol";
    if (depth > 64) return false;
    if (ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === "[object ArrayBuffer]") return true;
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      return proto === Array.prototype && Object.getOwnPropertySymbols(value).length === 0 && value.every((item) => plainData(item, depth + 1));
    }
    if (proto !== Object.prototype && proto !== null) return false;
    const keys = Reflect.ownKeys(value);
    return keys.every((key) => typeof key === "string" && key !== "__proto__") && keys.every((key) => plainData(value[key], depth + 1));
  }

  async function request({ method, params, expected } = {}) {
    if (!method || typeof method !== "string") {
      throw new Error("Invalid request: method must be a string");
    }
    if (!plainData(params)) {
      const err = new Error("The request's parameters must be plain data.");
      err.code = -32602;
      throw err;
    }
    if (expected !== undefined && !plainData(expected)) {
      const err = new Error("The request's expected context must be plain data.");
      err.code = -32602;
      throw err;
    }

    ensurePushSubscribed();

    const id =
      (crypto.randomUUID && crypto.randomUUID()) ||
      String(Date.now()) + Math.random();

    const msg = {
      target: DUSK_BRIDGE_TARGET,
      walletId: DUSK_WALLET_ID,
      type: "DUSK_RPC_REQUEST",
      id,
      request: expected !== undefined ? { method, params, expected } : { method, params },
    };

    const reqEpoch = stateEpoch;
    const p = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method, reqEpoch });
    });

    window.postMessage(msg, window.location.origin);

    return p;
  }

  function isConnected() {
    return true;
  }

  const provider = {
    isDusk: true,
    request,
    on,
    once,
    removeListener,
    off: removeListener,
    removeAllListeners,
    isConnected,
    get chainId() {
      return state.chainId;
    },
    get node() {
      return state.node ? { ...state.node } : null;
    },
    get profiles() {
      return state.profiles;
    },
    get isAuthorized() {
      return state.isAuthorized;
    },
  };

  function announce() {
    window.dispatchEvent(
      new CustomEvent(DUSK_ANNOUNCE_PROVIDER_EVENT, {
        detail: {
          info: walletInfo,
          provider,
        },
      })
    );
  }

  window.addEventListener(DUSK_REQUEST_PROVIDER_EVENT, announce);

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.target !== DUSK_BRIDGE_TARGET) return;
    if (msg.walletId !== DUSK_WALLET_ID) return;

    if (msg.type === "DUSK_PROVIDER_STATE" && msg.state) {
      stateEpoch += 1;
      applyProviderState(msg.state, { emitEvents: true });
      return;
    }

    if (msg.type === "DUSK_PROVIDER_EVENT") {
      const name = msg.name;
      const data = msg.data;
      if (name === "profilesChanged") {
        stateEpoch += 1;
        setProfiles(data, { emitEvent: true });
        return;
      }
      if (name === "chainChanged") {
        stateEpoch += 1;
        setChainId(data, { emitEvent: true });
        return;
      }
      if (name === "duskNodeChanged") {
        stateEpoch += 1;
        if (data && typeof data.chainId === "string") {
          setChainId(data.chainId, { emitEvent: false });
        }
        setNode(data, { emitEvent: true });
        return;
      }
      if (name === "connect") {
        stateEpoch += 1;
        if (data && typeof data.chainId === "string") {
          setChainId(data.chainId, { emitEvent: false });
        }
        setAuthorized(true, { emitEvent: true, data });
        return;
      }
      if (name === "disconnect") {
        stateEpoch += 1;
        // A site not connected is told nothing of the network.
        applyProviderState(
          { isConnected: false, profiles: [], chainId: null, nodeUrl: null, networkName: "" },
          { emitEvents: true, disconnectData: data }
        );
        return;
      }

      emit(name, data);
      return;
    }

    if (msg.type !== "DUSK_RPC_RESPONSE") return;

    const { id, response } = msg;
    const entry = pending.get(id);
    if (!entry) return;

    pending.delete(id);

    if (response?.error) {
      const err = new Error(response.error.message || "Dusk request failed");
      err.code = response.error.code;
      err.data = response.error.data;
      entry.reject(err);
      return;
    }

    const result = response?.result !== undefined ? response.result : response;
    const m = entry.method;
    const isStaleRead = READ_ONLY_STATE_METHODS.has(m) && entry.reqEpoch !== stateEpoch;
    let stateDiff = null;
    if (!isStaleRead && response?.state && typeof response.state === "object") {
      stateEpoch += 1;
      stateDiff = applyProviderState(response.state, { emitEvents: false }).changed;
    }
    entry.resolve(result);

    if (stateDiff) {
      emitStateDiff(stateDiff);
    } else if (!isStaleRead) {
      if (m === "dusk_requestProfiles" && Array.isArray(result)) {
        stateEpoch += 1;
        setProfiles(result, { emitEvent: true });
      }
      if (m === "dusk_profiles" && Array.isArray(result)) {
        setProfiles(result, { emitEvent: false });
      }
      if (m === "dusk_chainId") {
        setChainId(result, { emitEvent: false });
      }
    }
    if (m === "dusk_disconnect" && result) {
      stateEpoch += 1;
      applyProviderState(
        { isConnected: false, profiles: [], chainId: null, nodeUrl: null, networkName: "" },
        { emitEvents: true }
      );
    }
  });

  // Wallet-specific namespace for debugging / internal use only.
  if (!window.duskWallet) window.duskWallet = provider;

  // Announce immediately so already-listening dApps can discover the provider,
  // and listen for future discovery requests so load order does not matter.
  announce();
})();
