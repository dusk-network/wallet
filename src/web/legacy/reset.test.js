import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryStorage } from "../../shared/fixtures/memoryStorage.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { forgetWalletData } from "../../shared/walletReset.js";
import { installPopupDom } from "../../ui/testing/fakeDom.js";
import { inspectLegacyWalletState, LOGIN, LOGIN_V2, readJson } from "./state.js";

const put = (k, value) => localStorage.setItem(k, JSON.stringify(value));

beforeEach(() => {
  installPopupDom();
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("__DUSK_TARGET__", "web");
});
afterEach(() => vi.unstubAllGlobals());

it("explains what Reset leaves on this origin before and after an upgrade", async () => {
  const { resetWalletView } = await import("../../ui/popup/views/wallets.js");
  const copy = () => resetWalletView({}, { state: {} })[1].querySelector(".auth-lead").textContent;
  expect(copy()).not.toContain("previous web wallet");
  put(LOGIN, {});
  expect(copy()).toContain("previous web wallet stays on this device");
  expect(copy()).toContain("clear this site’s data");
  localStorage.removeItem(LOGIN);
  put(LOGIN_V2, {});
  put(K.VAULT_V2, { version: 2 });
  put(K.WEB_LEGACY_MIGRATION, { stage: "complete" });
  expect(copy()).toContain("won’t reopen automatically");
  expect(copy()).not.toContain("won’t be offered");
  put(K.WEB_LEGACY_MIGRATION, { stage: "complete", unopenedIds: ["b"] });
  expect(copy()).toContain("won’t be offered again after reset");
});

it("warns about previous web-wallet data on the Restore screen too", async () => {
  const { restoreWalletView } = await import("../../ui/popup/views/onboarding.js");
  const lead = () => restoreWalletView({ state: {}, actions: {} })[1].querySelector(".auth-lead").textContent;
  expect(lead()).not.toContain("previous web wallet");
  put(LOGIN_V2, {});
  expect(lead()).toContain("previous web wallet stays on this device");
});

it("respects the transaction reset epoch even if the session record is gone", () => {
  put(LOGIN, {});
  expect(inspectLegacyWalletState().unreadable).toBe(true);
  put(K.TXS_EPOCH, 1);
  expect(inspectLegacyWalletState()).toEqual({});
});

it("initializes the upgrade notice before any refresh", async () => {
  const { lockedView } = await import("../../ui/popup/views/locked.js");
  const state = { overview: { upgradeNotice: "Upgrade now" } };
  const view = lockedView({ state });
  document.body.append(...view);
  expect(document.body.textContent).toContain("Upgrade now");
  state.overview = {};
  view.updateNotice("");
  expect(document.body.textContent).not.toContain("Upgrade now");
});

it("prunes only the removed wallet's migration data", async () => {
  const rows = [{ id: "a", walletId: "A" }, { id: "b", walletId: "B" }];
  put(K.WEB_LEGACY_MIGRATION, {
    stage: "complete", migratedIds: ["a", "b"], walletIds: { a: "A", b: "B" }, suffixes: { a: "", b: ":b" },
    legacyPendingSends: rows, legacyLandedSends: rows, unopenedIds: ["c"],
  });
  await forgetWalletData({ walletId: "A", accounts: ["A"] });
  expect(readJson(K.WEB_LEGACY_MIGRATION)).toEqual({
    stage: "complete", migratedIds: ["b"], walletIds: { b: "B" }, suffixes: { b: ":b" },
    legacyPendingSends: [rows[1]], legacyLandedSends: [rows[1]], unopenedIds: ["c"],
  });
});
