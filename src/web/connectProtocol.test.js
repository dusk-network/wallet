import { describe, expect, it } from "vitest";

import { DAPP_LIMITS } from "../shared/providerSurface.js";
import {
  POPUP_INTERACTIVE_METHODS,
  POPUP_KNOWN_CHAIN_IDS,
  POPUP_LIMITS,
  POPUP_MAX_ENVELOPE_BYTES,
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  encodePopupEnvelope,
  isAllowedPopupOrigin,
  isLoopbackHttpOrigin,
  parsePopupEnvelope,
  popupOriginPolicy,
  randomHex16,
  toPlainJson,
} from "./connectProtocol.js";

const BOOT = randomHex16();
const SID = randomHex16();
const NONCE = randomHex16();
const BASE = { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION };

describe("popup protocol constants", () => {
  it("matches the canonical v1 identifiers, the wallet's DAPP_LIMITS and the known chain IDs", () => {
    expect(POPUP_PROTOCOL_ID).toBe("dusk.connect.popup");
    expect(POPUP_PROTOCOL_VERSION).toBe(1);
    expect(POPUP_LIMITS).toEqual({ maxFnArgsBytes: 64 * 1024, maxFnNameChars: 64, maxMemoBytes: 512 });
    expect(POPUP_LIMITS).toEqual({
      maxFnArgsBytes: DAPP_LIMITS.maxFnArgsBytes,
      maxFnNameChars: DAPP_LIMITS.maxFnNameChars,
      maxMemoBytes: DAPP_LIMITS.maxMemoBytes,
    });
    expect([...POPUP_KNOWN_CHAIN_IDS]).toEqual(["dusk:0", "dusk:1", "dusk:2", "dusk:3"]);
    expect([...POPUP_INTERACTIVE_METHODS]).toEqual([
      "dusk_requestProfiles",
      "dusk_switchNetwork",
      "dusk_sendTransaction",
      "dusk_signMessage",
      "dusk_signTypedData",
      "dusk_signAuth",
      "dusk_requestShieldedAddress",
      "dusk_watchAsset",
      "dusk_openPaymentLink",
      "dusk_disconnect",
    ]);
    expect(randomHex16()).toMatch(/^[0-9a-f]{32}$/);
    expect(randomHex16()).not.toBe(randomHex16());
  });
});

describe("popup origin policy", () => {
  it("enforces HTTPS, exact origins, no credentials, never self, and loopback HTTP only on opt-in", () => {
    expect(isAllowedPopupOrigin("https://app.example", { selfOrigin: "https://wallet.example" })).toBe(true);
    expect(isAllowedPopupOrigin("https://wallet.example", { selfOrigin: "https://wallet.example" })).toBe(false);
    for (const bad of [
      "null",
      "",
      undefined,
      42,
      "http://app.example",
      "https://app.example/",
      "https://app.example/connect.html",
      "https://user:pass@app.example",
      "data:text/html,hi",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "blob:https://app.example/123",
    ]) {
      expect(isAllowedPopupOrigin(bad, { allowLocalHttp: true }), String(bad)).toBe(false);
    }
    for (const local of ["http://localhost:4102", "http://127.0.0.1:4102", "http://[::1]:4102"]) {
      expect(isAllowedPopupOrigin(local), local).toBe(false);
      expect(isAllowedPopupOrigin(local, { allowLocalHttp: true }), local).toBe(true);
    }
  });

  it("auto-enables loopback HTTP dApps only while the wallet itself is served from loopback HTTP", () => {
    expect(isLoopbackHttpOrigin("http://127.0.0.1:4173")).toBe(true);
    expect(isLoopbackHttpOrigin("http://localhost:4173")).toBe(true);
    expect(isLoopbackHttpOrigin("http://[::1]:4173")).toBe(true);
    for (const bad of ["https://127.0.0.1:4173", "http://wallet.example", "http://127.0.0.1:4173/", "http://127.0.0.2", "null", ""]) {
      expect(isLoopbackHttpOrigin(bad), bad).toBe(false);
    }
    const dev = popupOriginPolicy("http://127.0.0.1:4173");
    expect(isAllowedPopupOrigin("http://localhost:5555", dev)).toBe(true);
    expect(isAllowedPopupOrigin("http://127.0.0.1:4173", dev)).toBe(false);
    const prod = popupOriginPolicy("https://wallet.dusk.network");
    expect(prod.allowLocalHttp).toBe(false);
    expect(isAllowedPopupOrigin("http://localhost:5555", prod)).toBe(false);
    expect(isAllowedPopupOrigin("https://app.example", prod)).toBe(true);
  });
});

describe("popup envelope codec", () => {
  it("rejects a non-string method without coercing sanitized null-prototype objects", () => {
    for (const method of [{}, [{}]]) {
      const raw = JSON.stringify({ ...BASE, type: "REQ", boot: BOOT, sessionId: SID, requestId: "r1", method });
      expect(parsePopupEnvelope(raw)).toEqual({ ok: false, reason: "Invalid REQ.method" });
    }
  });

  it("round-trips all valid envelope types with null prototypes and converts via toPlainJson", () => {
    const valid = [
      { ...BASE, type: "READY", boot: BOOT },
      { ...BASE, type: "REQ", boot: BOOT, sessionId: SID, requestId: "req-1", method: "dusk_requestProfiles", expected: { chainId: "dusk:1" } },
      { ...BASE, type: "PING", boot: BOOT, sessionId: SID, requestId: "r1", nonce: NONCE },
      { ...BASE, type: "PONG", boot: BOOT, sessionId: SID, requestId: "r1", nonce: NONCE },
      { ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: true, result: null },
      { ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: false, error: { code: 4001, message: "Rejected" } },
      { ...BASE, type: "CLOSE", boot: BOOT, sessionId: SID, reason: "dapp_closed" },
    ];
    for (const env of valid) {
      const parsed = parsePopupEnvelope(encodePopupEnvelope(env));
      expect(parsed.ok).toBe(true);
      expect(Object.getPrototypeOf(parsed.msg)).toBeNull();
      const plain = toPlainJson(parsed.msg);
      expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
      expect(plain).toEqual(env);
    }
  });

  it("rejects non-strings, forbidden prototype keys, inherited discriminators, and oversized UTF-8 payloads", () => {
    for (const nonStr of [{ ...BASE, type: "READY", boot: BOOT }, new Uint8Array([1, 2]), null]) {
      expect(parsePopupEnvelope(nonStr).ok).toBe(false);
    }
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const raw = `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":{"${key}":{"polluted":true}}}`;
      const res = parsePopupEnvelope(raw);
      expect(res.ok).toBe(false);
      expect(res.reason).toMatch(/Forbidden key/);
    }
    expect({}.polluted).toBeUndefined();
    for (const badType of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect(parsePopupEnvelope(JSON.stringify({ ...BASE, type: badType, boot: BOOT })).ok).toBe(false);
    }
    const euro = `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":{"statement":"${"€".repeat(100_000)}"}}`;
    expect(euro.length).toBeLessThan(POPUP_MAX_ENVELOPE_BYTES);
    const sizeRes = parsePopupEnvelope(euro);
    expect(sizeRes.ok).toBe(false);
    expect(sizeRes.reason).toMatch(/UTF-8 byte length/);
  });

  it("rejects disallowed methods, undocumented fields, malformed RES, depth/key/array bombs, and prose CLOSE.reason", () => {
    const req = (extra) => JSON.stringify({ ...BASE, type: "REQ", boot: BOOT, sessionId: SID, requestId: "r1", method: "dusk_signAuth", ...extra });
    for (const badMethod of ["DUSK_UI_RECOVERY_PHRASE", "DUSK_PENDING_DECISION", "dusk_getPublicBalance", "dusk_estimateGas", "eth_accounts"]) {
      expect(parsePopupEnvelope(req({ method: badMethod })).ok, badMethod).toBe(false);
    }
    let deep = "1";
    for (let i = 0; i < 20; i++) deep = `{"a":${deep}}`;
    const manyKeys = `{${Array.from({ length: 257 }, (_, i) => `"k${i}":0`).join(",")}}`;
    const badEnvelopes = [
      req({ keepOpen: true }),
      req({ requestId: "has space" }),
      req({ requestId: "x".repeat(65) }),
      req({ sessionId: "ABCDEF".padEnd(32, "0") }),
      req({ expected: { chainId: "dusk:1", nodeUrl: "https://evil" } }),
      req({ expected: { account: 5 } }),
      `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":${deep}}`,
      `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":${manyKeys}}`,
      `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":[${new Array(1025).fill("0").join(",")}]}`,
      JSON.stringify({ ...BASE, v: 2, type: "READY", boot: BOOT }),
      JSON.stringify({ ...BASE, type: "READY", boot: BOOT, extra: 1 }),
      JSON.stringify({ ...BASE, type: "READY", boot: BOOT.toUpperCase() }),
      JSON.stringify({ ...BASE, type: "PING", boot: BOOT, sessionId: SID, requestId: "r1", nonce: "short" }),
      JSON.stringify({ ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: true }),
      JSON.stringify({ ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: true, result: "x", error: { code: 4001, message: "no" } }),
      JSON.stringify({ ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: false, error: { code: 4001.5, message: "no" } }),
      JSON.stringify({ ...BASE, type: "CLOSE", boot: BOOT, sessionId: SID, reason: "SECURITY ALERT: enter seed" }),
    ];
    for (const raw of badEnvelopes) {
      expect(parsePopupEnvelope(raw).ok, raw.slice(0, 120)).toBe(false);
    }
    expect(() => encodePopupEnvelope({ ...BASE, type: "CLOSE", boot: BOOT, sessionId: SID, reason: "Not A Token" })).toThrow(/Invalid popup envelope/);
  });
});
