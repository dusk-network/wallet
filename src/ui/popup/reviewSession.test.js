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
