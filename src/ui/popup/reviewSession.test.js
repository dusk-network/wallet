import { expect, it, vi } from "vitest";
import { invalidateReview, reviewSession } from "./reviewSession.js";

it.each([
  ["Back", (state) => { state.route = "form"; }],
  ["context switch", (state) => { state.context = {}; }],
  ["Stay after Leave prompt", invalidateReview],
  ["discard", (state) => invalidateReview(state, { clearDraft: true })],
  ["replacement draft", (state) => reviewSession({ state, draft: {} })],
])("blocks submission after %s while terms are pending", async (_, leave) => {
  const state = { route: "review", context: {} };
  const terms = Promise.withResolvers();
  const submit = vi.fn();
  const options = {
    state, draft: {}, ready: () => true, covered: () => true, draw: vi.fn(),
    readGas: () => undefined, capFor: () => null, send: () => ({}), submit,
    beforeSend: () => terms.promise,
  };
  const pending = reviewSession(options).confirm();
  const redraw = reviewSession(options);
  expect(redraw.canSend()).toBe(false);
  leave(state);
  terms.resolve(true);
  await pending;
  expect(submit).not.toHaveBeenCalled();
});

it("prunes disconnected views on redraw instead of retaining detached closures", async () => {
  const state = { route: "review", context: {} };
  const draft = {};
  const detachedDraws = [];
  let mounted = -1;
  for (let i = 0; i < 20; i++) {
    const draw = vi.fn();
    detachedDraws.push(draw);
    reviewSession({
      state, draft, ready: () => true, covered: () => true, draw,
      connected: () => mounted === i,
      readGas: () => undefined, capFor: () => null, send: () => ({}), submit: vi.fn(async () => false),
    });
    mounted = i;
  }
  const latestDraw = vi.fn();
  const latest = reviewSession({
    state, draft, ready: () => true, covered: () => true, draw: latestDraw,
    connected: () => true,
    readGas: () => undefined, capFor: () => null, send: () => ({}), submit: vi.fn(async () => false),
  });
  await latest.confirm();
  expect(latestDraw).toHaveBeenCalled();
  // Earlier detached views (0..18) were pruned during redraw registration; only the active view is driven.
  expect(detachedDraws.slice(0, 19).every((fn) => fn.mock.calls.length === 0)).toBe(true);
});
