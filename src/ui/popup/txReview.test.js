import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The fake DOM goes before the Review: it defines HTMLElement for the gas editor.
import { fakeEvent, installFakeDom, pastClickGuard, press, settle } from "../testing/fakeDom.js";
import { TX_KIND } from "../../shared/constants.js";
import { screenShown } from "../lib/clickGuard.js";
import { txReview } from "./txReview.js";

const ACCOUNT = "account-of-profile-1";
const OWN_GAS = { limit: "5000000", price: "1" };
const dusk = (n) => BigInt(n) * 1_000_000_000n;

let body;
beforeEach(() => {
  body = installFakeDom().document.body;
});
afterEach(() => {
  vi.useRealTimers();
});

// A Review of sending 10 of 100 DUSK, on screen and past its first moment.
// `sendTx` answers the wallet's send; what's in `over` goes to txReview.
async function review({ sendTx = async () => ({ ok: true, result: { hash: "ab".repeat(32) } }), ...over } = {}) {
  const context = {};
  const state = { route: "review", context };
  const actions = {
    review: { context, walletId: ACCOUNT, accounts: [ACCOUNT], profileIndex: 0, nodeUrl: "https://testnet.nodes.dusk.network" },
    send: vi.fn(async (message) => {
      if (message.type === "DUSK_UI_GET_CACHED_GAS_PRICE") return { min: "1", median: "1", max: "1" };
      if (message.type === "DUSK_UI_SEND_TX") return sendTx(message);
      return {};
    }),
    render: vi.fn(async () => {}),
    showToast: vi.fn(),
  };
  const draft = {};
  const { nav, gasEditor, end } = txReview({
    state,
    actions,
    ov: { accounts: [ACCOUNT] },
    draft,
    formRoute: "form",
    confirmText: "Send 10 DUSK",
    gas: { kind: TX_KIND.TRANSFER, gasOpts: { privacy: "public" }, amountLux: dusk(10).toString() },
    pays: { availableLux: dusk(100), sendsLux: dusk(10) },
    send: (gas, capGas) => ({ message: { params: { gas } }, summary: { title: "Sent", capGas }, backRoute: "review" }),
    ...over,
  });
  body.replaceChildren(nav, gasEditor, end());
  await settle();
  pastClickGuard();
  const confirm = body.querySelector(".review-actions .btn-primary");
  const gasPriceInput = () => {
    const el = gasEditor.querySelector('input[placeholder="Gas price"]');
    expect(el).not.toBeNull();
    return el;
  };
  return {
    state,
    draft,
    actions,
    gasEditor,
    confirm,
    gasPriceInput,
    // The click an Enter or a double-click queued before Confirm went off still arrives.
    click: async () => {
      confirm.dispatchEvent(fakeEvent("click"));
      await settle();
    },
    sent: () => actions.send.mock.calls.map(([m]) => m).filter((m) => m.type === "DUSK_UI_SEND_TX"),
  };
}

describe("a Review's Confirm", () => {
  it("sends once for a double-click, and keeps the gas it went with on the draft", async () => {
    const t = await review({ sendTx: () => new Promise(() => {}) });
    t.gasEditor.setGas({ limit: "3000000", price: "2" });
    t.confirm.click();
    t.confirm.click();
    await settle();
    expect(t.sent().map((m) => m.params.gas)).toEqual([{ limit: "3000000", price: "2" }]);
    expect(t.draft.gas).toEqual({ limit: "3000000", price: "2" });
    expect(t.state.sent.feeCapLux).toBe("6000000");
  });

  it("ignores a click in the moment the Review comes up", async () => {
    const t = await review();
    screenShown();
    await t.click();
    expect(t.sent()).toEqual([]);
    pastClickGuard();
    await t.click();
    expect(t.sent()).toHaveLength(1);
  });

  it("sends nothing for a click that still arrives while the balance doesn't cover it", async () => {
    const t = await review({ pays: { availableLux: dusk(10), sendsLux: dusk(10) } });
    expect(t.confirm.disabled).toBe(true);
    await t.click();
    expect(t.sent()).toEqual([]);
  });

  it("sends nothing, by a click that still arrives or Enter in a gas field, while something else holds it", async () => {
    const t = await review({ ready: () => false });
    expect(t.confirm.disabled).toBe(true);
    await t.click();
    press(t.gasPriceInput(), "Enter");
    await settle();
    expect(t.sent()).toEqual([]);
  });

  it("sends nothing on gas that won't do, says why and stays on", async () => {
    const t = await review();
    t.gasEditor.setGas({ limit: "3000000", price: "" });
    t.confirm.disabled = false;
    await t.click();
    expect(t.sent()).toEqual([]);
    expect(body.querySelector(".review-actions > .field-error").textContent).not.toBe("");
    expect([t.confirm.disabled, t.state.route]).toEqual([false, "review"]);
  });

  it("reads and keeps no gas when what's pressed isn't this Review any more", async () => {
    const beforeSend = vi.fn(async () => true);
    const t = await review({ onPress: () => false, beforeSend });
    t.gasEditor.setGas({ limit: "3000000", price: "2" });
    await t.click();
    expect(t.draft).toEqual({});
    expect(beforeSend).not.toHaveBeenCalled();
    expect([t.sent(), t.confirm.disabled]).toEqual([[], false]);
  });

  it("sends nothing until its last check says so, with the gas kept and Confirm off meanwhile", async () => {
    let answer;
    const t = await review({ beforeSend: () => new Promise((resolve) => (answer = resolve)) });
    t.gasEditor.setGas({ limit: "3000000", price: "2" });
    await t.click();
    expect([t.sent(), t.confirm.disabled, t.draft.gas]).toEqual([[], true, { limit: "3000000", price: "2" }]);
    // A delayed gas-fee refresh while beforeSend is pending must not re-enable Confirm or allow a duplicate submit.
    t.gasEditor.dispatchEvent(fakeEvent("dusk-gas-fee", { detail: { feeLux: 6_000_000n } }));
    expect(t.confirm.disabled).toBe(true);
    await t.click();
    press(t.gasPriceInput(), "Enter");
    await settle();
    expect(t.sent()).toEqual([]);
    // When beforeSend returns false (e.g., terms changed and redraw is pending), this Review stays locked.
    answer(false);
    await settle();
    expect([t.sent(), t.state.route, t.confirm.disabled]).toEqual([[], "review", true]);
    t.gasEditor.dispatchEvent(fakeEvent("dusk-gas-fee", { detail: { feeLux: 6_000_000n } }));
    expect(t.confirm.disabled).toBe(true);
    await t.click();
    press(t.gasPriceInput(), "Enter");
    await settle();
    expect(t.sent()).toEqual([]);
  });

  it("keeps Confirm locked across delayed gas refreshes during submission so only one send fires", async () => {
    let finishSend;
    const t = await review({ sendTx: () => new Promise((resolve) => (finishSend = resolve)) });
    await t.click();
    expect([t.sent().length, t.confirm.disabled]).toEqual([1, true]);
    t.gasEditor.dispatchEvent(fakeEvent("dusk-gas-fee", { detail: { feeLux: 2_500_000n } }));
    expect(t.confirm.disabled).toBe(true);
    await t.click();
    press(t.gasPriceInput(), "Enter");
    await settle();
    expect(t.sent()).toHaveLength(1);
    finishSend({ ok: true, result: { hash: "cd".repeat(32) } });
    await settle();
    expect(t.confirm.disabled).toBe(true);
  });

  it("keeps Confirm locked while the send-password prompt is open and unlocks it if cancelled", async () => {
    const t = await review();
    t.state.overview = { sendPasswordLimit: "0" };
    t.actions.send.mockImplementation(async (message) => {
      if (message.type === "DUSK_UI_GET_CACHED_GAS_PRICE") return { min: "1", median: "1", max: "1" };
      if (message.type === "DUSK_UI_SEND_PASSWORD_ASKS") return { ok: true, result: { limit: "0", always: true } };
      if (message.type === "DUSK_UI_SEND_TX") return { ok: true, result: { hash: "ef".repeat(32) } };
      return {};
    });
    await t.click();
    expect(body.querySelector(".send-password")).not.toBeNull();
    expect(t.confirm.disabled).toBe(true);
    t.gasEditor.dispatchEvent(fakeEvent("dusk-gas-fee", { detail: { feeLux: 2_500_000n } }));
    expect(t.confirm.disabled).toBe(true);
    await t.click();
    press(t.gasPriceInput(), "Enter");
    await settle();
    expect(body.querySelectorAll(".send-password")).toHaveLength(1);
    expect(t.sent()).toEqual([]);

    // Cancelling the password prompt leaves the user on Review with Confirm usable again.
    body.querySelector(".send-password [data-back]").click();
    await settle();
    expect([t.sent(), t.state.route, t.confirm.disabled]).toEqual([[], "review", false]);
  });

  it("keeps Confirm locked across a Review redraw while awaiting send-password check so only one send fires", async () => {
    let finishCheck;
    const draft = {};
    const t = await review({ draft });
    t.state.overview = { sendPasswordLimit: "10000000000" };
    t.actions.send.mockImplementation(async (message) => {
      if (message.type === "DUSK_UI_GET_CACHED_GAS_PRICE") return { min: "1", median: "1", max: "1" };
      if (message.type === "DUSK_UI_SEND_PASSWORD_ASKS") return new Promise((resolve) => (finishCheck = resolve));
      if (message.type === "DUSK_UI_SEND_TX") return { ok: true, result: { hash: "11".repeat(32) } };
      return {};
    });

    await t.click();
    expect([t.sent(), t.confirm.disabled]).toEqual([[], true]);

    // Simulate a background redraw (e.g. an earlier payment completing) remounting Review for the same draft.
    const redrawn = txReview({
      state: t.state,
      actions: t.actions,
      ov: { accounts: [ACCOUNT] },
      draft,
      formRoute: "form",
      confirmText: "Send 10 DUSK",
      gas: { kind: TX_KIND.TRANSFER, gasOpts: { privacy: "public" }, amountLux: dusk(10).toString() },
      pays: { availableLux: dusk(100), sendsLux: dusk(10) },
      send: (gas, capGas) => ({ message: { params: { gas } }, summary: { title: "Sent", capGas }, backRoute: "review" }),
    });
    body.replaceChildren(redrawn.nav, redrawn.gasEditor, redrawn.end());
    await settle();
    pastClickGuard();
    const redrawnConfirm = body.querySelector(".review-actions .btn-primary");
    expect(redrawnConfirm.disabled).toBe(true);
    redrawn.gasEditor.dispatchEvent(fakeEvent("dusk-gas-fee", { detail: { feeLux: 2_500_000n } }));
    expect(redrawnConfirm.disabled).toBe(true);
    redrawnConfirm.dispatchEvent(fakeEvent("click"));
    press(redrawn.gasEditor.querySelector('input[placeholder="Gas price"]'), "Enter");
    await settle();
    expect(t.sent()).toEqual([]);

    // Once the password check says no prompt is needed, only the original single send goes out.
    finishCheck({ ok: true, result: null });
    await settle();
    expect(t.sent()).toHaveLength(1);
  });

  it("re-enables a redrawn Review's Confirm if the send-password prompt is cancelled after a background redraw", async () => {
    const draft = {};
    const t = await review({ draft });
    t.state.overview = { sendPasswordLimit: "0" };
    t.actions.send.mockImplementation(async (message) => {
      if (message.type === "DUSK_UI_GET_CACHED_GAS_PRICE") return { min: "1", median: "1", max: "1" };
      if (message.type === "DUSK_UI_SEND_PASSWORD_ASKS") return { ok: true, result: { limit: "0", always: true } };
      if (message.type === "DUSK_UI_SEND_TX") return { ok: true, result: { hash: "22".repeat(32) } };
      return {};
    });

    await t.click();
    const dialog = body.querySelector(".send-password");
    expect(dialog).not.toBeNull();

    // A background redraw replaces the Review underneath the still-open password dialog.
    const redrawn = txReview({
      state: t.state,
      actions: t.actions,
      ov: { accounts: [ACCOUNT] },
      draft,
      formRoute: "form",
      confirmText: "Send 10 DUSK",
      gas: { kind: TX_KIND.TRANSFER, gasOpts: { privacy: "public" }, amountLux: dusk(10).toString() },
      pays: { availableLux: dusk(100), sendsLux: dusk(10) },
      send: (gas, capGas) => ({ message: { params: { gas } }, summary: { title: "Sent", capGas }, backRoute: "review" }),
    });
    body.replaceChildren(redrawn.nav, redrawn.gasEditor, redrawn.end(), dialog);
    await settle();
    const redrawnConfirm = body.querySelector(".review-actions .btn-primary");
    expect(redrawnConfirm.disabled).toBe(true);

    // Cancelling the dialog unlocks the currently mounted redrawn Confirm.
    dialog.querySelector("[data-back]").click();
    await settle();
    expect([t.sent(), redrawnConfirm.disabled]).toEqual([[], false]);
  });

  it("counts the fee of gas left empty by the call's own gas where it has one, and sends none", async () => {
    const capped = async (over) => {
      const t = await review(over);
      t.gasEditor.setGas({ limit: "", price: "" });
      t.confirm.disabled = false;
      await t.click();
      expect(t.sent()).toHaveLength(1);
      expect(t.sent()[0].params.gas).toBeUndefined();
      return [t.state.sent.capGas, t.state.sent.feeCapLux];
    };
    expect(await capped({ emptyGas: () => OWN_GAS })).toEqual([OWN_GAS, "5000000"]);
    // Without one, by the wallet's default for the transaction.
    const [cap, fee] = await capped({});
    expect(cap).not.toEqual(OWN_GAS);
    expect(fee).toBe((BigInt(cap.limit) * BigInt(cap.price)).toString());
  });

  it("goes back to the form with the draft", async () => {
    const t = await review();
    body.querySelector(".subnav-back").click();
    expect(t.state.route).toBe("form");
    expect(t.actions.render).toHaveBeenCalled();
  });
});
