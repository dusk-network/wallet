import { describe, it, expect } from "vitest";
import { deriveVaultKey, decryptMnemonicWithKey, newKeySalt, serializeEncryptInfo, deserializeEncryptInfo } from "./crypto.js";

import { encryptMnemonic } from "./fixtures/sealedPhrase.js";

const hasWebCrypto = typeof globalThis.crypto?.subtle !== "undefined";

(hasWebCrypto ? describe : describe.skip)("crypto helpers", () => {
  it("derives a non-extractable AES-256-GCM vault key and enforces minimum PBKDF2 iterations", async () => {
    const { salt, iterations } = newKeySalt();
    expect(salt.length).toBe(32);
    expect(iterations).toBeGreaterThanOrEqual(900_000);

    const key = await deriveVaultKey("password123", salt, iterations);
    expect(key.algorithm).toEqual({ name: "AES-GCM", length: 256 });
    expect(key.extractable).toBe(false);
    expect([...key.usages].sort()).toEqual(["decrypt", "encrypt"]);
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
    await expect(deriveVaultKey("password123", salt, 10_000)).rejects.toThrow(/not supported/i);
  });

  it("round-trips mnemonic with iterations metadata", async () => {
    const mnemonic = "test seed phrase";
    const pwd = "password123";

    const enc = await encryptMnemonic(mnemonic, pwd);
    expect(typeof enc.iterations).toBe("number");
    expect(enc.iterations).toBeGreaterThanOrEqual(900_000);

    const serial = serializeEncryptInfo(enc);
    const deserial = deserializeEncryptInfo(serial);

    const dec = await decryptMnemonicWithKey(deserial, await deriveVaultKey(pwd, deserial.salt, deserial.iterations));
    expect(dec).toBe(mnemonic);
  });

});
