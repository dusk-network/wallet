import { describe, expect, it, vi } from "vitest";
import { LINK_UNREADABLE } from "@dusk-network/app-core/payment-links";
import {
  WEB_LINK_INTENT_KEY,
  WEB_LINK_WAITS_MS,
  clearWebPaymentLinkIntent,
  initWebPaymentLink,
  parseWebPaymentLink,
  stripWebPaymentParams,
} from "./paymentLink.js";

// Valid Dusk testnet/mainnet .dusk name and address-shaped test values accepted by app-core.
const VALID_NAME = "alice.dusk";

function makeFakeWindow(href) {
  const url = new URL(href);
  const store = new Map();
  let state = { initial: true };
  return {
    location: {
      get href() {
        return url.href;
      },
      get origin() {
        return url.origin;
      },
      get pathname() {
        return url.pathname;
      },
      get search() {
        return url.search;
      },
      get hash() {
        return url.hash;
      },
    },
    history: {
      get state() {
        return state;
      },
      replaceState: vi.fn((nextState, _title, nextUrl) => {
        state = nextState;
        const resolved = new URL(nextUrl, url.origin);
        url.pathname = resolved.pathname;
        url.search = resolved.search;
        url.hash = resolved.hash;
      }),
    },
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
}

describe("web/paymentLink", () => {
  it("returns null for ordinary Send navigation without payment parameters", () => {
    expect(parseWebPaymentLink("https://apps.dusk.network/wallet/dashboard/send", "/wallet/")).toBeNull();
    expect(parseWebPaymentLink("https://apps.dusk.network/wallet/", "/wallet/")).toBeNull();
    expect(parseWebPaymentLink("http://127.0.0.1:4173/wallet/dashboard/send?foo=bar", "/wallet/")).toBeNull();
  });

  it("parses direct https payment links on /dashboard/send under any base path", () => {
    const draft = parseWebPaymentLink(
      `http://127.0.0.1:4173/wallet/dashboard/send?to=${VALID_NAME}&amount=1.25&memo=coffee&network=testnet`,
      "/wallet/"
    );
    expect(draft).toMatchObject({
      to: VALID_NAME,
      amountDusk: "1.25",
      memo: "coffee",
      requestChainId: "dusk:2",
      filledFrom: "link",
      filledIn: "link",
      carried: ["amount", "memo"],
      carriedTo: VALID_NAME,
    });
    expect(draft.refusedProblem).toBeUndefined();
  });

  it("parses wrapped ?link=dusk:... links on root and /dashboard/send", () => {
    const wrapped = encodeURIComponent(`dusk:public-${VALID_NAME}?amount=2.5&memo=lunch`);
    const fromRoot = parseWebPaymentLink(`http://127.0.0.1:4173/wallet/?link=${wrapped}`, "/wallet/");
    expect(fromRoot).toMatchObject({
      to: VALID_NAME,
      amountDusk: "2.5",
      memo: "lunch",
      filledIn: "link",
    });
    const fromSend = parseWebPaymentLink(`http://127.0.0.1:4173/wallet/dashboard/send?link=${wrapped}`, "/wallet/");
    expect(fromSend).toMatchObject({
      to: VALID_NAME,
      amountDusk: "2.5",
      memo: "lunch",
      filledIn: "link",
    });
  });

  it("refuses mixed envelopes (both valid and invalid ?link=...&to=...), duplicate ?link= wrappers, unreadable ?link=, mixed-case duplicate recipients, and conflicting routes", () => {
    // Mixed envelope with a VALID ?link= AND ?to= MUST be refused (fail-closed ambiguity)!
    const mixedValid = parseWebPaymentLink(
      `http://127.0.0.1:4173/wallet/dashboard/send?link=${encodeURIComponent("dusk:public-bob.dusk?amount=2")}&to=${VALID_NAME}`,
      "/wallet/"
    );
    expect(mixedValid?.to).toBe("");
    expect(mixedValid?.refusedProblem).toBe(LINK_UNREADABLE);

    // Mixed envelope: ?link=garbage&to=alice.dusk MUST also be refused, never accepted as alice.dusk!
    const mixed = parseWebPaymentLink(
      `http://127.0.0.1:4173/wallet/dashboard/send?link=garbage&to=${VALID_NAME}`,
      "/wallet/"
    );
    expect(mixed?.to).toBe("");
    expect(mixed?.refusedProblem).toBe(LINK_UNREADABLE);

    // Duplicate wrapper
    const dupLink = parseWebPaymentLink(
      `http://127.0.0.1:4173/wallet/?link=${encodeURIComponent(`dusk:public-${VALID_NAME}`)}&LINK=${encodeURIComponent("dusk:public-bob.dusk")}`,
      "/wallet/"
    );
    expect(dupLink?.to).toBe("");
    expect(dupLink?.refusedProblem).toBe(LINK_UNREADABLE);

    // Unreadable wrapper (never silently dropped)
    const garbage = parseWebPaymentLink("http://127.0.0.1:4173/wallet/?link=not-a-payment-link", "/wallet/");
    expect(garbage?.to).toBe("");
    expect(garbage?.refusedProblem).toBe(LINK_UNREADABLE);

    // Mixed-case duplicate direct recipient reaches app-core intact and is refused
    const dupTo = parseWebPaymentLink(
      `http://127.0.0.1:4173/wallet/dashboard/send?to=${VALID_NAME}&TO=bob.dusk`,
      "/wallet/"
    );
    expect(dupTo?.to).toBe("");
    expect(dupTo?.refusedProblem).toMatch(/twice/i);

    // Conflicting routes with ?link= (including /dashboard so acceptance matches reload support)
    for (const badPath of ["settings", "dashboard"]) {
      const conflicting = parseWebPaymentLink(
        `http://127.0.0.1:4173/wallet/${badPath}?link=${encodeURIComponent(`dusk:public-${VALID_NAME}`)}`,
        "/wallet/"
      );
      expect(conflicting?.to).toBe("");
      expect(conflicting?.refusedProblem).toBe(LINK_UNREADABLE);
    }
  });

  it("strips all payment parameters case-insensitively while preserving unrelated query and hash", () => {
    const win = makeFakeWindow(
      `https://apps.dusk.network/wallet/dashboard/send?To=${VALID_NAME}&AMOUNT=1.5&Memo=hi&route=send&keep=yes#section`
    );
    expect(stripWebPaymentParams(win)).toBe(true);
    expect(win.location.href).toBe("https://apps.dusk.network/wallet/dashboard/send?keep=yes#section");
    expect(stripWebPaymentParams(win)).toBe(false);
  });

  it("persists tab-local intent with original linkAt, strips URL immediately, expires past WEB_LINK_WAITS_MS, and invalidates on resetEpoch bump", () => {
    const t0 = 1_700_000_000_000;
    const win = makeFakeWindow(
      `https://apps.dusk.network/wallet/dashboard/send?to=${VALID_NAME}&amount=3&memo=test&keep=1#frag`
    );

    const first = initWebPaymentLink({ win, base: "/wallet/", resetEpoch: 2, now: t0 });
    expect(first).toMatchObject({ to: VALID_NAME, amountDusk: "3", memo: "test", linkAt: t0 });
    expect(typeof first.intentId).toBe("string");
    // Payment params stripped immediately, unrelated query & fragment preserved.
    expect(win.location.href).toBe("https://apps.dusk.network/wallet/dashboard/send?keep=1#frag");
    expect(win.sessionStorage.getItem(WEB_LINK_INTENT_KEY)).toBeTruthy();

    // Reload behind lock 4 minutes later on /dashboard/send: rehydrates with ORIGINAL linkAt (does not extend expiry!).
    const reloaded = initWebPaymentLink({ win, base: "/wallet/", resetEpoch: 2, now: t0 + 4 * 60_000 });
    expect(reloaded).toMatchObject({ to: VALID_NAME, intentId: first.intentId, linkAt: t0 });

    // Explicitly typing another route URL (e.g. /wallet/settings) MUST NOT be hijacked by the stored intent!
    const winSettings = { ...win, location: new URL("https://apps.dusk.network/wallet/settings") };
    expect(initWebPaymentLink({ win: winSettings, base: "/wallet/", resetEpoch: 2, now: t0 + 4 * 60_000 })).toBeNull();
    // Base root reload (e.g. during onboarding) still rehydrates cleanly.
    const winRoot = { ...win, location: new URL("https://apps.dusk.network/wallet/") };
    expect(initWebPaymentLink({ win: winRoot, base: "/wallet/", resetEpoch: 2, now: t0 + 4 * 60_000 })).toMatchObject({
      to: VALID_NAME,
      intentId: first.intentId,
      linkAt: t0,
    });

    // Wallet reset increments resetEpoch -> stale intent is dropped!
    expect(initWebPaymentLink({ win, base: "/wallet/", resetEpoch: 3, now: t0 + 5 * 60_000 })).toBeNull();
    expect(win.sessionStorage.getItem(WEB_LINK_INTENT_KEY)).toBeNull();

    // Re-seed and verify expiry past WEB_LINK_WAITS_MS.
    const win2 = makeFakeWindow(`https://apps.dusk.network/wallet/dashboard/send?to=${VALID_NAME}&amount=1`);
    const oldIntent = initWebPaymentLink({ win: win2, base: "/wallet/", resetEpoch: 0, now: t0 });
    expect(initWebPaymentLink({ win: win2, base: "/wallet/", resetEpoch: 0, now: t0 + WEB_LINK_WAITS_MS + 1 })).toBeNull();

    // Re-opening the same payment link AFTER expiry gets a fresh linkAt and fresh intentId.
    const winReopen = makeFakeWindow(`https://apps.dusk.network/wallet/dashboard/send?to=${VALID_NAME}&amount=1`);
    winReopen.sessionStorage.setItem(
      WEB_LINK_INTENT_KEY,
      JSON.stringify({ v: 1, intentId: oldIntent.intentId, resetEpoch: 0, linkAt: t0, draft: oldIntent })
    );
    const later = t0 + WEB_LINK_WAITS_MS + 5_000;
    const reopened = initWebPaymentLink({ win: winReopen, base: "/wallet/", resetEpoch: 0, now: later });
    expect(reopened).toMatchObject({ to: VALID_NAME, amountDusk: "1", linkAt: later });
    expect(reopened.intentId).not.toBe(oldIntent.intentId);

    // Explicit clear removes intent.
    const win3 = makeFakeWindow(`https://apps.dusk.network/wallet/dashboard/send?to=${VALID_NAME}`);
    initWebPaymentLink({ win: win3, base: "/wallet/", resetEpoch: 0, now: t0 });
    clearWebPaymentLinkIntent(win3);
    expect(initWebPaymentLink({ win: win3, base: "/wallet/", resetEpoch: 0, now: t0 + 1000 })).toBeNull();
  });

  it("ignores wrapped payment links outside the configured deploy base prefix", () => {
    const wrapped = encodeURIComponent(`dusk:public-${VALID_NAME}?amount=2`);
    expect(parseWebPaymentLink(`https://apps.dusk.network/other/?link=${wrapped}`, "/wallet/")).toBeNull();
    expect(parseWebPaymentLink(`https://apps.dusk.network/wallet-extra/?link=${wrapped}`, "/wallet/")).toBeNull();
    // Exact base root still parses cleanly.
    expect(parseWebPaymentLink(`https://apps.dusk.network/wallet/?link=${wrapped}`, "/wallet/")).toMatchObject({
      to: VALID_NAME,
      amountDusk: "2",
    });
  });
});
