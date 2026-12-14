import { expect, vi } from "vitest";
import { GAS_PRICE_BUSY } from "../../shared/txDefaults.js";
import { pastClickGuard, settle, visibleText } from "../testing/fakeDom.js";
import { click, messages } from "./dom.js";
import { reviewOf } from "../popup/views/sent.js";

// Supply a fresh Review identity on every draw, as the popup router does.
export function mountView(state, ov, views, send, { redraw = true } = {}) {
  const actions = {
    send: vi.fn(send),
    render: vi.fn(async () => {
      if (redraw) draw();
    }),
    showToast: vi.fn(),
    announce: vi.fn(),
  };
  function draw() {
    const view = views[state.route];
    const screen = { state, actions: { ...actions, review: reviewOf(ov, state) } };
    document.body.replaceChildren(...(view ? view(ov, screen) : []));
  }
  draw();
  return { actions, draw };
}

// A single Sozu activation at 2 used to set everyone's price. Only a full
// mempool should raise it, and even then a median of 900 must be capped at 5.
export async function expectReviewPrices(open) {
  async function submit(mempool, price, warning) {
    const { send, confirm } = open({ mempool });
    await settle();
    const note = document.body.querySelector("dusk-gas-editor .gas-busy");
    expect(note ? visibleText(note) : "").toBe(warning);
    if (warning) expect(visibleText(note)).toMatch(/\bbusy\b/i);
    pastClickGuard();
    const button = confirm();
    expect(button).toBeTruthy();
    await click(button);
    expect(messages(send, "DUSK_UI_SEND_TX").map((m) => m.params.gas?.price)).toEqual([price]);
  }
  await submit([{ gasPrice: "2", gasLimit: "6000000" }], "1", "");
  await submit(Array.from({ length: 1000 }, () => ({ gasPrice: "900", gasLimit: "2500000" })), "5", GAS_PRICE_BUSY);
}

export const answerGas = (stats) => async ({ type }) =>
  type === "DUSK_UI_GET_CACHED_GAS_PRICE" ? stats : { ok: true, result: { hash: "ab".repeat(32) } };
