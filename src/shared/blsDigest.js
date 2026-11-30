/**
 * Wallet-owned typed-data signing, with a profile's signer (W3sper's
 * ProfileSigner): the key stays in the signer, and nothing here derives one.
 *
 * Signing uses Dusk V2 hash-to-curve DST (same as dusk-core `BlsVersion::V2`).
 */
import { bls12_381 } from "@noble/curves/bls12-381";
import { bytesToHex } from "./bytes.js";

import { BLS_SIGN_DST, buildTypedDataSignedMessage } from "@dusk/typed-data/bls";
export { BLS_SIGN_DST, TYPED_DATA_SIG_TAG, buildTypedDataSignedMessage } from "@dusk/typed-data/bls";

/**
 * Verify a signature over a BARE 32-byte digest.
 *
 * Test helper, not a typed-data verifier: a bare-digest signature does not cover
 * the typed-data tag. Application verifiers must use the shared library's
 * `verifyTypedDataSignature` with their trusted policy.
 *
 * @param {Uint8Array} fundsPkBytes 96-byte G2 compressed public key
 * @param {Uint8Array} digestBytes 32-byte digest
 * @param {Uint8Array} signatureBytes 48-byte G1 compressed signature
 */
export function verifyBlsDigestSignature(fundsPkBytes, digestBytes, signatureBytes) {
  return bls12_381.verifyShortSignature(signatureBytes, digestBytes, fundsPkBytes, {
    DST: BLS_SIGN_DST,
  });
}

// There is deliberately no profile-level signer for BARE 32-byte digests here.
// Signing caller-supplied digests under this key and DST is the subject of a
// separate, undecided design question (issue #90), so this module offers no
// ready-made capability for it. The signer's own `signBlsMessage` signs exact
// bytes; the only path here to it is the typed one below.

function assertDigest32(digestBytes) {
  if (!(digestBytes instanceof Uint8Array) || digestBytes.length !== 32) {
    throw new Error("digest must be exactly 32 bytes");
  }
}

/**
 * Sign a typed-data digest with a profile's signer, over the tagged message
 * (spec §12.1-12.2). This is the only profile-level signing path in this
 * module, and it always signs SIG_TAG || digest — never a bare digest.
 *
 * @param {import("@dusk/w3sper").ProfileSigner} signer
 * @param {Uint8Array} digestBytes 32-byte typed-data digest (spec §9)
 * @returns {Promise<{publicKeyHex:string, signatureHex:string, digestHex:string}>}
 */
export async function signProfileTypedDataDigest(signer, digestBytes) {
  assertDigest32(digestBytes);

  const publicKeyBytes = signer.account.valueOf();
  const signedMessage = buildTypedDataSignedMessage(digestBytes);
  const signatureBytes = await signer.signBlsMessage(signedMessage);

  return {
    publicKeyHex: `0x${bytesToHex(publicKeyBytes)}`,
    signatureHex: `0x${bytesToHex(signatureBytes)}`,
    digestHex: `0x${bytesToHex(digestBytes)}`,
  };
}

/**
 * Low-level test helper for the tagged message form. This does not check the
 * chain/origin policy; application verifiers use `verifyTypedDataSignature`
 * from `@dusk/typed-data/bls`.
 *
 * @param {Uint8Array} publicKeyBytes 96-byte G2 compressed public key
 * @param {Uint8Array} digestBytes 32-byte typed-data digest (spec §9)
 * @param {Uint8Array} signatureBytes 48-byte G1 compressed signature
 */
export function verifyTypedDataDigestSignature(publicKeyBytes, digestBytes, signatureBytes) {
  const signedMessage = buildTypedDataSignedMessage(digestBytes);
  return bls12_381.verifyShortSignature(signatureBytes, signedMessage, publicKeyBytes, {
    DST: BLS_SIGN_DST,
  });
}
