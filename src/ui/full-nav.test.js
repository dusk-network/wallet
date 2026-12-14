import { mountPopupApp } from "./test-helpers/popup.js";
import { flush } from "./test-helpers/dom.js";
import { ACCOUNT, SECOND } from "./test-helpers/wallet.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installPopupDom } from "./testing/fakeDom.js";

vi.mock("../wallet/bus.js", () => ({ send: vi.fn() }));
vi.mock("../shared/duskNames.js", async (importOriginal) => ({
  ...(await importOriginal()),
  lookupPrimaryName: vi.fn(async () => null),
}));
vi.mock("../shared/vault.js", async (importOriginal) => ({
  ...(await importOriginal()),
  loadVault: vi.fn(async () => ({ v: 1 })),
  unlockVault: vi.fn(async () => ({ wallets: [{ id: "w1", n: 1, mnemonic: "mnemonic" }] })),
}));
vi.mock("../background/engineHost.js", () => {
  const status = async () => ({ isUnlocked: false, accounts: [], addresses: [], selectedAccountIndex: 0 });
  return {
    engineCall: vi.fn(async (method) => (method === "engine_unlock" ? { accounts: ["acct0"] } : method === "engine_walletId" ? "acct0" : true)),
    ensureEngineConfigured: vi.fn(async () => true),
    getEngineStatus: vi.fn(status),
    getEngineStatusStrict: vi.fn(status),
    handleEngineReady: vi.fn(),
    invalidateEngineConfig: vi.fn(),
    onEngineClosed: vi.fn(),
  };
});

afterEach(() => vi.unstubAllGlobals());

// The popup on Home, unlocked with two profiles. The wallet's own state is `wallet`: what its overview says, and what
// it answers a page that still shows it unlocked. `hears` gives the page a message of the background's.
async function popupUnlocked() {
  const dom = installPopupDom({ pill: false });
  const wallet = { unlocked: true };
  const answer = async (message) => {
    const open = { accounts: [ACCOUNT, SECOND], accountCount: 2, selectedAccountIndex: 0, balance: { value: "1047700000" }, activeOrigin: "https://app.example", activeConnected: true };
    if (message.type === "DUSK_UI_OVERVIEW") {
      return { hasVault: true, isUnlocked: wallet.unlocked, networkName: "Testnet", nodeUrl: "https://testnet.nodes.dusk.network", ...(wallet.unlocked ? open : { accounts: [], balance: null }) };
    }
    const needsUnlock = message.type === "DUSK_UI_SET_ACCOUNT_INDEX" || message.type === "DUSK_UI_DISCONNECT_ORIGIN";
    return wallet.unlocked || !needsUnlock ? {} : { error: { message: "Wallet locked" } };
  };
  const { deliver } = await mountPopupApp(dom, { browser: {}, answer });
  const { body } = dom.document;
  return {
    body,
    wallet,
    hears: async (message) => {
      deliver(message);
      await flush();
    },
    balance: () => body.querySelector("#app .balance-amount")?.textContent ?? null,
    unlockAsked: () => Boolean(body.querySelector("#app input[type=password]")),
  };
}

describe("the pages' lock state", () => {
  it("asks for the unlock, and shows no balance, as the background says it locked, and opens as it says it unlocked", async () => {
    const t = await popupUnlocked();
    expect([t.balance(), t.unlockAsked()]).toEqual(["1.0477 DUSK", false]);

    t.wallet.unlocked = false;
    await t.hears({ type: "DUSK_UI_LOCK_STATE", isUnlocked: false, reason: "auto_lock" });
    expect([t.balance(), t.unlockAsked()]).toEqual([null, true]);

    // Unlocked in another window.
    t.wallet.unlocked = true;
    await t.hears({ type: "DUSK_UI_LOCK_STATE", isUnlocked: true, reason: "unlock" });
    expect([t.balance(), t.unlockAsked()]).toEqual(["1.0477 DUSK", false]);
  });

  it.each([
    [
      "a profile is picked",
      (body) => {
        body.querySelector("#header-actions [aria-haspopup=menu]").click();
        body.querySelectorAll(".acct-menu [role=menuitemradio]").find((row) => row.getAttribute("aria-checked") === "false").click();
      },
      [],
    ],
    ["its site is disconnected", (body) => body.querySelector(".site-bar button").click(), ["Wallet locked"]],
  ])("asks for the unlock when %s in a wallet that locked unheard", async (_, press, toasts) => {
    const t = await popupUnlocked();
    t.wallet.unlocked = false;
    press(t.body);
    await flush();
    expect([t.balance(), t.unlockAsked()]).toEqual([null, true]);
    expect(t.body.querySelectorAll(".toast").map((el) => el.textContent)).toEqual(toasts);
  });

  it("is told by the background when one page unlocks the wallet", async () => {
    const told = [];
    let listener = null;
    const event = { addListener: () => {} };
    vi.stubGlobal("browser", {
      runtime: {
        id: "dusk-wallet",
        getManifest: () => ({ version: "0.0.0" }),
        getURL: (path) => `chrome-extension://dusk-wallet/${path ?? ""}`,
        sendMessage: async (message) => void told.push(message),
        onMessage: { addListener: (fn) => (listener = fn) },
        onInstalled: event,
        onConnect: event,
      },
    });
    vi.resetModules();
    await import("../background/index.js");
    const answer = await new Promise((resolve) =>
      listener({ type: "DUSK_UI_UNLOCK", password: "pw" }, { id: "dusk-wallet", url: "chrome-extension://dusk-wallet/popup.html" }, resolve)
    );
    await flush();
    expect(answer).toMatchObject({ ok: true });
    expect(told.filter(({ type }) => type === "DUSK_UI_LOCK_STATE")).toEqual([{ type: "DUSK_UI_LOCK_STATE", isUnlocked: true, reason: "unlock" }]);
  });
});
