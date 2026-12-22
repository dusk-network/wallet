import { storage, STORAGE_KEYS } from "./storage.js";
import { isTauriRuntime } from "../platform/runtime.js";
import { withStorageLock } from "./storageLock.js";
import { bytesToHex, sha256Hex } from "./bytes.js";
import { nextWalletNumber } from "./wallets.js";
import {
  base64ToBytes,
  bytesToBase64,
  decryptMnemonicWithKey,
  deriveVaultKey,
  deserializeEncryptInfo,
  encryptMnemonicWithKey,
  newKeySalt,
  serializeEncryptInfo,
  utf8ToBytes,
} from "./crypto.js";

// The vault: every recovery phrase on this device, under one password.
//
// - Extension/web: STORAGE_KEYS.VAULT_V2 holds
//     { version: 2, wallets: [{ id, n, data, iv, salt, iterations }] }
//   Each wallet's phrase is sealed as the first vault sealed its one
//   (crypto.js: PBKDF2-SHA-256, 900,000 iterations, AES-GCM-256), with an IV
//   of its own, so v1's record moves over as it is, its salt with it. A wallet
//   added reuses the salt and iterations of one already here, so an unlock
//   derives the key once for all of them; a new password gives them all one
//   new salt. `id` names the wallet to the engine and the switcher; `n` is its
//   number, "Wallet 2", which stays when another wallet goes.
// - Tauri: a Stronghold snapshot, encrypted with the password, keeps a key per
//   wallet ("wallet:<id>") and their list ("wallets").
//
// The move from v1 (STORAGE_KEYS.VAULT, one phrase) runs on unlock, with the
// password that opens it: v2 is written with v1's record in it, read back and
// opened with the password, and only then does v1 go. Cut short at any step,
// v1 or v2 still holds the phrase, and the next unlock finishes the move. A
// wrong password moves nothing.
//
// Nothing the password doesn't open is changed or removed, but by Reset: a
// phrase sealed under another password stays as it is, and opens with that one.

const VAULT_VERSION = 2;
const STRONGHOLD_SNAPSHOT_FILE = "dusk-wallet.hold";
// A new password's snapshot while it's made, and the one before it while the
// new one is put in its place (changeVaultPassword).
const STRONGHOLD_NEXT_FILE = `${STRONGHOLD_SNAPSHOT_FILE}.next`;
const STRONGHOLD_OLD_FILE = `${STRONGHOLD_SNAPSHOT_FILE}.old`;
const STRONGHOLD_CLIENT_PATH = "dusk-wallet";
// v1's one phrase in the snapshot, and v2's list and a key per wallet.
const STRONGHOLD_STORE_KEY_MNEMONIC = "mnemonic";
const STRONGHOLD_STORE_KEY_WALLETS = "wallets";
const strongholdWalletKey = (id) => `wallet:${id}`;
// The wallet v1's one phrase becomes, named the same each time its move is tried.
const STRONGHOLD_V1_WALLET_ID = "v1-desktop";

const UNLOCK_BACKOFF_BASE_MS = 1_000;
const UNLOCK_BACKOFF_MAX_MS = 60_000;

const NO_VAULT = "No wallet vault found. Import a mnemonic first.";
const NOT_SAVED = "The wallet vault couldn't be saved. Try again.";
const NOT_CHECKED = "The wallet vault couldn't be checked. Lock the wallet and unlock it again.";
const NOT_CLOSED = "The wallet vault couldn't be closed. Close the app and open it again.";
const UNSUPPORTED = "Unsupported vault format. Confirm you have your recovery phrase, then use Settings → Reset wallet and import it again.";

/** The one sentence an import of a phrase that's already here gets. */
export const DUPLICATE_PHRASE = "This recovery phrase is already in your wallet.";

// Every read-modify-write of the vault and its unlock guard, one at a time in
// every page and the background alike.
const vaultLock = (fn) => withStorageLock(STORAGE_KEYS.VAULT_V2, fn);

function normalizeUnlockGuard(value) {
  const failures = Number(value?.failures ?? 0);
  const nextAllowedAt = Number(value?.nextAllowedAt ?? 0);

  return {
    failures: Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0,
    nextAllowedAt:
      Number.isFinite(nextAllowedAt) && nextAllowedAt > 0 ? Math.floor(nextAllowedAt) : 0,
  };
}

async function getUnlockGuard() {
  const items = await storage.get({
    [STORAGE_KEYS.UNLOCK_GUARD]: { failures: 0, nextAllowedAt: 0 },
  });
  return normalizeUnlockGuard(items[STORAGE_KEYS.UNLOCK_GUARD]);
}

async function setUnlockGuard(value) {
  const next = normalizeUnlockGuard(value);
  if (!next.failures && !next.nextAllowedAt) {
    await storage.remove(STORAGE_KEYS.UNLOCK_GUARD);
    return;
  }
  await storage.set({ [STORAGE_KEYS.UNLOCK_GUARD]: next });
}

async function checkUnlockRateLimit() {
  const unlockGuard = await getUnlockGuard();
  const now = Date.now();
  if (unlockGuard.nextAllowedAt && now < unlockGuard.nextAllowedAt) {
    const waitMs = unlockGuard.nextAllowedAt - now;
    const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
    throw new Error(`Too many attempts. Try again in ${waitSec}s.`);
  }
}

async function recordUnlockFailure() {
  const unlockGuard = await getUnlockGuard();
  unlockGuard.failures += 1;
  const delay = Math.min(
    UNLOCK_BACKOFF_MAX_MS,
    UNLOCK_BACKOFF_BASE_MS * 2 ** (unlockGuard.failures - 1)
  );
  unlockGuard.nextAllowedAt = Date.now() + delay;
  await setUnlockGuard(unlockGuard);
}

async function resetUnlockFailures() {
  await storage.remove(STORAGE_KEYS.UNLOCK_GUARD);
}

// A wrong password: counted, so the next try waits.
async function incorrectPassword() {
  await recordUnlockFailure();
  return new Error("Incorrect password");
}

// Two spellings of one recovery phrase are the same phrase.
export function samePhrase(a, b) {
  const norm = (m) => String(m ?? "").normalize("NFKD").trim().split(/\s+/).join(" ");
  return norm(a) === norm(b);
}

const newWalletId = () => bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
const nextNumber = nextWalletNumber;
const byNumber = (a, b) => a.n - b.n;
const publicOf = ({ id, n }) => ({ id, n });

// ---------------------------------------------------------------------------
// Extension/web: sealed phrases in platform storage
// ---------------------------------------------------------------------------

const IS_WEB_BUILD = typeof __DUSK_TARGET__ !== "undefined" && __DUSK_TARGET__ === "web";

// Maps each wallet object returned by createVault() on web to the exact verified
// v2 vault record written, so Create/Restore can bind session claims to it.
const committedVaultRecords = IS_WEB_BUILD ? /*#__PURE__*/ new WeakMap() : null;
let pendingVaultClearCheck = null;

export function committedVaultRecord(wallet) {
  return committedVaultRecords && wallet && typeof wallet === "object" ? (committedVaultRecords.get(wallet) ?? null) : null;
}

export function armVaultClearCheck(fn) {
  if (IS_WEB_BUILD) pendingVaultClearCheck = typeof fn === "function" ? fn : null;
}

/** A phrase sealed as v1 seals it: what v1's vault is, and each v2 wallet holds. */
function isSealed(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.data === "string" &&
      typeof value.iv === "string" &&
      typeof value.salt === "string" &&
      value.iterations
  );
}

function isVaultV2(value) {
  return Boolean(value && typeof value === "object" && value.version === VAULT_VERSION && Array.isArray(value.wallets));
}

const isWallet = (w) => isSealed(w) && typeof w.id === "string" && w.id.length > 0 && Number.isInteger(w.n) && w.n > 0;

// The same record, whatever order its fields come back in: Chrome's storage
// hands objects back with their keys sorted.
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]))
    : value;
const sameRecord = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const sealedOf = ({ data, iv, salt, iterations }) => ({ data, iv, salt, iterations });

// The keys one password makes during one unlock or change of the vault: a
// PBKDF2 per salt and iteration count, however many phrases share them.
function keyring(password) {
  const keys = new Map();
  return (salt, iterations) => {
    const id = `${salt}:${iterations}`;
    if (!keys.has(id)) {
      const key = Promise.resolve().then(() => deriveVaultKey(password, base64ToBytes(String(salt)), iterations));
      // A salt that isn't one fails each phrase that has it, on its own.
      key.catch(() => {});
      keys.set(id, key);
    }
    return keys.get(id);
  };
}

// A salt of its own, for a new vault's phrase or a new password's.
function freshSalt() {
  const { salt, iterations } = newKeySalt();
  return { salt: bytesToBase64(salt), iterations };
}

// `mnemonic` sealed with the keyring's password, under the salt and
// iterations of `like` (a phrase here, or freshSalt()) and an IV of its own.
async function seal(mnemonic, keys, like) {
  const key = await keys(like.salt, like.iterations);
  return serializeEncryptInfo(
    await encryptMnemonicWithKey(mnemonic, key, { salt: base64ToBytes(like.salt), iterations: like.iterations })
  );
}

// The phrase `sealed` holds, or null when the keyring's password doesn't open it.
async function openSealed(sealed, keys) {
  try {
    return await decryptMnemonicWithKey(deserializeEncryptInfo(sealed), await keys(sealed.salt, sealed.iterations));
  } catch {
    return null;
  }
}

// The wallet v1's phrase becomes: named by v1's random salt, so a move tried
// again names it the same.
export async function v1WalletId(v1) {
  return `v1-${(await sha256Hex(utf8ToBytes(String(v1.salt)))).slice(0, 32)}`;
}

async function readStored() {
  const items = await storage.get([STORAGE_KEYS.VAULT, STORAGE_KEYS.VAULT_V2]);
  return { v1: items?.[STORAGE_KEYS.VAULT] ?? null, v2: items?.[STORAGE_KEYS.VAULT_V2] ?? null };
}

async function readV2() {
  return (await storage.get(STORAGE_KEYS.VAULT_V2))?.[STORAGE_KEYS.VAULT_V2] ?? null;
}

// Write `next` as v2, read it back, and check it: the wallets in `changed`
// open with their keyring to their phrase, every other wallet is as it was,
// and those in `gone` are gone. Otherwise, a read back that failed included,
// v2 is put back as it was (`previous`, null for none), and it throws.
async function writeV2(next, { previous, requireEmpty = false, changed = [], gone = [], beforeCommit, onCommitted, onAbort, canRollback }) {
  if (IS_WEB_BUILD && requireEmpty) {
    const { v1: curV1, v2: curV2 } = await readStored();
    if (curV1 !== null || curV2 !== null) {
      onAbort?.();
      throw Object.assign(new Error("A wallet vault already exists. Reset it first."), { staleVault: true });
    }
  }
  beforeCommit?.();
  try {
    await storage.set({ [STORAGE_KEYS.VAULT_V2]: next });
  } catch (err) {
    onAbort?.();
    throw err;
  }
  const ok = await (async () => {
    const back = await readV2();
    if (!isVaultV2(back) || back.wallets.length !== next.wallets.length) return false;
    for (const id of gone) if (back.wallets.some((w) => w.id === id)) return false;
    for (const want of next.wallets) {
      const got = back.wallets.find((w) => w.id === want.id);
      if (!got || !sameRecord(got, want)) return false;
    }
    for (const { id, mnemonic, keys } of changed) {
      const got = back.wallets.find((w) => w.id === id);
      if (!got || (await openSealed(got, keys)) !== mnemonic) return false;
    }
    return true;
  })().catch(() => false);
  if (ok) {
    onCommitted?.(next);
    return;
  }
  // Re-read storage and roll back ONLY if our exact `next` record is still stored
  // and the originating session (when fenced) still holds authority.
  // Never resurrect `previous` into cleared storage, never overwrite or delete a
  // concurrent v2 or future-version replacement vault, and fail closed if the re-read fails.
  const current = await readV2().catch(() => undefined);
  if (current !== undefined && current !== null && sameRecord(current, next) && (!canRollback || canRollback())) {
    await (previous ? storage.set({ [STORAGE_KEYS.VAULT_V2]: previous }) : storage.remove(STORAGE_KEYS.VAULT_V2)).catch(() => {});
  }
  onAbort?.();
  throw new Error(NOT_SAVED);
}

// v1's phrase into v2, then v1 gone: v1's record copied over as it is, unless
// v2 opens to the phrase already (a move cut short after its write, or the
// same phrase), then v2 read back and opened with the password, and only then
// v1 removed. Returns the wallet that holds the phrase and the exact migrated v2 record.
async function moveV1(v1, mnemonic, keys, opened, commit = {}, expectedV2 = null) {
  const { beforeCommit, onCommitted, onAbort, canRollback } = commit;
  const same = opened.find((w) => samePhrase(w.mnemonic, mnemonic));
  // Compute the deterministic v1 wallet ID BEFORE reading storage so there is no
  // async WebCrypto gap between the stale-vault check and writeV2's commit.
  const id = same ? null : await v1WalletId(v1);
  const { v1: currentV1, v2 } = await readStored();
  const v2Changed = expectedV2 === null ? v2 !== null : !v2 || !sameRecord(v2, expectedV2);
  if (!currentV1 || !sameRecord(currentV1, v1) || v2Changed) {
    throw Object.assign(new Error(NO_VAULT), { staleVault: true });
  }
  if (v2 !== null && !isVaultV2(v2)) throw new Error(UNSUPPORTED);
  const wallets = v2?.wallets ?? [];
  if (same) {
    const back = wallets.find((w) => w.id === same.id);
    if (!back || !samePhrase(await openSealed(back, keys), mnemonic)) throw new Error("The wallet vault couldn't be moved");
    // Re-read BOTH keys after decryption: never delete v1 if v1 changed OR if
    // any v2 wallet was removed or replaced while decrypting.
    const after = await readStored();
    if (!after.v1 || !sameRecord(after.v1, v1) || !after.v2 || !sameRecord(after.v2, v2)) {
      throw Object.assign(new Error(NO_VAULT), { staleVault: true });
    }
    beforeCommit?.();
    try {
      await storage.remove(STORAGE_KEYS.VAULT);
    } catch (err) {
      onAbort?.();
      throw err;
    }
    onCommitted?.();
    return { wallet: publicOf(same), migratedV2: v2 };
  }
  // A copy of v1 that doesn't open is no copy: v1's record takes its place.
  // Never overwrite a live decryptable v2 wallet that collides with v1's deterministic ID.
  const broken = wallets.find((w) => w.id === id);
  if (broken && opened.some((o) => o.id === id)) {
    throw Object.assign(new Error(NO_VAULT), { staleVault: true });
  }
  const holder = { id, n: broken?.n ?? nextNumber([...wallets, ...opened]), ...sealedOf(v1) };
  const next = { version: VAULT_VERSION, wallets: broken ? wallets.map((w) => (w.id === id ? holder : w)) : [...wallets, holder] };
  await writeV2(next, { previous: v2, changed: [{ id, mnemonic, keys }], beforeCommit, onCommitted, onAbort, canRollback });
  // Re-read BOTH keys after writeV2's async decryption check: never delete v1 if
  // v1 changed OR if v2 was removed or replaced meanwhile.
  const after = await readStored();
  if (!after.v1 || !sameRecord(after.v1, v1) || !after.v2 || !sameRecord(after.v2, next)) {
    throw Object.assign(new Error(NO_VAULT), { staleVault: true });
  }
  beforeCommit?.();
  try {
    await storage.remove(STORAGE_KEYS.VAULT);
  } catch (err) {
    onAbort?.();
    throw err;
  }
  onCommitted?.();
  return { wallet: publicOf(holder), migratedV2: next };
}

// Every wallet the password opens, with v1's moved in when it opens: the
// unlock's work, and what each change of the vault checks the password with.
// `opened` is empty for a password that opens nothing; `v1Left` says v1 opened
// but couldn't be moved this time, and stays. `keys` are the password's, for
// a change to seal with.
async function openVault(password, commit = {}) {
  const { v1, v2 } = await readStored();
  if (!v1 && !v2) throw new Error(NO_VAULT);
  // A vault this version can't read stays as it is; v1's phrase beside it
  // still opens, and stays too.
  if (!isVaultV2(v2) && !isSealed(v1)) throw new Error(UNSUPPORTED);
  await checkUnlockRateLimit();

  const keys = keyring(password);
  const wallets = (isVaultV2(v2) ? v2.wallets : []).filter(isWallet);
  const opened = (
    await Promise.all(wallets.map(async (w) => ({ ...publicOf(w), mnemonic: await openSealed(w, keys) })))
  ).filter((w) => w.mnemonic !== null);
  const fromV1 = isSealed(v1) ? await openSealed(v1, keys) : null;
  let v1Left = false;
  let migratedV2 = null;
  if (fromV1 !== null) {
    let moved;
    try {
      const res = await moveV1(v1, fromV1, keys, opened, commit, v2);
      moved = res.wallet;
      migratedV2 = res.migratedV2;
    } catch (err) {
      // Never resurrect or unlock a v1 vault that was cleared, replaced, or revoked while decrypting/moving.
      if (err?.staleVault || err?.vaultLocked) throw err;
      // Compute v1's ID BEFORE re-checking storage below so a clear or replacement
      // during the async WebCrypto digest cannot return a stale mnemonic.
      const id = await v1WalletId(v1);
      // v1 stays, and opens this time as it did before: the next unlock moves it.
      v1Left = true;
      moved = { id, n: nextNumber([...wallets, ...opened]) };
    }
    if (!opened.some((w) => w.id === moved.id || samePhrase(w.mnemonic, fromV1))) opened.push({ ...moved, mnemonic: fromV1 });
  }
  opened.sort(byNumber);
  if (v1Left) {
    // Only return the legacy fallback after positively verifying v1 and every pre-existing v2 wallet
    // are still intact with no further async gaps; propagate storage read errors (fail-closed).
    const { v1: currentV1, v2: currentV2 } = await readStored();
    const preV2Wallets = isVaultV2(v2) ? v2.wallets : [];
    const preV2Intact = preV2Wallets.every((want) => {
      const got = isVaultV2(currentV2) ? currentV2.wallets.find((w) => w.id === want.id) : null;
      return Boolean(got && sameRecord(got, want));
    });
    if (!currentV1 || !sameRecord(currentV1, v1) || !preV2Intact) {
      throw Object.assign(new Error(NO_VAULT), { staleVault: true });
    }
    return { record: currentV2, opened, v1Left, keys, migratedV2: null };
  }
  return { record: await readV2(), opened, v1Left, keys, migratedV2 };
}

// ---------------------------------------------------------------------------
// Tauri: Stronghold
// ---------------------------------------------------------------------------

function isBadFileKeyError(err) {
  const msg = String(err?.message ?? err ?? "");
  return msg.includes("BadFileKey") || msg.includes("invalid file");
}

async function tauriVaultExists() {
  const { exists, BaseDirectory } = await import("@tauri-apps/plugin-fs");
  return await exists(STRONGHOLD_SNAPSHOT_FILE, {
    baseDir: BaseDirectory.AppData,
  });
}

async function tauriDeleteVaultSnapshot() {
  const { remove, BaseDirectory } = await import("@tauri-apps/plugin-fs");
  // A change of password cut short may have left the one before or the new one beside it.
  for (const file of [STRONGHOLD_NEXT_FILE, STRONGHOLD_OLD_FILE]) await remove(file, { baseDir: BaseDirectory.AppData }).catch(() => {});
  try {
    await remove(STRONGHOLD_SNAPSHOT_FILE, { baseDir: BaseDirectory.AppData });
  } catch (err) {
    const msg = String(err?.message ?? err ?? "");
    // Ignore "file not found" but surface permission / other errors.
    if (msg.includes("NotFound") || msg.includes("does not exist") || msg.includes("os error 2")) {
      return;
    }
    throw err;
  }
}

async function tauriGetStrongholdPath(file = STRONGHOLD_SNAPSHOT_FILE) {
  const { appDataDir, join } = await import("@tauri-apps/api/path");
  return await join(await appDataDir(), file);
}

async function tauriLoadStronghold(password, file = STRONGHOLD_SNAPSHOT_FILE) {
  const { Stronghold } = await import("@tauri-apps/plugin-stronghold");
  const path = await tauriGetStrongholdPath(file);
  return await Stronghold.load(path, password);
}

async function tauriGetOrCreateClient(stronghold) {
  try {
    return await stronghold.loadClient(STRONGHOLD_CLIENT_PATH);
  } catch {
    return await stronghold.createClient(STRONGHOLD_CLIENT_PATH);
  }
}

const textOf = (bytes) => (bytes ? new TextDecoder().decode(new Uint8Array(bytes)) : null);
const bytesOf = (text) => Array.from(new TextEncoder().encode(text));

async function strongholdList(store) {
  try {
    const list = JSON.parse(textOf(await store.get(STRONGHOLD_STORE_KEY_WALLETS)) ?? "[]");
    return Array.isArray(list) ? list.filter((w) => typeof w?.id === "string" && Number.isInteger(w?.n)) : [];
  } catch {
    return [];
  }
}

// One session with the snapshot: loaded with the password, `fn` run with its
// store, then unloaded. Stronghold keeps one instance per snapshot, and
// unloading ends it, so sessions run one after another. A snapshot that
// doesn't load with the password is almost always a wrong password.
// `check` is for a load again with the password that just loaded it: a
// failure then isn't a wrong password. `file`, another snapshot than the
// vault's: a new password's, as it's made.
async function strongholdSession(password, fn, { create = false, check = false, file = STRONGHOLD_SNAPSHOT_FILE } = {}) {
  let stronghold;
  try {
    stronghold = await tauriLoadStronghold(password, file);
  } catch (err) {
    if (create && isBadFileKeyError(err)) {
      throw new Error(
        "A wallet already exists for this app, but the password does not match. Go to Settings → Reset wallet vault to replace it."
      );
    }
    if (create || check) throw err;
    throw await incorrectPassword();
  }
  try {
    let client;
    if (create) client = await tauriGetOrCreateClient(stronghold);
    else {
      try {
        client = await stronghold.loadClient(STRONGHOLD_CLIENT_PATH);
      } catch {
        // No client means no vault has been created yet.
        throw new Error(NO_VAULT);
      }
    }
    return await fn(client.getStore(), stronghold);
  } finally {
    // Unloading takes its decrypted records out of the app. One that didn't
    // unload isn't closed: said, and the session fails, whatever it did.
    let closed = true;
    try {
      await stronghold.unload();
    } catch (err) {
      closed = false;
      console.error("The wallet vault didn't close:", err?.message ?? err);
    }
    if (!closed) throw new Error(NOT_CLOSED);
  }
}

// The wallets the snapshot holds, read as they're kept.
async function strongholdWallets(store) {
  const out = [];
  for (const w of await strongholdList(store)) {
    const mnemonic = textOf(await store.get(strongholdWalletKey(w.id)));
    if (mnemonic !== null) out.push({ id: w.id, n: w.n, mnemonic });
  }
  return out.sort(byNumber);
}

const listBytes = (wallets) => bytesOf(JSON.stringify(wallets.map(publicOf)));

// Whether the snapshot, loaded again with the password, holds just `wallets`.
async function strongholdHolds(password, wallets, file = STRONGHOLD_SNAPSHOT_FILE) {
  return strongholdSession(
    password,
    async (store) => {
      const back = await strongholdWallets(store);
      return back.length === wallets.length && wallets.every((h) => back.some((w) => w.id === h.id && w.mnemonic === h.mnemonic));
    },
    { check: true, file }
  ).catch(() => false);
}

// A new password for the snapshot, which Stronghold can't seal again in
// place: a new snapshot made with it, holding `wallets`, loaded again to
// check it, then put in the vault's place, the one before kept beside it till
// the vault, loaded with the new password, holds them all. Cut short anywhere,
// the vault's file holds the old password's snapshot or the new one's, whole.
async function strongholdReseal(newPassword, wallets) {
  const fs = await import("@tauri-apps/plugin-fs");
  const here = { baseDir: fs.BaseDirectory.AppData };
  const both = { oldPathBaseDir: fs.BaseDirectory.AppData, newPathBaseDir: fs.BaseDirectory.AppData };
  // What a change cut short left.
  await fs.remove(STRONGHOLD_NEXT_FILE, here).catch(() => {});
  await strongholdSession(
    newPassword,
    async (store, stronghold) => {
      for (const w of wallets) await store.insert(strongholdWalletKey(w.id), bytesOf(w.mnemonic));
      await store.insert(STRONGHOLD_STORE_KEY_WALLETS, listBytes(wallets));
      await stronghold.save();
    },
    { create: true, file: STRONGHOLD_NEXT_FILE }
  );
  if (!(await strongholdHolds(newPassword, wallets, STRONGHOLD_NEXT_FILE))) {
    await fs.remove(STRONGHOLD_NEXT_FILE, here).catch(() => {});
    throw new Error(NOT_SAVED);
  }
  try {
    await fs.copyFile(STRONGHOLD_SNAPSHOT_FILE, STRONGHOLD_OLD_FILE, { fromPathBaseDir: fs.BaseDirectory.AppData, toPathBaseDir: fs.BaseDirectory.AppData });
    await fs.rename(STRONGHOLD_NEXT_FILE, STRONGHOLD_SNAPSHOT_FILE, both);
  } catch (error) {
    // Not put in its place: the vault is as it was, and no copy of it stays.
    for (const file of [STRONGHOLD_NEXT_FILE, STRONGHOLD_OLD_FILE]) await fs.remove(file, here).catch(() => {});
    throw error;
  }
  if (await strongholdHolds(newPassword, wallets)) {
    await fs.remove(STRONGHOLD_OLD_FILE, here).catch(() => {});
    return;
  }
  // Not sure of it: the snapshot before goes back, with its password.
  await fs.rename(STRONGHOLD_OLD_FILE, STRONGHOLD_SNAPSHOT_FILE, both).catch(() => {});
  throw new Error(NOT_SAVED);
}

// The snapshot as saved, loaded again with the password: it holds `wallets`,
// or it throws.
async function strongholdCheck(password, wallets) {
  if (!(await strongholdHolds(password, wallets))) throw new Error(NOT_SAVED);
}

// A change of the snapshot's wallets from `before` to `after`: `change` makes
// it in the store, then it's saved and checked. A change that didn't save as
// it should is undone: `before` put back (its keys and list, without the keys
// in `drop`), saved, and checked; when even that isn't sure, the next unlock
// reads what the snapshot holds.
async function strongholdChange(password, { before, after, drop = [] }, change) {
  const saved = await strongholdSession(
    password,
    async (store, stronghold) => {
      await change(store);
      await stronghold.save();
    },
    { check: true }
  ).then(() => strongholdHolds(password, after), () => false);
  if (saved) return;
  const putBack =
    (await strongholdHolds(password, before)) ||
    (await strongholdSession(
      password,
      async (store, stronghold) => {
        for (const id of drop) await store.remove(strongholdWalletKey(id));
        for (const w of before) await store.insert(strongholdWalletKey(w.id), bytesOf(w.mnemonic));
        await store.insert(STRONGHOLD_STORE_KEY_WALLETS, listBytes(before));
        await stronghold.save();
      },
      { check: true }
    ).then(() => strongholdHolds(password, before), () => false));
  throw new Error(putBack ? NOT_SAVED : NOT_CHECKED);
}

// Every wallet the snapshot holds, with v1's one phrase moved to a key of its
// own: saved, loaded again, and only then v1's key removed. `v1Left` says it
// couldn't be moved this time; it opens as before, and the next unlock moves it.
async function tauriOpen(password) {
  const exists = await tauriVaultExists().catch(() => false);
  if (!exists) throw new Error(NO_VAULT);
  await checkUnlockRateLimit();
  const { held, legacy } = await strongholdSession(password, async (store) => ({
    held: await strongholdWallets(store),
    legacy: textOf(await store.get(STRONGHOLD_STORE_KEY_MNEMONIC)),
  }));
  if (legacy === null) {
    if (!held.length) throw new Error(NO_VAULT);
    return { wallets: held, v1Left: false };
  }
  let holder = held.find((w) => samePhrase(w.mnemonic, legacy));
  // Named for the move, or, when another phrase has that name (downgraded and
  // set up again), another "v1-" one.
  const id = held.some((w) => w.id === STRONGHOLD_V1_WALLET_ID) ? `v1-${newWalletId()}` : STRONGHOLD_V1_WALLET_ID;
  const wallets = holder ? held : [...held, (holder = { id, n: nextNumber(held), mnemonic: legacy })];
  try {
    if (wallets !== held) {
      await strongholdSession(password, async (store, stronghold) => {
        await store.insert(strongholdWalletKey(holder.id), bytesOf(legacy));
        await store.insert(STRONGHOLD_STORE_KEY_WALLETS, listBytes(wallets));
        await stronghold.save();
      });
    }
    await strongholdSession(password, async (store, stronghold) => {
      const back = await strongholdWallets(store);
      if (!back.some((w) => w.id === holder.id && samePhrase(w.mnemonic, legacy))) throw new Error("not moved");
      await store.remove(STRONGHOLD_STORE_KEY_MNEMONIC);
      await stronghold.save();
    });
    return { wallets: wallets.sort(byNumber), v1Left: false };
  } catch {
    return { wallets: wallets.sort(byNumber), v1Left: true };
  }
}

// ---------------------------------------------------------------------------
// The vault's operations
// ---------------------------------------------------------------------------

// Opening can migrate v1. A commit gets the exact snapshot it opened, plus
// a single change. Never rebuild a sealed vault from only the wallets a
// password opened: entries held under another password must survive.
const sealedVault = {
  open: openVault,
  async commit(password, session, change, hooks) {
    const { record = null, opened = [] } = session ?? {};
    const { add, remove, newPassword } = change;
    if (!session) {
      const { v1, v2 } = await readStored();
      if (v1 || v2) throw new Error("A wallet vault already exists. Reset it first.");
    }
    const previous = record?.wallets ?? [];
    const keys = newPassword || !session ? keyring(newPassword ?? password) : session.keys;
    const like = newPassword ? freshSalt() : previous.find(w => opened.some(o => o.id === w.id)) ?? freshSalt();
    const changed = add ? [add] : newPassword ? opened : [];
    const phrases = new Map(changed.map(w => [w.id, w.mnemonic]));
    const retained = remove ? previous.filter(w => w.id !== remove) : previous;
    const wallets = await Promise.all((add ? [...retained, add] : retained).map(async w =>
      phrases.has(w.id) ? { ...publicOf(w), ...(await seal(phrases.get(w.id), keys, like)) } : w
    ));
    const next = { version: VAULT_VERSION, wallets };
    await writeV2(next, {
      previous: record, requireEmpty: !session && IS_WEB_BUILD, gone: remove ? [remove] : [],
      changed: changed.map(({ id, mnemonic }) => ({ id, mnemonic, keys })), ...hooks,
    });
    return next;
  },
};

const strongholdVault = {
  async open(password) {
    const { wallets, v1Left } = await tauriOpen(password);
    return { opened: wallets, v1Left };
  },
  async commit(password, session, { add, remove, newPassword }) {
    if (newPassword) return strongholdReseal(newPassword, session.opened);
    const before = session?.opened ?? [];
    const after = add ? [...before, add] : before.filter(w => w.id !== remove);
    const write = async store => {
      if (add) await store.insert(strongholdWalletKey(add.id), bytesOf(add.mnemonic));
      await store.insert(STRONGHOLD_STORE_KEY_WALLETS, listBytes(after));
      if (remove) await store.remove(strongholdWalletKey(remove));
    };
    if (session) return strongholdChange(password, { before, after, drop: add ? [add.id] : [] }, write);
    await strongholdSession(password, async (store, stronghold) => {
      if ((await strongholdList(store)).length || (await store.get(STRONGHOLD_STORE_KEY_MNEMONIC))) {
        throw new Error("A wallet vault already exists. Reset it first.");
      }
      await write(store);
      await stronghold.save();
    }, { create: true });
    await strongholdCheck(password, after);
    await storage.set({ [STORAGE_KEYS.VAULT]: { kind: "stronghold" } });
  },
};

const backend = () => isTauriRuntime() ? strongholdVault : sealedVault;

/**
 * Load vault metadata.
 *
 * - Extension/Web: the v2 vault, or v1's before it moved; null for none
 * - Tauri: returns a small sentinel object `{ kind: "stronghold" }`
 */
export async function loadVault() {
  // In Tauri we store secrets in Stronghold but keep a tiny, non-sensitive
  // sentinel in the key-value store so the UI can detect that a vault exists
  // without needing filesystem access.
  if (backend() === strongholdVault) {
    const items = await storage.get(STORAGE_KEYS.VAULT);
    const v = items[STORAGE_KEYS.VAULT] ?? null;
    if (v && typeof v === "object" && v.kind === "stronghold") return v;

    // Fallback for older runs that created the snapshot but did not set the
    // sentinel key yet.
    const exists = await tauriVaultExists().catch(() => false);
    return exists ? { kind: "stronghold" } : null;
  }

  const { v1, v2 } = await readStored();
  return v2 ?? v1;
}

/**
 * How many wallets the vault holds, whichever password opens each: v2's, and
 * v1's phrase while its move is still to come. Null in the desktop app, whose
 * snapshot opens whole with its one password.
 * @returns {Promise<number|null>}
 */
export async function countVaultWallets() {
  if (backend() === strongholdVault) return null;
  const { v1, v2 } = await readStored();
  const wallets = isVaultV2(v2) ? v2.wallets.filter(isWallet) : [];
  if (!isSealed(v1)) return wallets.length;
  const moved = await v1WalletId(v1);
  return wallets.length + (wallets.some((w) => w.id === moved) ? 0 : 1);
}

/**
 * A new vault with one wallet, where there is none.
 * @param {string} mnemonic
 * @param {string} password
 * @returns {Promise<{ id: string, n: number }>}
 */
export function createVault(mnemonic, password) {
  return vaultLock(async () => {
    const m = String(mnemonic ?? "").trim();
    const p = String(password ?? "");
    const wallet = { id: newWalletId(), n: 1 };

    const next = await backend().commit(p, null, { add: { ...wallet, mnemonic: m } });
    if (IS_WEB_BUILD) committedVaultRecords.set(wallet, next);
    await resetUnlockFailures();
    return wallet;
  });
}

// Initialize an empty web vault from authenticated phrases. Use the same
// guard, sealing, verified write, rollback and session proof as native unlock.
export function initializeVault(password, open, beforeCommit) {
  return vaultLock(async () => {
    await checkUnlockRateLimit();
    const wallets = await open();
    if (!wallets.length) throw await incorrectPassword();
    const keys = keyring(password);
    const like = freshSalt();
    const record = { version: VAULT_VERSION, wallets: await Promise.all(wallets.map(async w => ({
      ...publicOf(w), ...await seal(w.mnemonic, keys, like),
    }))) };
    const verify = keyring(password);
    await writeV2(record, {
      previous: null, requireEmpty: true, beforeCommit: () => beforeCommit(wallets),
      changed: wallets.map(({ id, mnemonic }) => ({ id, mnemonic, keys: verify })),
    });
    await resetUnlockFailures();
    const result = { wallets };
    committedVaultRecords.set(result, record);
    return result;
  });
}

/**
 * Every wallet the password opens, moving v1's vault over first.
 * Optional additional checks share the same guard. Reset failures only
 * after all credentials are verified.
 * @param {string} password
 * @param {{ held?: string[], verify?: () => Promise<boolean> }} [checks]
 * @returns {Promise<{ wallets: Array<{ id: string, n: number, mnemonic: string }> }>}
 */
export function unlockVault(password, { held = [], verify } = {}) {
  return vaultLock(async () => {
    const p = String(password ?? "");
    const { opened, migratedV2 } = await backend().open(p);
    if (!opened.length || held.some(id => !opened.some(w => w.id === id)) || (verify && !await verify())) {
      throw await incorrectPassword();
    }
    await resetUnlockFailures();
    const result = { wallets: opened };
    if (IS_WEB_BUILD && migratedV2) committedVaultRecords.set(result, migratedV2);
    return result;
  });
}

/**
 * Checks the password against the vault, for what asks for it again while a
 * wallet is open: it must open the wallet `id`, the one open. It gives nothing
 * back: a wrong one throws as an unlock's does, and counts as one.
 * @param {string} password
 * @param {string} id
 */
export function checkVaultPassword(password, id) {
  return vaultLock(async () => {
    const p = String(password ?? "");
    const { opened } = await backend().open(p);
    if (!opened.some((w) => w.id === String(id ?? ""))) throw await incorrectPassword();
    await resetUnlockFailures();
  });
}

/**
 * Checks the password before Reset wipes the vault: it must open a wallet
 * here. A wrong one throws as an unlock's does, and counts as one. A vault
 * this version can't read asks for none, as it says to reset it, and none
 * here has none to ask for.
 * @param {string} password
 */
export function checkResetPassword(password) {
  return vaultLock(async () => {
    const p = String(password ?? "");
    let opened;
    let migratedV2 = null;
    try {
      ({ opened, migratedV2 } = await backend().open(p));
    } catch (error) {
      if (!error?.staleVault && (error?.message === UNSUPPORTED || error?.message === NO_VAULT)) return;
      throw error;
    }
    if (!opened.length) throw await incorrectPassword();
    await resetUnlockFailures();
    if (IS_WEB_BUILD && migratedV2) {
      const token = {};
      committedVaultRecords.set(token, migratedV2);
      return token;
    }
  });
}

// The vault opened with the password for a change: refused for a wrong one,
// one that doesn't open every wallet in `held` (the IDs of those unlocked
// with one password) included, and while v1 is still to move (a write just
// failed; the next try moves it).
async function openForChange(password, { held = [], beforeCommit, onCommitted, onAbort, canRollback } = {}) {
  const store = backend();
  const hooks = { beforeCommit, onCommitted, onAbort, canRollback };
  const session = await store.open(password, hooks);
  const { record, opened, v1Left } = session;
  if (!opened.length || held.some(id => !opened.some(w => w.id === id))) throw await incorrectPassword();
  await resetUnlockFailures();
  if (store === sealedVault && record !== null && !isVaultV2(record)) throw new Error(UNSUPPORTED);
  if (v1Left || (store === sealedVault && !isVaultV2(record))) throw new Error(NOT_SAVED);
  return {
    opened,
    all: record ? record.wallets : opened,
    count: record ? record.wallets.filter(isWallet).length : opened.length,
    commit: change => store.commit(password, session, change, hooks),
  };
}

/**
 * Another wallet in the vault, sealed under the password that opens it: one
 * whose phrase is here already is refused (DUPLICATE_PHRASE).
 * @param {string} mnemonic
 * @param {string} password
 * @param {{ held?: string[], beforeCommit?: () => void, onCommitted?: (next?: object) => void, onAbort?: () => void, canRollback?: () => boolean }} [opts] - the IDs of the wallets unlocked now:
 *   the password must open each of them
 * @returns {Promise<{ id: string, n: number }>}
 */
export function addVaultWallet(mnemonic, password, opts) {
  return vaultLock(async () => {
    const phrase = String(mnemonic ?? "").trim();
    const { opened, all, commit } = await openForChange(String(password ?? ""), opts);
    if (opened.some(w => samePhrase(w.mnemonic, phrase))) throw new Error(DUPLICATE_PHRASE);
    const wallet = { id: newWalletId(), n: nextNumber([...all, ...opened]) };
    await commit({ add: { ...wallet, mnemonic: phrase } });
    return wallet;
  });
}

/**
 * Remove one wallet: the password must open it, and the others stay as they
 * are. The only wallet here isn't removed (Reset removes it).
 * @param {string} id
 * @param {string} password
 * @param {{ beforeCommit?: () => void, onCommitted?: (next?: object) => void, onAbort?: () => void, canRollback?: () => boolean }} [commit]
 */
export function removeVaultWallet(id, password, opts) {
  return vaultLock(async () => {
    const key = String(id ?? "");
    const { opened, all, count, commit } = await openForChange(String(password ?? ""), opts);
    if (!opened.some(w => w.id === key)) {
      if (all.some(w => w.id === key)) throw await incorrectPassword();
      throw new Error("That wallet isn't here.");
    }
    if (count < 2) throw new Error("This is the only wallet here. Reset removes it.");
    await commit({ remove: key });
    return true;
  });
}

/**
 * A new password: every phrase the old one opens sealed again under it. A
 * phrase it doesn't open stays as it is.
 * @param {string} password
 * @param {string} newPassword
 * @param {{ held?: string[], beforeCommit?: () => void, onCommitted?: (next?: object) => void, onAbort?: () => void, canRollback?: () => boolean }} [opts] - the IDs of the wallets unlocked now:
 *   the password must open each of them
 */
export function changeVaultPassword(password, newPassword, opts) {
  return vaultLock(async () => {
    const next = String(newPassword ?? "");
    if (!next) throw new Error("Enter a new password.");
    const { commit } = await openForChange(String(password ?? ""), opts);
    await commit({ newPassword: next });
    return true;
  });
}

/**
 * The recovery phrase of the wallet `id`, for Settings to show again: only for
 * the password that opens it. A wrong one throws as an unlock's does, and
 * counts as one.
 * @param {string} password
 * @param {string} id
 * @returns {Promise<string>}
 */
export function vaultPhrase(password, id) {
  return vaultLock(async () => {
    const p = String(password ?? "");
    const { opened } = await backend().open(p);
    const wallet = opened.find((w) => w.id === String(id ?? ""));
    if (!wallet) throw await incorrectPassword();
    await resetUnlockFailures();
    return wallet.mnemonic;
  });
}

/** Remove every wallet's phrase: the vault, v1's too, and the unlock guard. */
export function clearVault() {
  return vaultLock(async () => {
    if (IS_WEB_BUILD && pendingVaultClearCheck) {
      const check = pendingVaultClearCheck;
      pendingVaultClearCheck = null;
      check();
    }
    if (backend() === strongholdVault) {
      await tauriDeleteVaultSnapshot();
    }
    await storage.remove([STORAGE_KEYS.VAULT, STORAGE_KEYS.VAULT_V2, STORAGE_KEYS.UNLOCK_GUARD]);
  });
}
