import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { mnemonicToSeedSync } from "@scure/bip39";
import { hashTypedDataHex } from "@dusk/typed-data";
import { verifyTypedDataSignature, verifyBlsDigest } from "@dusk/typed-data/bls";

import { hexToBytes } from "./bytes.js";
import { signProfileTypedDataDigest } from "./blsDigest.js";
import { fakeSigner } from "./fixtures/blsKeys.js";

// Consumer checks use packaged frozen expectations, not a second encoder.
// Core validation/policy tests and the full corpus live in @dusk/typed-data.
// ponytail: JSR does not export fixtures; use public subpaths if it adds them.
const packageRoot = dirname(findPackageJSON("@dusk/typed-data", import.meta.url));
function loadFixture(name) {
  return JSON.parse(readFileSync(join(packageRoot, "vectors/typed-data-v1", name), "utf8"));
}

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

describe("shared typed-data package integration", () => {
  it.each(["sign_in_basic.json", "nested_struct.json", "bytes32_field.json"])(
    "matches golden digest for %s",
    (name) => {
      const fixture = loadFixture(name);
      expect(hashTypedDataHex(fixture.input)).toBe(fixture.digestHex);
    }
  );

  it("verifies the Wallet profile signature with the shared policy-aware verifier", async () => {
    const fixture = loadFixture("sign_in_basic.json");
    const digestHex = hashTypedDataHex(fixture.input);
    expect(digestHex).toBe(fixture.digestHex);

    const digest = hexToBytes(digestHex);
    const seed = mnemonicToSeedSync(MNEMONIC);
    const { signatureHex, publicKeyHex } = await signProfileTypedDataDigest(fakeSigner(seed, 0), digest);
    const policy = { chainId: fixture.input.domain.chainId, origin: fixture.input.origin };

    expect(verifyTypedDataSignature(fixture.input, signatureHex, publicKeyHex, policy)).toEqual({
      ...policy, digestHex: fixture.digestHex, ok: true, code: "OK",
    });
    expect(verifyTypedDataSignature(fixture.input, signatureHex, publicKeyHex, {
      ...policy, origin: "https://other.example",
    }).code).toBe("E_ORIGIN_MISMATCH");
    expect(verifyTypedDataSignature({ ...fixture.input, origin: "https://other.example" }, signatureHex, publicKeyHex, policy).code).toBe("E_SIG_INVALID");
    expect(verifyBlsDigest(digestHex, signatureHex, publicKeyHex)).toBe(false);
  });
});
