import { newKeySalt, deriveVaultKey, encryptMnemonicWithKey } from "../crypto.js";

export async function encryptMnemonic(mnemonic, password) {
  const params = newKeySalt();
  return encryptMnemonicWithKey(mnemonic, await deriveVaultKey(password, params.salt, params.iterations), params);
}
