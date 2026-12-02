import { afterEach, describe, expect, it, vi } from "vitest";

import { installFakeDom } from "../testing/fakeDom.js";
import { hasPunycodeHost, siteHostNodes, splitSiteHost } from "./originDisplay.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("originDisplay", () => {
  it("splits registrable domain (eTLD+1) across standard, multi-part, private, port, IP, and localhost hosts", () => {
    const cases = [
      ["bridge.dusk.network", "bridge.", "dusk.network", "", false],
      ["bridge.dusk.network.attacker.example:5354", "bridge.dusk.network.", "attacker.example", ":5354", false],
      ["bridge.dusk.network.evil.co.uk", "bridge.dusk.network.", "evil.co.uk", "", false],
      ["dusk.network.evil.github.io", "dusk.network.", "evil.github.io", "", false],
      ["dusk.network.evil.pages.dev:8443", "dusk.network.", "evil.pages.dev", ":8443", false],
      ["xn--dusk-netwrk-vfb.attacker.example", "xn--dusk-netwrk-vfb.", "attacker.example", "", true],
      ["xn--bcher-kva.example", "", "xn--bcher-kva.example", "", true],
      ["http://localhost:4102", "http://", "localhost", ":4102", false],
      ["http://127.0.0.1:5354", "http://", "127.0.0.1", ":5354", false],
      ["http://[::1]:8443", "http://", "[::1]", ":8443", false],
      ["co.uk", "", "co.uk", "", false],
      ["BRIDGE.Dusk.Network.:443", "BRIDGE.", "Dusk.Network", ".:443", false],
    ];

    for (const [input, prefix, owner, suffix, hasPunycode] of cases) {
      const split = splitSiteHost(input);
      expect(split, input).toEqual({ prefix, owner, suffix, hasPunycode });
      expect(split.prefix + split.owner + split.suffix, input).toBe(input);
    }
  });

  it("detects Punycode in A-labels and Unicode IDN origins", () => {
    expect(hasPunycodeHost("https://xn--dusk-netwrk-vfb.attacker.example")).toBe(true);
    expect(hasPunycodeHost("https://bücher.example")).toBe(true);
    expect(hasPunycodeHost("bücher.example")).toBe(true);
    expect(hasPunycodeHost("https://sub.xn--p1ai:8443")).toBe(true);
    expect(hasPunycodeHost("https://bridge.dusk.network")).toBe(false);
    expect(hasPunycodeHost("http://127.0.0.1:5354")).toBe(false);
    expect(hasPunycodeHost("")).toBe(false);
  });

  it("renders exact textContent with emphasized owner span and <wbr> boundaries", () => {
    const dom = installFakeDom();
    const host = "bridge.dusk.network.evil.co.uk:5354";
    const el = dom.document.createElement("span");
    for (const node of siteHostNodes(host)) {
      el.appendChild(typeof node === "string" ? dom.document.createTextNode(node) : node);
    }

    expect(el.textContent).toBe(host);
    expect(el.querySelector(".site-host__owner")?.textContent).toBe("evil.co.uk");
    expect(el.querySelectorAll(".site-host__muted").map((n) => n.textContent)).toEqual([
      "bridge.dusk.network.",
      ":5354",
    ]);
    expect(el.querySelectorAll("wbr").length).toBeGreaterThanOrEqual(5);
  });
});
