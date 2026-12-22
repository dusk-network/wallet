import { beforeEach, describe, expect, it, vi } from "vitest";

const tabsQueryMock = vi.fn();
vi.mock("../../platform/extensionApi.js", () => ({
  tabsQuery: (...args) => tabsQueryMock(...args),
}));
vi.mock("./env.js", () => ({
  isPopupView: false,
  isOptionsPage: false,
  isFullView: false,
  fixedOrigin: null,
}));

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const overview = (overrides = {}) => ({
  hasVault: true,
  isUnlocked: true,
  nodeUrl: "https://testnet.nodes.dusk.network",
  chainId: 2,
  accounts: ["acct-0", "acct-1"],
  selectedAccountIndex: 0,
  balance: { value: "1000000000" },
  ...overrides,
});

describe("refreshOverview ordering and fencing", () => {
  let state;
  let switchContext;
  let refreshOverview;
  let invalidateOverviewReads;

  beforeEach(async () => {
    vi.resetModules();
    tabsQueryMock.mockReset();
    ({ state } = await import("./state.js"));
    ({ switchContext } = await import("./context.js"));
    ({ refreshOverview, invalidateOverviewReads } = await import("./overview.js"));
    state.overview = overview({ balance: { value: "1000000000" } });
    state.route = "home";
    state.lastOrigin = "https://dapp.example";
    state.needsRefresh = false;
    state.context = undefined;
  });

  it("does not let a slower older origin lookup supersede a newer refresh after a context switch", async () => {
    const firstOrigin = deferred();
    const secondOrigin = deferred();
    tabsQueryMock.mockReturnValueOnce(firstOrigin.promise).mockReturnValueOnce(secondOrigin.promise);

    const replies = [];
    const send = vi.fn(() => {
      const d = deferred();
      replies.push(d);
      return d.promise;
    });

    const older = refreshOverview(send, { force: true });
    switchContext(state);
    const newer = refreshOverview(send, { force: true });

    // Newer origin resolves first and starts its overview request.
    secondOrigin.resolve([{ url: "https://dapp.example/app" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);

    // Older origin resolves late: it must bail without sending or invalidating the newer read.
    firstOrigin.resolve([{ url: "https://dapp.example/old" }]);
    expect(await older).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    // Newer overview reply commits cleanly.
    const newerOv = overview({ selectedAccountIndex: 1, balance: { value: "2500000000" } });
    replies[0].resolve(newerOv);
    expect(await newer).toBe(true);
    expect(state.overview.selectedAccountIndex).toBe(1);
    expect(state.overview.balance.value).toBe("2500000000");
  });

  it("does not let a slower older origin lookup supersede a newer same-context refresh", async () => {
    const firstOrigin = deferred();
    const secondOrigin = deferred();
    tabsQueryMock.mockReturnValueOnce(firstOrigin.promise).mockReturnValueOnce(secondOrigin.promise);

    const replies = [];
    const send = vi.fn(() => {
      const d = deferred();
      replies.push(d);
      return d.promise;
    });

    const older = refreshOverview(send, { force: true });
    const newer = refreshOverview(send, { force: true });

    secondOrigin.resolve([{ url: "https://dapp.example/new" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);

    firstOrigin.resolve([{ url: "https://dapp.example/old" }]);
    expect(await older).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    replies[0].resolve(overview({ balance: { value: "3000000000" } }));
    expect(await newer).toBe(true);
    expect(state.overview.balance.value).toBe("3000000000");
  });

  it("keeps an in-flight forced refresh alive when a non-forced cached check runs concurrently", async () => {
    tabsQueryMock.mockResolvedValue([{ url: "https://dapp.example/page" }]);
    const reply = deferred();
    const send = vi.fn(() => reply.promise);

    const forced = refreshOverview(send, { force: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);

    // Non-forced read with unchanged origin and needsRefresh=false is a no-op and must not cancel `forced`.
    expect(await refreshOverview(send, { force: false })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    reply.resolve(overview({ balance: { value: "4200000000" } }));
    expect(await forced).toBe(true);
    expect(state.overview.balance.value).toBe("4200000000");
  });

  it("discards a read invalidated while awaiting origin lookup without sending", async () => {
    const origin = deferred();
    tabsQueryMock.mockReturnValueOnce(origin.promise);
    const send = vi.fn();

    state.needsRefresh = true;
    const pending = refreshOverview(send, { force: true });
    invalidateOverviewReads();
    origin.resolve([{ url: "https://dapp.example/" }]);

    expect(await pending).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(state.needsRefresh).toBe(true);
  });
});
