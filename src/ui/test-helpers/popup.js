import { beforeAll, vi } from "vitest";
import { installPopupDom } from "../testing/fakeDom.js";
import { flush, messages } from "./dom.js";

// Warm the popup module graph outside the first test's 5 s budget on busy runners.
export function warmPopup() {
  beforeAll(async () => {
    installPopupDom();
    await import("../popup/app.js");
    vi.clearAllMocks();
  }, 20_000);
}

// The extension sends messages synchronously. Tests choose when to wait for a redraw.
export async function mountPopupApp(dom, { initial, answer, browser, turns }) {
  let listener;
  if (browser) {
    vi.stubGlobal("browser", {
      runtime: { id: "dusk-wallet", sendMessage: () => {}, onMessage: { addListener: (fn) => (listener = fn) } },
      ...browser,
    });
  }
  vi.resetModules();
  const { send } = await import("../../wallet/bus.js");
  send.mockReset().mockImplementation(answer);
  const { state } = await import("../popup/state.js");
  Object.assign(state, initial);
  const { render } = await import("../popup/app.js");
  await render();
  await flush(turns);
  return {
    dom, app: dom.app, state, render, send,
    deliver: (message, sender = {}, reply = () => {}) => listener(message, sender, reply),
    asked: (type) => messages(send, type),
  };
}
