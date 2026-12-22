import { restoreDom } from "../test-helpers/dom.js";
import { mountPopupApp, warmPopup } from "../test-helpers/popup.js";
import { ACCOUNT, makeOverview } from "../test-helpers/wallet.js";
import { WALLET_MESSAGE_EVENT } from "../../shared/constants.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";

import fixture from "../../shared/fixtures/activity-testnet.json";
import { fakeArchive } from "../../shared/fixtures/fakeArchive.js";
import { installPopupDom, isShown, settle, visibleText } from "../testing/fakeDom.js";

warmPopup();

vi.mock("../../wallet/bus.js", () => ({ send: vi.fn() }));
vi.mock("../../shared/duskNames.js", async (importOriginal) => ({
  ...(await importOriginal()),
  lookupPrimaryName: vi.fn(async () => null),
  lookupRecipientNames: vi.fn(async () => new Map()),
}));

afterEach(restoreDom);

describe("switching network from the header", () => {
  it("names the network it's still on when the switch fails", async () => {
    const dom = installPopupDom();
    const { pill } = dom;
    const label = pill.querySelector(".network-pill__label");

    vi.resetModules();
    const { send } = await import("../../wallet/bus.js");
    send.mockImplementation(async (message) => {
      if (message.type === "DUSK_UI_OVERVIEW")
        return {
          hasVault: true,
          isUnlocked: true,
          networkName: "Testnet",
          nodeUrl: "https://testnet.nodes.dusk.network",
          accounts: [ACCOUNT],
          selectedAccountIndex: 0,
          balance: { value: "0" },
        };
      if (message.type === "DUSK_UI_SET_NODE_URL") return { error: { message: "Couldn't reach the node" } };
      return {};
    });
    const { render } = await import("./app.js");
    await render();
    await settle();
    expect(label.textContent).toBe("Testnet");

    pill.click();
    const item = dom.document.body
      .querySelectorAll(".net-menu [role=menuitemradio]")
      .find((el) => el.querySelector(".net-menu-item-label").textContent === "Mainnet");
    item.click();
    await settle();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "DUSK_UI_SET_NODE_URL" }));
    expect(label.textContent).toBe("Testnet");
    // What the wallet said, passed on.
    expect(dom.document.body.querySelector(".toast")?.textContent).toContain("Couldn't reach the node");
  });
});

describe("a node that answers again before the balance does", () => {
  it("says it's back at once, and that the balance may be out of date till one is read", async () => {
    // Astra's: back online, the balance read before the node went silent showed as current while its read still hung.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dom = installPopupDom();
    const { pill, app } = dom;

    vi.stubGlobal("navigator", { ...globalThis.navigator, language: "en-US", onLine: true });
    vi.resetModules();
    const { send } = await import("../../wallet/bus.js");
    const NODE = "https://testnet.nodes.dusk.network";
    // `silent`: the node doesn't answer its check; `held`: the balance reads waiting on it.
    let silent = false;
    let holding = false;
    const held = [];
    const overview = { hasVault: true, isUnlocked: true, networkName: "Testnet", nodeUrl: NODE, accounts: [ACCOUNT], selectedAccountIndex: 0, txs: [], shieldedSync: { state: "done", notes: 1 } };
    const read = (lux) => ({ ...overview, balance: { value: lux }, shieldedBalance: { value: "0", spendable: "0" }, networkStatus: { nodeStatus: "online", nodeUrl: NODE } });
    send.mockReset();
    send.mockImplementation(async (message) => {
      if (message.type === "DUSK_UI_OVERVIEW") return holding ? new Promise((resolve) => held.push(resolve)) : read("1047700000");
      if (message.type === "DUSK_UI_CHECK_NODE") return { ok: true, networkStatus: { nodeStatus: silent ? "offline" : "online", nodeUrl: NODE } };
      return {};
    });
    const reads = () => send.mock.calls.filter(([m]) => m.type === "DUSK_UI_OVERVIEW").length;
    // The line under the network's name while the node can't be reached (header.js), and its dot.
    const words = () => {
      const el = dom.document.querySelector(".network-word");
      return el && !el.hidden ? el.textContent : "";
    };
    const offline = () => (pill.querySelector(".net-status-dot")?.className ?? "").includes("net-status--offline");
    // The balance shown, and what's said of it under it (home.js balance-stale): that it may be out of date, never
    // that it's current; "" where nothing is said.
    const balance = () => app.querySelector(".balance-amount").textContent;
    // The note as the screen shows it: "" while it's hidden or not there.
    const note = () => {
      const el = app.querySelector(".balance-stale");
      return el && isShown(el) ? visibleText(el) : "";
    };
    const maybeOutOfDate = () => {
      expect(note()).toMatch(/may be out of date/i);
      expect(note()).not.toMatch(/\bcurrent\b|up to date/i);
    };
    try {
      const { render } = await import("./app.js");
      await render();
      await settle();
      expect([balance(), note()]).toEqual(["1.0477 DUSK", ""]);

      // The node goes silent, and holds the balance's reads: said, of the network, not of the browser, and the
      // balance read last kept, said to be maybe out of date.
      silent = true;
      holding = true;
      vi.advanceTimersByTime(15_000);
      await vi.waitFor(() => expect(words()).toMatch(/network/i));
      expect([offline(), balance()]).toEqual([true, "1.0477 DUSK"]);
      maybeOutOfDate();

      // It answers its check again, the balance's read still held: back at once, the balance still maybe out of date.
      silent = false;
      const before = reads();
      vi.advanceTimersByTime(15_000);
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
      await settle();
      expect([words(), offline(), balance()]).toEqual(["", false, "1.0477 DUSK"]);
      maybeOutOfDate();

      // A balance read since: shown, and no longer said to be out of date.
      holding = false;
      for (const resolve of held.splice(0)) resolve(read("2000000000"));
      await vi.waitFor(() => expect(balance()).toBe("2 DUSK"));
      expect(note()).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("money coming in while the wallet shows", () => {
  // The page with the wallet's Home, its history kept on this device, the
  // archive answering from the recorded Testnet history, and the history and
  // balance read again every `every` milliseconds while the wallet shows.
  async function home(every) {
    const dom = installPopupDom();
    vi.stubGlobal("navigator", { ...globalThis.navigator, language: "en-US", onLine: true });
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const [account] = Object.keys(fixture.accounts);
    const accounts = structuredClone(fixture.accounts);
    const archive = fakeArchive({ accounts });
    vi.resetModules();
    vi.doMock("./views/requests.js", async (importOriginal) => ({ ...(await importOriginal()), LOOK_MS: every }));
    const { send } = await import("../../wallet/bus.js");
    const chain = { lux: 1_047_700_000n };
    send.mockReset();
    send.mockImplementation(async (message) =>
      message.type === "DUSK_UI_OVERVIEW"
        ? {
            hasVault: true,
            isUnlocked: true,
            networkName: "Testnet",
            nodeUrl: fixture.nodeUrl,
            accounts: [account],
            selectedAccountIndex: 0,
            txs: [],
            balance: { value: String(chain.lux) },
            shieldedBalance: { value: "0", spendable: "0" },
            shieldedSync: { state: "done", notes: 1 },
          }
        : {}
    );
    const { state } = await import("./state.js");
    const { render } = await import("./app.js");
    const app = dom.document.getElementById("app");
    // A payment of `lux` from someone else, in the block after the last final one, final now.
    const paid = (lux, origin) => {
      const block = archive.finalized + 1;
      accounts[account].receiver.push({
        block_height: block,
        origin,
        events: [{ target: fixture.accounts[account].receiver[0].events[0].target, topic: "moonlight", reverted: false, data: { sender: fixture.accounts[account].receiver[0].events[0].data.sender, receiver: account, value: String(lux), memo: "", refund_info: null } }],
      });
      archive.finalized = block;
      chain.lux += lux;
    };
    // Activity's rows on Home, each by its amount with its sign ("+0.01 DUSK"), "" for one without.
    const amounts = () => app.querySelectorAll(".tx-row").map((row) => row.querySelector(".tx-amount")?.textContent ?? "");
    const balance = () => app.querySelector(".balance-amount").textContent;
    return { amounts, app, archive, balance, chain, paid, render, send, state };
  }

  afterEach(() => vi.doUnmock("./views/requests.js"));

  it("shows by itself, in the balance and in Activity alike, without a Refresh", async () => {
    // Sofía's: a client paid 0.01 while the app showed Home; for almost three minutes neither the balance nor
    // Activity moved, nothing said so, and Refresh brought the balance but not the payment.
    const view = await home(40);
    try {
      await view.render();
      await vi.waitFor(() => expect(view.amounts()).toHaveLength(4), { timeout: 3_000 });
      expect(view.balance()).toBe("1.0477 DUSK");
      expect(view.amounts()).not.toContain("+0.01 DUSK");

      view.paid(10_000_000n, "c1".repeat(32));

      // Nothing pressed: the balance and Activity both have it, as money that came in.
      await vi.waitFor(() => expect(view.balance()).toBe("1.0577 DUSK"), { timeout: 3_000 });
      await vi.waitFor(() => expect(view.amounts()).toHaveLength(5), { timeout: 3_000 });
      expect(view.amounts().filter((amount) => amount === "+0.01 DUSK")).toHaveLength(1);
    } finally {
      // Off Home, as a popup closed: nothing more is read.
      view.state.route = "options";
    }
  });

  it("has Refresh read the history along with the balance", async () => {
    // Sofía's: Refresh made the balance right; the payment came into Activity only minutes later, after another send.
    const view = await home(60 * 60_000);
    try {
      await view.render();
      await vi.waitFor(() => expect(view.amounts()).toHaveLength(4), { timeout: 3_000 });
      expect(view.amounts()).not.toContain("+0.03 DUSK");

      view.paid(30_000_000n, "c2".repeat(32));
      view.app.querySelector("button.balance-refresh").click();

      await vi.waitFor(() => expect(view.balance()).toBe("1.0777 DUSK"), { timeout: 3_000 });
      await vi.waitFor(() => expect(view.amounts()).toHaveLength(5), { timeout: 3_000 });
      expect(view.amounts().filter((amount) => amount === "+0.03 DUSK")).toHaveLength(1);
    } finally {
      view.state.route = "options";
    }
  });
});

describe("a shielded scan that ends while Home shows", () => {
  const idle = { state: "idle", progress: 0, notes: 0, cursorBookmark: "0", cursorBlock: "0", lastError: "" };
  const done = { ...idle, state: "done", progress: 1, cursorBookmark: "9", cursorBlock: "90" };
  const failed = { ...idle, state: "error", progress: 0.3, cursorBookmark: "5", cursorBlock: "50", lastError: "Node did not provide notes" };

  // Home as `shielded.sync` has it, pushed to as the extension is, or as the web and the app are.
  async function home(platform, sync) {
    const shielded = { sync };
    const read = () => makeOverview({ balance: { value: "1" }, shieldedBalance: { value: "0", spendable: "0" }, shieldedSync: { ...shielded.sync }, txs: [] });
    const t = await mountPopupApp(installPopupDom(), {
      initial: { route: "home", addressBook: { loaded: true, items: [] } },
      browser: platform === "extension" ? {} : undefined,
      answer: async ({ type }) => (type === "DUSK_UI_OVERVIEW" ? (shielded.held ? new Promise((resolve) => (shielded.answer = () => resolve(read()))) : read()) : {}),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reads = t.asked("DUSK_UI_OVERVIEW").length;
    const tell = (status) => {
      shielded.sync = status;
      const message = { type: "DUSK_UI_SHIELDED_STATUS", status: { ...status } };
      if (platform === "extension") t.deliver(message);
      else t.dom.window.dispatchEvent(new CustomEvent(WALLET_MESSAGE_EVENT, { detail: message }));
    };
    return Object.assign(t, {
      shielded,
      tell,
      push: async (status) => {
        tell(status);
        await vi.advanceTimersByTimeAsync(600);
      },
      reads: () => t.asked("DUSK_UI_OVERVIEW").length - reads,
      row: () => visibleText(t.app),
    });
  }

  describe.each(["extension", "web and app"])("%s", (platform) => {
    it("shows the 0 it came to, read once however often it's said", async () => {
      const t = await home(platform, idle);
      expect(t.row()).toMatch(/reading…/i);
      await t.push(done);
      expect(t.row()).not.toMatch(/reading…|Syncing/i);
      expect(t.reads()).toBe(1);
      await t.push(done);
      expect(t.reads()).toBe(1);
    });

    it("says it failed, and reads again only for one that got further", async () => {
      const t = await home(platform, idle);
      await t.push(failed);
      expect(t.row()).toContain("Sync failed");
      expect(t.reads()).toBe(1);
      // The try that read began fails the same way, having read ahead another distance.
      await t.push({ ...failed, progress: 0.7, cursorBlock: "70" });
      expect(t.reads()).toBe(1);
      await t.push({ ...failed, cursorBookmark: "8" });
      expect(t.reads()).toBe(2);
    });

    it("isn't read again when the overview under way says it itself", async () => {
      const t = await home(platform, idle);
      t.shielded.held = true;
      const drawn = t.render({ forceRefresh: true });
      await vi.advanceTimersByTimeAsync(0);
      t.tell(done);
      t.shielded.answer();
      await drawn;
      await vi.advanceTimersByTimeAsync(600);
      expect(t.reads()).toBe(1);
      expect(t.row()).not.toMatch(/reading…|Syncing/i);
    });
  });
});
