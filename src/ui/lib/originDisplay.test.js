import { restoreDom } from "../test-helpers/dom.js";
import { afterEach, describe, expect, it } from "vitest";

import { installFakeDom } from "../testing/fakeDom.js";
import { hasPunycodeHost, siteHostNodes, splitSiteHost } from "./originDisplay.js";

afterEach(restoreDom);

describe("originDisplay", () => {
  it("splits registrable domain (eTLD+1) across standard, multi-part, private, port, IP, localhost, and non-LDH subdomain hosts", () => {
    const longLabel = "a".repeat(65);
    const cases = [
      ["bridge.dusk.network", "bridge.", "dusk.network", ""],
      ["bridge.dusk.network.attacker.example:5354", "bridge.dusk.network.", "attacker.example", ":5354"],
      ["bridge.dusk.network.evil.co.uk", "bridge.dusk.network.", "evil.co.uk", ""],
      ["dusk.network.evil.github.io", "dusk.network.", "evil.github.io", ""],
      ["dusk.network.evil.pages.dev:8443", "dusk.network.", "evil.pages.dev", ":8443"],
      ["xn--dusk-netwrk-vfb.attacker.example", "xn--dusk-netwrk-vfb.", "attacker.example", ""],
      ["xn--bcher-kva.example", "", "xn--bcher-kva.example", ""],
      ["http://localhost:4102", "http://", "localhost", ":4102"],
      ["http://127.0.0.1:5354", "http://", "127.0.0.1", ":5354"],
      ["http://[::1]:8443", "http://", "[::1]", ":8443"],
      ["co.uk", "", "co.uk", ""],
      ["BRIDGE.Dusk.Network.:443", "BRIDGE.", "Dusk.Network", ".:443"],
      // Non-LDH subdomain labels accepted by browsers must never fail open and bold the spoof prefix.
      ["bridge.dusk.network.x-.attacker.example", "bridge.dusk.network.x-.", "attacker.example", ""],
      ["bridge.dusk.network.-x.attacker.example", "bridge.dusk.network.-x.", "attacker.example", ""],
      [`bridge.dusk.network.${longLabel}.attacker.example`, `bridge.dusk.network.${longLabel}.`, "attacker.example", ""],
      ["bridge.dusk.network..attacker.example", "bridge.dusk.network..", "attacker.example", ""],
      ["bridge.dusk.network.x-.evil.co.uk:8443", "bridge.dusk.network.x-.", "evil.co.uk", ":8443"],
      ["bridge.dusk.network.x-.evil.github.io", "bridge.dusk.network.x-.", "evil.github.io", ""],
      // Malformed / unparseable hosts fail muted rather than bolding a lookalike prefix.
      ['"><img src=x>.evil', '"><img src=x>.evil', "", ""],
      ["bridge.dusk.network.x-.x-.example", "bridge.dusk.network.x-.x-.example", "", ""],
    ];

    for (const [input, prefix, owner, suffix] of cases) {
      const split = splitSiteHost(input);
      expect(split, input).toEqual({ prefix, owner, suffix });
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
