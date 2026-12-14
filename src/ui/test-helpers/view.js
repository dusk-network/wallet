import { vi } from "vitest";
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
