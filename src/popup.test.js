import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { installPopupDom } from "./ui/testing/fakeDom.js";

// The page's modules, as they load; the app's held till a test lets it go.
const loaded = [];
const module = (name, exports) => async () => {
  loaded.push(name);
  return exports;
};

describe("the wallet page's start", () => {
  let dom, app, mountPopup;
  beforeEach(() => {
    dom = installPopupDom();
    app = Promise.withResolvers();
    mountPopup = vi.fn();
    loaded.length = 0;
    vi.resetModules();
    vi.doMock("./wallet/localBus.js", module("localBus", {}));
    vi.doMock("./ui/lib/oldWorker.js", module("oldWorker", { reloadOldWorker: async () => {} }));
    vi.doMock("./ui/popup/app.js", async () => {
      loaded.push("app");
      await app.promise;
      return { mountPopup };
    });
  });
  afterEach(() => {
    app.resolve();
    vi.doUnmock("./wallet/localBus.js");
    vi.doUnmock("./ui/lib/oldWorker.js");
    vi.doUnmock("./ui/popup/app.js");
    vi.unstubAllGlobals();
  });
  const start = async ({ backend, framed = false }) => {
    vi.stubGlobal("__DUSK_BACKEND__", backend);
    dom.window.self = dom.window;
    dom.window.top = framed ? {} : dom.window;
    await import("./popup.js");
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it("loads the local backend alongside the app, not after it", async () => {
    await start({ backend: "local" });
    expect(loaded.toSorted()).toEqual(["app", "localBus", "oldWorker"]);
    expect(mountPopup).not.toHaveBeenCalled();
    app.resolve();
    await vi.waitFor(() => expect(mountPopup).toHaveBeenCalledOnce());
  });

  it("loads nothing of the wallet inside another site's frame", async () => {
    await start({ backend: "local", framed: true });
    expect(loaded).toEqual([]);
    expect(dom.app.textContent).toContain("Open Dusk Wallet in its own tab");
  });

  it("leaves the local backend out of the extension", async () => {
    await start({ backend: "extension" });
    expect(loaded.toSorted()).toEqual(["app", "oldWorker"]);
  });
});
