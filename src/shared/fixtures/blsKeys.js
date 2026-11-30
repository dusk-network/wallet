// A profile's BLS key as wallet-core derives it (`derive_bls_sk`,
// `rng_with_index`), worked out here in JavaScript for tests to check the
// wallet's signatures against: the wallet itself signs only with W3sper's
// ProfileSigner, which holds the key, and never derives one from the seed.
// Test-only: nothing in the wallet imports this.

import { sha256 } from "@noble/hashes/sha2";
import { bls12_381 } from "@noble/curves/bls12-381";
import { BLS_SIGN_DST } from "@dusk/typed-data/bls";

const Fr_ORDER = bls12_381.fields.Fr.ORDER;

function chacha12Block(key32) {
  const C = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
  const init = new Uint32Array(16);
  const kv = new DataView(key32.buffer, key32.byteOffset, 32);

  init[0] = C[0];
  init[1] = C[1];
  init[2] = C[2];
  init[3] = C[3];
  for (let i = 0; i < 8; i++) init[4 + i] = kv.getUint32(i * 4, true);

  const w = new Uint32Array(init);
  const rotl32 = (n, b) => (n << b | n >>> (32 - b)) >>> 0;

  function qr(a, b, c, d) {
    w[a] = (w[a] + w[b]) >>> 0;
    w[d] = rotl32(w[d] ^ w[a], 16);
    w[c] = (w[c] + w[d]) >>> 0;
    w[b] = rotl32(w[b] ^ w[c], 12);
    w[a] = (w[a] + w[b]) >>> 0;
    w[d] = rotl32(w[d] ^ w[a], 8);
    w[c] = (w[c] + w[d]) >>> 0;
    w[b] = rotl32(w[b] ^ w[c], 7);
  }

  for (let i = 0; i < 6; i++) {
    qr(0, 4, 8, 12);
    qr(1, 5, 9, 13);
    qr(2, 6, 10, 14);
    qr(3, 7, 11, 15);
    qr(0, 5, 10, 15);
    qr(1, 6, 11, 12);
    qr(2, 7, 8, 13);
    qr(3, 4, 9, 14);
  }

  for (let i = 0; i < 16; i++) w[i] = (w[i] + init[i]) >>> 0;

  const out = new Uint8Array(64);
  const outV = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) outV.setUint32(i * 4, w[i], true);
  return out;
}

function fromBytesWide(bytes64) {
  const view = new DataView(bytes64.buffer, bytes64.byteOffset, 64);
  let result = 0n;
  for (let i = 0; i < 8; i++) {
    result += view.getBigUint64(i * 8, true) << BigInt(i * 64);
  }
  return result % Fr_ORDER;
}

/**
 * @param {Uint8Array} seed 64-byte BIP39 seed
 * @param {number} profileIndex Integer in [0, 255], matching wallet-core's u8 index.
 */
export function deriveBlsSecretKeyFromSeed(seed, profileIndex) {
  if (!Number.isInteger(profileIndex) || profileIndex < 0 || profileIndex > 255) {
    throw new TypeError("profileIndex must be an integer in [0, 255]");
  }
  const indexBytes = new Uint8Array(8);
  new DataView(indexBytes.buffer).setBigUint64(0, BigInt(profileIndex), true);
  const termination = new Uint8Array([0x53, 0x4b]);

  const hashInput = new Uint8Array(seed.length + 8 + 2);
  hashInput.set(seed, 0);
  hashInput.set(indexBytes, seed.length);
  hashInput.set(termination, seed.length + 8);

  const seed32 = sha256(hashInput);
  const keystream = chacha12Block(seed32);
  return fromBytesWide(keystream);
}

/**
 * Exact-byte Dusk BLS V2, as wallet-core signs: no prefix, no prehash.
 * @param {Uint8Array} message
 * @param {bigint} skScalar
 */
export function signBlsMessageBytes(message, skScalar) {
  const h2cPoint = bls12_381.G1.hashToCurve(message, { DST: BLS_SIGN_DST });
  return h2cPoint.multiply(skScalar).toRawBytes(true);
}

/** A profile's public account key (96-byte G2), from its seed and index. */
export function derivedFundsPkBytes(seed, profileIndex) {
  return bls12_381.G2.ProjectivePoint.BASE.multiply(deriveBlsSecretKeyFromSeed(seed, profileIndex)).toRawBytes(true);
}

/**
 * A stand-in for W3sper's ProfileSigner of a profile: its account, and
 * exact-byte BLS signing with its key, refused once disposed.
 * @param {Uint8Array} seed
 * @param {number} profileIndex
 * @param {{ account?: Uint8Array }} [opts] - the account it says it signs for
 */
export function fakeSigner(seed, profileIndex, { account = derivedFundsPkBytes(seed, profileIndex) } = {}) {
  const key = deriveBlsSecretKeyFromSeed(seed, profileIndex);
  let disposed = false;
  return {
    account: { valueOf: () => account.slice(), toString: () => `account-${profileIndex}` },
    get disposed() {
      return disposed;
    },
    async signBlsMessage(message) {
      if (disposed) throw new Error("ProfileSigner has been disposed");
      return signBlsMessageBytes(new Uint8Array(message), key);
    },
    dispose() {
      disposed = true;
    },
    [Symbol.toPrimitive](hint) {
      return hint === "number" ? profileIndex : null;
    },
  };
}
