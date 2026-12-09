import { describe, expect, it } from "vitest";
import {
  WEB_PUBLIC_ROUTES,
  basePathNoTrailingSlash,
  isAllowedWebRoutePath,
  normalizeBasePath,
  pathnameForWebRoute,
  publicParentRouteOf,
  routeFromPathname,
  titleForWebScreen,
} from "./routes.js";

describe("web/routes", () => {
  it("normalizes deploy base paths consistently", () => {
    expect(normalizeBasePath(undefined)).toBe("/");
    expect(normalizeBasePath("")).toBe("/");
    expect(normalizeBasePath("/")).toBe("/");
    expect(normalizeBasePath("/wallet")).toBe("/wallet/");
    expect(normalizeBasePath("/wallet/")).toBe("/wallet/");
    expect(normalizeBasePath("apps/wallet")).toBe("/apps/wallet/");

    expect(basePathNoTrailingSlash("/")).toBe("");
    expect(basePathNoTrailingSlash("/wallet/")).toBe("/wallet");
    expect(basePathNoTrailingSlash("/apps/wallet/")).toBe("/apps/wallet");
  });

  it("allowlists only exact bookmarkable paths and rejects case, encoding, extra slashes, unknown routes, and extension files", () => {
    for (const base of ["/", "/wallet/", "/apps/wallet/"]) {
      expect(isAllowedWebRoutePath(base, base)).toBe(true);
      for (const entry of WEB_PUBLIC_ROUTES) {
        expect(isAllowedWebRoutePath(`${base}${entry.path}`, base)).toBe(true);
        expect(isAllowedWebRoutePath(`${base}${entry.path}/`, base)).toBe(true);
        // More than one trailing slash rejected.
        expect(isAllowedWebRoutePath(`${base}${entry.path}//`, base)).toBe(false);
        // Case variant rejected.
        expect(isAllowedWebRoutePath(`${base}${entry.path.toUpperCase()}`, base)).toBe(false);
        // Extra segment rejected.
        expect(isAllowedWebRoutePath(`${base}${entry.path}/extra`, base)).toBe(false);
      }
      // Encoded, traversal, unknown, and extension-only paths rejected.
      for (const bad of [
        `${base}%64ashboard`,
        `${base}dashboard/%73end`,
        `${base}manifest.json`,
        `${base}popup.html`,
        `${base}full.html`,
        `${base}nope.wasm`,
        `${base}dashboard/confirm`,
        `${base}dashboard/sent`,
        `${base}settings/password`,
        `${base}../wallet/dashboard`,
      ]) {
        expect(isAllowedWebRoutePath(bad, base), bad).toBe(false);
      }
    }
    expect(isAllowedWebRoutePath("/wallet", "/wallet/")).toBe(true);
    expect(isAllowedWebRoutePath("/other/dashboard", "/wallet/")).toBe(false);
  });

  it("maps pathnames to public routes and safely defaults unknown paths to home", () => {
    expect(routeFromPathname("/wallet/", "/wallet/")).toBe("home");
    expect(routeFromPathname("/wallet/dashboard", "/wallet/")).toBe("home");
    expect(routeFromPathname("/wallet/dashboard/transactions", "/wallet/")).toBe("activity");
    expect(routeFromPathname("/wallet/dashboard/send", "/wallet/")).toBe("send");
    expect(routeFromPathname("/wallet/dashboard/send/", "/wallet/")).toBe("send");
    expect(routeFromPathname("/wallet/dashboard/receive", "/wallet/")).toBe("receive");
    expect(routeFromPathname("/wallet/dashboard/allocate", "/wallet/")).toBe("convert");
    expect(routeFromPathname("/wallet/dashboard/stake", "/wallet/")).toBe("stake");
    expect(routeFromPathname("/wallet/dashboard/contacts", "/wallet/")).toBe("contacts");
    expect(routeFromPathname("/wallet/settings", "/wallet/")).toBe("options");
    expect(routeFromPathname("/wallet/dashboard/confirm", "/wallet/")).toBe("home");
    expect(routeFromPathname("/wallet/unknown", "/wallet/")).toBe("home");
  });

  it("maps ephemeral sub-routes to their public parent route and builds clean URLs", () => {
    expect(publicParentRouteOf("confirm")).toBe("send");
    expect(publicParentRouteOf("convert_confirm")).toBe("convert");
    expect(publicParentRouteOf("stake_confirm")).toBe("stake");
    expect(publicParentRouteOf("sozu_confirm")).toBe("stake");
    expect(publicParentRouteOf("change_password")).toBe("options");
    expect(publicParentRouteOf("wallet_add_import")).toBe("options");
    expect(publicParentRouteOf("wallet_reset")).toBe("options");
    expect(publicParentRouteOf("asset_token_confirm")).toBe("home");
    expect(publicParentRouteOf("tx", { txDetailFrom: "activity" })).toBe("activity");
    expect(publicParentRouteOf("tx", { txDetailFrom: "home" })).toBe("home");
    expect(publicParentRouteOf("contacts", { contactsMode: "pick" })).toBe("send");
    expect(publicParentRouteOf("onboard_import")).toBe("");
    expect(publicParentRouteOf("restore")).toBe("");

    expect(pathnameForWebRoute("send", "/wallet/")).toBe("/wallet/dashboard/send");
    expect(pathnameForWebRoute("options", "/")).toBe("/settings");
    expect(pathnameForWebRoute("", "/wallet/")).toBe("/wallet/");
  });

  it("derives document title strictly from the screen currently shown", () => {
    expect(titleForWebScreen({ route: "send", hasVault: true, isUnlocked: false, waitingLink: true })).toBe(
      "Payment request · Dusk Wallet"
    );
    expect(titleForWebScreen({ route: "onboard_welcome", hasVault: false, isUnlocked: false, waitingLink: true })).toBe(
      "Payment request · Dusk Wallet"
    );
    expect(titleForWebScreen({ route: "send", hasVault: true, isUnlocked: false, waitingLink: false })).toBe(
      "Dusk Wallet"
    );
    expect(titleForWebScreen({ route: "options", hasVault: true, isUnlocked: false })).toBe("Settings · Dusk Wallet");
    expect(titleForWebScreen({ route: "send", hasVault: true, isUnlocked: true })).toBe("Send · Dusk Wallet");
    expect(titleForWebScreen({ route: "confirm", hasVault: true, isUnlocked: true })).toBe("Send · Dusk Wallet");
    expect(titleForWebScreen({ route: "activity", hasVault: true, isUnlocked: true })).toBe("Activity · Dusk Wallet");
  });
});
