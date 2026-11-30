import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "fake-indexeddb/auto";

import { bytesToHex, sha256Hex, toBytes } from "./bytes.js";
import bip39Vectors from "./fixtures/bip39-vectors.json";
import phoenix from "./fixtures/phoenix-testnet.json";
import { aggregateReply, envelopeCalls } from "./fixtures/multicallCodec.js";
import { networks } from "@dusk-network/networks";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("@dusk/w3sper", async () => {
  const { deriveBlsSecretKeyFromSeed, signBlsMessageBytes } = await import("./fixtures/blsKeys.js");
  // Minimal mock of w3sper primitives used by walletEngine.
  //
  // The real library uses a Key object that:
  // - toString() => base58
  // - valueOf() => Uint8Array bytes
  // - Symbol.toPrimitive("number") => profile index
  class Key {
    #buf;
    #index;
    #prefix;

    constructor(prefix, index, len) {
      this.#prefix = prefix;
      this.#index = index;
      this.#buf = new Uint8Array(len);
      this.#buf.fill(index & 0xff);
    }

    toString() {
      if (this.#prefix === "acct" && this.#index === 0 && globalThis.__W3SPER_FAIL_WALLET_ID__) {
        globalThis.__W3SPER_FAIL_WALLET_ID__ = false;
        throw new Error("wallet ID failed");
      }
      return `${this.#prefix}${this.#index}`;
    }

    valueOf() {
      return this.#buf.slice();
    }

    [Symbol.toPrimitive](hint) {
      if (hint === "number") return this.#index;
      if (hint === "string") return this.toString();
      return null;
    }
  }

  class Profile {
    #index;
    #account;
    #address;

    // `tag`, with __W3SPER_SEEDED_ACCOUNTS__: the seed's own, so each
    // recovery phrase makes accounts of its own.
    constructor(index, tag = "") {
      this.#index = index;
      this.#address = new Key(`addr${tag}`, index, 64);
      this.#account = new Key(`acct${tag}`, index, 96);
    }

    get account() {
      return this.#account;
    }

    get address() {
      return this.#address;
    }

    [Symbol.toPrimitive](hint) {
      if (hint === "number") return this.#index;
      return null;
    }
  }

  // As W3sper's: a profile's keys, issued by its generator, refused once
  // disposed. Every one issued is kept in __W3SPER_SIGNERS__, for tests to
  // see which were disposed.
  class ProfileSigner {
    #profile;
    #key;
    #disposed = false;

    constructor(profile, seed) {
      this.#profile = profile;
      this.#key = deriveBlsSecretKeyFromSeed(seed, Number(profile));
      globalThis.__W3SPER_SIGNERS__?.push(this);
    }

    get profile() {
      return this.#profile;
    }

    get account() {
      return this.#profile.account;
    }

    get address() {
      return this.#profile.address;
    }

    get disposed() {
      return this.#disposed;
    }

    assertLive() {
      if (this.#disposed) throw new Error("ProfileSigner has been disposed");
      return this;
    }

    async signBlsMessage(message) {
      this.assertLive();
      return signBlsMessageBytes(new Uint8Array(message), this.#key);
    }

    dispose() {
      this.#disposed = true;
    }

    [Symbol.toPrimitive](hint) {
      return this.#profile[Symbol.toPrimitive](hint);
    }
  }

  const isSigner = (value) => value instanceof ProfileSigner;

  class ProfileGenerator {
    #profiles = [];
    #own = new WeakSet();
    #seeder;

    constructor(seeder) {
      this.#seeder = seeder;
      globalThis.__W3SPER_LAST_SEEDER__ = seeder;
    }

    async #nth(n) {
      await globalThis.__W3SPER_PROFILE_GATE__?.(n);
      let profile;
      if (!globalThis.__W3SPER_SEEDED_ACCOUNTS__) profile = new Profile(n);
      else {
        const seed = await this.#seeder();
        profile = new Profile(n, `-${Array.from(seed.slice(0, 3), (b) => b.toString(16).padStart(2, "0")).join("")}-`);
      }
      this.#own.add(profile);
      return profile;
    }

    async signer(profile) {
      profile = await profile;
      if (!this.#own.has(profile)) throw new Error("Profile was not generated from this source");
      await globalThis.__W3SPER_SIGNER_GATE__?.(Number(profile));
      return new ProfileSigner(profile, new Uint8Array(await this.#seeder()));
    }

    next() {
      const index = this.#profiles.length || 1;
      if (globalThis.__W3SPER_FAIL_PROFILE_INDEX__ === index) {
        throw new Error("profile derivation failed");
      }
      const p = this.#nth(index);
      this.#profiles[index] = p;
      return p;
    }

    get default() {
      if (globalThis.__W3SPER_FAIL_PROFILE_INDEX__ === 0) {
        throw new Error("profile derivation failed");
      }
      if (typeof this.#profiles[0] === "undefined") {
        this.#profiles[0] = this.#nth(0);
      }
      return this.#profiles[0];
    }

    static typeOf(value) {
      const s = String(value ?? "");
      if (s.startsWith("addr")) return "address";
      if (s.startsWith("acct")) return "account";
      return "undefined";
    }
  }

  function buildSignedMoonlightBuffer(sigByte = 0x42) {
    const sig = new Uint8Array(48);
    sig.fill(sigByte);
    const payloadLen = 0n;

    const out = new Uint8Array(1 + 8 + Number(payloadLen) + sig.length);
    out[0] = 1; // Transaction enum variant: Moonlight
    new DataView(out.buffer).setBigUint64(1, payloadLen, true);
    out.set(sig, 1 + 8 + Number(payloadLen));
    return out;
  }

  class TxBuilder {
    profile;
    amount;
    ownerSigner = null;
    ownerSignersValue = [];
    paymentValue = "account";
    toValue = "";
    memoValue = "";
    gasValue = null;
    chainValue = null;
    nonceValue = null;
    depositValue = 0n;
    payloadValue = null;
    obfuscatedValue = false;

    constructor(profile, amount, options = {}) {
      this.profile = profile;
      this.amount = amount;
      if ("ownerProfile" in options || "ownerProfiles" in options) throw new TypeError("Stake owners require ownerSigner / ownerSigners");
      this.ownerSigner = options.ownerSigner ?? null;
      this.ownerSignersValue = Array.isArray(options.ownerSigners) ? options.ownerSigners : [];
      this.paymentValue = options.payment ?? "account";
    }

    to(v) {
      this.toValue = String(v ?? "");
      return this;
    }

    memo(v) {
      this.memoValue = String(v ?? "");
      return this;
    }

    payload(v) {
      this.payloadValue = v;
      return this;
    }

    deposit(v) {
      this.depositValue = BigInt(v ?? 0);
      return this;
    }

    gas(v) {
      this.gasValue = v;
      return this;
    }

    chain(v) {
      this.chainValue = v;
      return this;
    }

    nonce(v) {
      this.nonceValue = v;
      return this;
    }

    obfuscated() {
      this.obfuscatedValue = true;
      return this;
    }

    owner(signer) {
      this.ownerSigner = signer;
      return this;
    }

    ownerSigners(signers) {
      this.ownerSignersValue = Array.from(signers ?? []);
      return this;
    }

    shielded() {
      this.paymentValue = "address";
      return this;
    }

    public() {
      this.paymentValue = "account";
      return this;
    }

    async build() {
      // Held while __W3SPER_BUILD_GATE__ says, as W3sper's asks the node.
      await globalThis.__W3SPER_BUILD_GATE__?.(this);
      // Built with the keys its signers hold: refused once one is disposed.
      for (const signer of [this.profile, this.ownerSigner, ...this.ownerSignersValue]) if (isSigner(signer)) signer.assertLive();
      const hash = globalThis.__W3SPER_BUILT_HASH__;
      return { buffer: buildSignedMoonlightBuffer(), ...(hash ? { hash } : {}) };
    }
  }

  class Bookkeeper {
    constructor(treasury) {
      this.treasury = treasury;
    }
    get minimumStake() {
      return Promise.resolve(1n);
    }
    balance(identifier) {
      // A shielded balance is read with a profile's signer, never its address alone.
      if (String(identifier).startsWith("addr")) throw new TypeError("A ProfileSigner is required for address balance");
      if (isSigner(identifier)) identifier.assertLive();
      if (typeof globalThis.__W3SPER_BALANCE__ === "function") {
        return globalThis.__W3SPER_BALANCE__(identifier, this.treasury);
      }
      return Promise.resolve({ nonce: 0n, value: 0n });
    }
    stakeInfo(identifier) {
      if (typeof globalThis.__W3SPER_STAKE_INFO__ === "function") {
        return globalThis.__W3SPER_STAKE_INFO__(identifier);
      }
      return Promise.resolve({ amount: null, reward: 0n, faults: 0, hardFaults: 0 });
    }
    stakeKeys(identifier) {
      if (typeof globalThis.__W3SPER_STAKE_KEYS__ === "function") {
        return globalThis.__W3SPER_STAKE_KEYS__(identifier);
      }
      return Promise.resolve(null);
    }
    async pick() {
      return new Map([[new Uint8Array([0xee]), new Uint8Array([0x01])]]);
    }
    as(profile) {
      if (!isSigner(profile)) throw new TypeError("A ProfileSigner is required to build this transaction");
      return {
        transfer: (amount) => new TxBuilder(profile, amount),
        unshield: (amount) => new TxBuilder(profile, amount, { payment: "address" }),
        stake: (amount, options = {}) => {
          if (options.ownerSigners?.length && !options.ownerSigner) {
            throw new Error("ownerSigners cannot select the owner for a new stake; use ownerSigner");
          }
          return new TxBuilder(profile, amount, options);
        },
        topup: (amount, options) => new TxBuilder(profile, amount, { ...options, topup: true }),
        unstake: (amount, options) => new TxBuilder(profile, amount, options),
        withdraw: (amount, options) => new TxBuilder(profile, amount, options),
      };
    }
  }

  class Network {
    connected = false;
    __duskPatchedEndpoints = false;
    __duskProveKey = "";

    constructor(url) {
      this.url = url;
      this.blockHeight = 100n;
      this.contracts = { transferContract: { call: { num_notes: async () => 0n } } };
      this.query = async (query) => ({ block: { header: { hash: `block-${query.match(/height: (\d+)/)[1]}` } } });

      // W3sper's node, as its transactions hold it: its transaction rules,
      // held or refused while __W3SPER_TX_RULES__ says.
      const node = (this.node = {
        transactionRules: async () => {
          await globalThis.__W3SPER_TX_RULES__?.();
          return { rules: new Uint8Array(0) };
        },
      });

      // Wallet code expects a tx watcher surface for waitTxExecuted.
      this.transactions = {
        withId: (hash) => ({
          once: { executed: async () => ({ hash, success: true }) },
        }),
        // The node's check and hand-over, as a test's __W3SPER_EXECUTE_IMPL__
        // may ask them: each kept in __W3SPER_TX_STEPS__, the check held while
        // __W3SPER_PREVERIFY__ says.
        preverify: async (tx) => {
          globalThis.__W3SPER_TX_STEPS__?.push(["preverify", tx]);
          await globalThis.__W3SPER_PREVERIFY__?.(tx);
          return tx;
        },
        // Prepared as W3sper's is where __W3SPER_TX_RULES__ is set: the
        // node's rules first, and a failure there a preparation error, with
        // nothing broadcast. The node's answer held while __W3SPER_PROPAGATE__ says.
        propagate: async (tx) => {
          if (globalThis.__W3SPER_TX_RULES__) {
            try {
              await node.transactionRules();
            } catch (cause) {
              const error = new Error(cause?.message ?? String(cause), { cause });
              error.name = "TransactionPreparationError";
              throw error;
            }
          }
          globalThis.__W3SPER_TX_STEPS__?.push(["propagate", tx]);
          await globalThis.__W3SPER_PROPAGATE__?.(tx);
          return tx;
        },
      };
      this.dataDrivers = {
        register: vi.fn(),
      };
    }

    connect() {
      this.connected = true;
      return Promise.resolve(true);
    }

    disconnect() {
      this.connected = false;
    }

    close() {
      this.connected = false;
    }

    prove() {
      throw new Error("prove() not implemented in mock");
    }

    async execute(tx) {
      globalThis.__W3SPER_LAST_EXEC_TX__ = tx;
      if (typeof globalThis.__W3SPER_EXECUTE_IMPL__ === "function") {
        return await globalThis.__W3SPER_EXECUTE_IMPL__(tx);
      }
      return { hash: "0xmockhash", nonce: 42 };
    }
  }

  class Bookmark {
    static from(n) { return new Bookmark(n); }
    constructor(n) {
      this._n = BigInt(n ?? 0);
    }
    // The position as the node takes it: a u64, little-endian.
    get data() {
      const data = new Uint8Array(8);
      new DataView(data.buffer).setBigUint64(0, this._n, true);
      return data;
    }
    asUint() {
      return this._n;
    }
  }

  class AddressSyncer extends EventTarget {
    constructor(network) { super(); this.network = network; }
    async spent() { return []; }
    async notes(signers) {
      globalThis.__W3SPER_SCANNED__?.push(signers);
      for (const signer of signers ?? []) {
        if (!isSigner(signer)) throw new TypeError("A ProfileSigner is required to sync Phoenix notes");
        signer.assertLive();
      }
      return new ReadableStream({ start(controller) { controller.close(); } });
    }
    get root() {
      return Promise.resolve(new Uint8Array([0]));
    }
    async openings(picked) {
      return Array.from(picked ?? [], () => new Uint8Array([0]));
    }
  }

  class AccountSyncer {
    constructor(_network) {}
    async balances(profiles) {
      return (profiles ?? []).map(() => ({ nonce: 0n, value: 0n }));
    }
    async stakes() {
      return [{ amount: null, reward: 0n, faults: 0, hardFaults: 0 }];
    }
    async stakeKeys() {
      return [null];
    }
  }

  function useAsProtocolDriver(_bytes) {
    // no-op
  }

  // A data-driver contract as w3sper's: an argument encoded and an answer
  // decoded by its driver (here as JSON), a call sent as RUES sends it.
  class Contract {
    #id;
    #driver;
    #network;

    constructor({ contractId, driver, network }) {
      this.#id = Array.from(contractId, (b) => b.toString(16).padStart(2, "0")).join("");
      this.#driver = driver;
      this.#network = network;
    }

    get id() {
      return this.#id;
    }

    async encode(_fnName, args) {
      return new TextEncoder().encode(JSON.stringify(args ?? null));
    }

    get call() {
      return new Proxy(
        {},
        {
          get: (_t, fnName) => async (args) => {
            const res = await fetch(new URL(`/on/contracts:${this.#id}/${String(fnName)}`, this.#network.url), {
              method: "POST",
              body: await this.encode(fnName, args),
            });
            if (!res.ok) throw new Error(await res.text());
            return this.#driver.decodeOutputFn(String(fnName), new Uint8Array(await res.arrayBuffer()));
          },
        }
      );
    }
  }

  const dataDrivers = {
    DataDriverRegistry: class {
      register() {}
      async get(key) {
        globalThis.__W3SPER_DRIVER_GETS__?.push(key);
        // A driver that takes this long (ms) to load, as a cold one does.
        const ms = globalThis.__W3SPER_DRIVER_DELAYS__?.[key];
        if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
        const real = globalThis.__W3SPER_REAL_DRIVERS__?.[key];
        if (real) return real;
        return { decodeOutputFn: (_fnName, bytes) => JSON.parse(new TextDecoder().decode(bytes)) };
      }
    },
  };

  return {
    Bookkeeper,
    Bookmark,
    Contract,
    Network,
    ProfileGenerator,
    ProfileSigner,
    AddressSyncer,
    AccountSyncer,
    STAKE: "stake",
    dataDrivers,
    useAsProtocolDriver,
  };
});

// The shielded store, with a read of the profile's notes held while a test
// says (__NOTES_READ__).
vi.mock("./shieldedStore.js", async (importOriginal) => {
  const store = await importOriginal();
  return {
    ...store,
    getNotesMap: async (...args) => {
      await globalThis.__NOTES_READ__?.();
      return store.getNotesMap(...args);
    },
  };
});

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
// Another public BIP39 test phrase: a second wallet.
const OTHER_MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const NETWORK_KEY = "https://nodes.dusk.network";
const WALLET_ID = "acct0";

describe("walletEngine", () => {
  /** @type {typeof import('./walletEngine.js')} */
  let engine;

  beforeEach(async () => {
    vi.resetModules();
    globalThis.__W3SPER_LAST_EXEC_TX__ = null;
    globalThis.__W3SPER_EXECUTE_IMPL__ = null;
    globalThis.__W3SPER_BALANCE__ = null;
    globalThis.__W3SPER_STAKE_INFO__ = null;
    globalThis.__W3SPER_STAKE_KEYS__ = null;
    globalThis.__W3SPER_FAIL_PROFILE_INDEX__ = null;
    globalThis.__W3SPER_FAIL_WALLET_ID__ = false;
    globalThis.__W3SPER_LAST_SEEDER__ = null;
    globalThis.__W3SPER_PROFILE_GATE__ = null;
    globalThis.__W3SPER_DRIVER_DELAYS__ = null;
    globalThis.__W3SPER_BUILD_GATE__ = null;

    // walletEngine loads a WASM protocol driver via fetch() on first use.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
        text: async () => "",
      }))
    );

    engine = await import("./walletEngine.js");
  });

  afterEach(async () => {
    try {
      engine?.lock?.();
    } catch {
      // ignore
    }
    const store = await import("./shieldedStore.js");
    for (const index of [0, 1]) await store.clearNotes(NETWORK_KEY, WALLET_ID, index, { resetMeta: true });
    vi.unstubAllGlobals();
    delete globalThis.__W3SPER_EXECUTE_IMPL__;
    delete globalThis.__W3SPER_STAKE_INFO__;
    delete globalThis.__W3SPER_STAKE_KEYS__;
    delete globalThis.__W3SPER_FAIL_PROFILE_INDEX__;
    delete globalThis.__W3SPER_FAIL_WALLET_ID__;
    delete globalThis.__W3SPER_LAST_SEEDER__;
    delete globalThis.__W3SPER_PROFILE_GATE__;
    delete globalThis.__W3SPER_DRIVER_DELAYS__;
    delete globalThis.__W3SPER_BUILD_GATE__;
    delete globalThis.__NOTES_READ__;
  });

  async function prepareReviewCache(tip = 10n) {
    await engine.unlockWithMnemonic(MNEMONIC);
    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    await store.putShieldedMeta(NETWORK_KEY, WALLET_ID, 0, {
      checkpointBookmark: "0", checkpointBlock: "0", cursorBookmark: "10", cursorBlock: "100",
      anchorBlock: "100", anchorHash: "block-100",
    });
    const network = await engine.ensureNetwork();
    network.contracts = { transferContract: { call: { num_notes: async () => tip } } };
    return store;
  }

  it("review: reconciles distinct spent and unspent sets correctly", async () => {
    const store = await prepareReviewCache();
    const a = new Uint8Array([0xaa]), b = new Uint8Array([0xbb]), c = new Uint8Array([0xcc]);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[a, a], [b, b], [c, c]]));
    await store.markNullifiersSpent(NETWORK_KEY, WALLET_ID, 0, [a, b]);
    const { AddressSyncer } = await import("@dusk/w3sper");
    const spent = vi.spyOn(AddressSyncer.prototype, "spent").mockImplementation(async (nullifiers) =>
      nullifiers.filter(n => bytesToHex(n) === "bb").map(n => n.buffer)
    );
    try {
      await engine.startShieldedSync();
      expect((await store.getUnspentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex).sort()).toEqual(["aa", "cc"]);
      expect((await store.getSpentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex)).toEqual(["bb"]);
    } finally { spent.mockRestore(); }
  });

  it("review: does not report up-to-date when spent reconciliation fails", async () => {
    const store = await prepareReviewCache();
    const a = new Uint8Array([0xaa]);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[a, a]]));
    const { AddressSyncer } = await import("@dusk/w3sper");
    const spent = vi.spyOn(AddressSyncer.prototype, "spent").mockRejectedValue(new Error("Offline during nullifier check"));
    try {
      await engine.startShieldedSync();
      expect(spent).toHaveBeenCalled();
      expect(engine.getShieldedStatus().state).toBe("error");
      spent.mockResolvedValue([]);
      await engine.startShieldedSync();
      expect(engine.getShieldedStatus()).toMatchObject({ state: "done", lastError: "" });
    } finally { spent.mockRestore(); }
  });

  it.each(["lock", "profile", "network"])("caught-up reconciliation cannot write after %s changes", async (change) => {
    const store = await prepareReviewCache();
    const a = new Uint8Array([0xaa]);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[a, a]]));
    const { AddressSyncer } = await import("@dusk/w3sper");
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const spent = vi.spyOn(AddressSyncer.prototype, "spent").mockImplementation(async () => {
      entered.resolve();
      return await gate.promise;
    });
    const pending = engine.startShieldedSync();
    try {
      await entered.promise;
      if (change === "lock") engine.lock();
      else if (change === "profile") await engine.selectAccountIndex({ index: 1 });
      else engine.configure({ nodeUrl: "https://testnet.nodes.dusk.network" });
      expect(engine.getShieldedStatus().state).toBe("idle");
      gate.resolve([a.buffer]);
      await pending;
      expect(engine.isUnlocked()).toBe(change !== "lock");
      expect(engine.getShieldedStatus().state).toBe("idle");
      expect((await store.getUnspentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex)).toEqual(["aa"]);
    } finally { gate.resolve([]); await pending; spent.mockRestore(); }
  });

  it.each([false, true])("review: a cursor beyond the chain tip is not considered caught up (force=%s)", async (force) => {
    const store = await prepareReviewCache(9n);
    const orphan = new Uint8Array([0xaa]);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[orphan, orphan]]));
    const { AddressSyncer } = await import("@dusk/w3sper");
    const notes = vi.spyOn(AddressSyncer.prototype, "notes");
    try {
      await engine.startShieldedSync({ force });
      await vi.waitFor(() => expect(engine.getShieldedStatus().state).not.toBe("syncing"));
      expect(engine.getShieldedStatus().state).toBe("error");
      expect(engine.getShieldedStatus().lastError).toContain("behind");
      expect(store.metaCursor(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).bookmark).toBe(10n);
      expect(notes).not.toHaveBeenCalled();
      expect((await store.getNotesMap(NETWORK_KEY, WALLET_ID, 0)).size).toBe(1);
    } finally { notes.mockRestore(); }
  });

  it.each([[false, 1n], [false, 9n], [true, 9n], [false, 10n], [true, 10n]])(
    "rebuilds a replaced branch, preserving reservations and other profiles (force=%s, tip=%s)",
    async (force, tip) => {
      const store = await prepareReviewCache(tip);
      await store.putShieldedMeta(NETWORK_KEY, WALLET_ID, 0, { anchorHash: "old-branch" });
      const orphan = new Uint8Array([0xaa]), replacement = new Uint8Array([0xbb]);
      await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[orphan, orphan]]));
      await store.putNotesMap(NETWORK_KEY, WALLET_ID, 1, new Map([[orphan, orphan]]));
      await store.putPendingNullifiers(NETWORK_KEY, WALLET_ID, 0, [orphan], "pending-tx");
      const { AddressSyncer } = await import("@dusk/w3sper");
      const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockResolvedValueOnce(new ReadableStream({
        start(controller) {
          controller.enqueue([[new Map([[replacement, replacement]])], { bookmark: tip - 1n, blockHeight: 100n }]);
          controller.close();
        },
      }));
      try {
        expect((await engine.startShieldedSync({ force })).started).toBe(true);
        await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("done"));
        expect(notes.mock.calls[0][1].from.asUint()).toBe(0n);
        expect(notes.mock.calls[0][0].map(profile => +profile)).toEqual([0]);
        expect((await store.getUnspentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex)).toEqual(["bb"]);
        expect((await store.getUnspentNullifiers(NETWORK_KEY, WALLET_ID, 1)).map(bytesToHex)).toEqual(["aa"]);
        expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "pending-tx")).toEqual(["aa"]);
        expect(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).toMatchObject({ cursorBookmark: tip.toString(), anchorBlock: "100", anchorHash: "block-100" });
      } finally { notes.mockRestore(); }
    }
  );

  it.each([
    [false, "missing", 1n], [true, "missing", 1n],
    [false, "zero cursor", 1n], [true, "zero cursor", 1n],
    [false, "missing", 0n], [true, "missing", 0n],
    [false, "zero cursor", 0n], [true, "zero cursor", 0n],
  ])("clears spent-only legacy caches (force=%s, metadata=%s, tip=%s)", async (force, metadata, tip) => {
    const store = await prepareReviewCache(tip);
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0, { resetMeta: true });
    if (metadata === "zero cursor") {
      await store.putShieldedMeta(NETWORK_KEY, WALLET_ID, 0, { cursorBookmark: "0", cursorBlock: "0" });
    }
    const orphan = new Uint8Array([0xaa]), replacement = new Uint8Array([0xbb]);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[orphan, orphan]]));
    await store.markNullifiersSpent(NETWORK_KEY, WALLET_ID, 0, [orphan]);
    await store.putPendingNullifiers(NETWORK_KEY, WALLET_ID, 0, [new Uint8Array([0xcc])], "pending-tx");

    const meta = await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0);
    if (metadata === "missing") expect(meta).toBeNull();
    else expect(meta).toMatchObject({ cursorBookmark: "0", cursorBlock: "0" });
    expect(meta?.anchorHash).toBeUndefined();
    expect(await store.countNotes(NETWORK_KEY, WALLET_ID, 0)).toBe(0);
    expect((await store.getSpentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex)).toEqual(["aa"]);

    const { AddressSyncer } = await import("@dusk/w3sper");
    const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockResolvedValueOnce(new ReadableStream({
      start(controller) {
        if (tip > 0n) controller.enqueue([[new Map([[replacement, replacement]])], { bookmark: 0n, blockHeight: 100n }]);
        controller.close();
      },
    }));
    try {
      const scans = force || tip > 0n;
      expect((await engine.startShieldedSync({ force })).started).toBe(scans);
      await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("done"));
      const expected = tip > 0n ? ["bb"] : [];
      expect((await store.getUnspentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex)).toEqual(expected);
      expect(Array.from((await store.getSpendableNotesMap(NETWORK_KEY, WALLET_ID, 0)).keys()).map(bytesToHex)).toEqual(expected);
      expect(await store.getSpentNullifiers(NETWORK_KEY, WALLET_ID, 0)).toEqual([]);
      expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "pending-tx")).toEqual(["cc"]);
      const checkpoint = { cursorBookmark: tip.toString(), anchorBlock: "100", anchorHash: "block-100" };
      // A forced empty scan has no chunk to commit; the caught-up path anchors it below.
      expect(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).toEqual(
        force && tip === 0n ? null : expect.objectContaining(checkpoint)
      );
      if (scans) expect(notes.mock.calls[0][1].from.asUint()).toBe(0n);

      // A subsequent reconciliation must not resurrect the discarded note.
      expect((await engine.startShieldedSync()).started).toBe(false);
      expect(engine.getShieldedStatus()).toMatchObject({ state: "done", notes: expected.length, lastError: "" });
      expect((await store.getUnspentNullifiers(NETWORK_KEY, WALLET_ID, 0)).map(bytesToHex)).toEqual(expected);
      expect(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).toMatchObject(checkpoint);
      expect(notes).toHaveBeenCalledTimes(scans ? 1 : 0);
    } finally { notes.mockRestore(); }
  });

  it("does not publish caught-up status after cancellation during preflight", async () => {
    const store = await prepareReviewCache();
    const network = await engine.ensureNetwork();
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const query = vi.spyOn(network, "query").mockImplementation(async () => {
      entered.resolve();
      return await gate.promise;
    });
    const pending = engine.startShieldedSync();
    try {
      await entered.promise;
      engine.lock();
      gate.resolve({ block: { header: { hash: "block-100" } } });
      await pending;
      expect(engine.getShieldedStatus().state).toBe("idle");
      expect(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).toMatchObject({ cursorBookmark: "10" });
    } finally { gate.resolve({ block: { header: { hash: "block-100" } } }); await pending; query.mockRestore(); }
  });

  it("cancels a blocked note reader on lock without waiting for another chunk", async () => {
    await prepareReviewCache(11n);
    const { AddressSyncer } = await import("@dusk/w3sper");
    const cancel = vi.fn();
    let controller;
    const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockResolvedValue(new ReadableStream({
      start(c) { controller = c; }, cancel,
    }));
    try {
      await engine.startShieldedSync();
      await vi.waitFor(() => expect(notes).toHaveBeenCalled());
      engine.lock();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
      expect(engine.getShieldedStatus().state).toBe("idle");
    } finally { if (!cancel.mock.calls.length) controller.close(); notes.mockRestore(); }
  });

  it("commits the prefetched final chunk before stopping at the scan target", async () => {
    const store = await prepareReviewCache(12n);
    const network = await engine.ensureNetwork();
    const { AddressSyncer } = await import("@dusk/w3sper");
    const ahead = Promise.withResolvers();
    let scanning = false;
    const query = vi.spyOn(network, "query").mockImplementation(async () => {
      if (scanning) await ahead.promise;
      return { block: { header: { hash: "block-100" } } };
    });
    const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockImplementation(async function () {
      scanning = true;
      const syncer = this;
      let position = 10n;
      return new ReadableStream({ pull(controller) {
        const event = new Event("synciteration");
        Object.defineProperty(event, "detail", { value: {
          bookmarks: { current: position }, blocks: { current: 100n }, progress: Number(position) / 12,
        } });
        syncer.dispatchEvent(event);
        const note = new Uint8Array([Number(position)]);
        controller.enqueue([[new Map([[note, note]])], { bookmark: position, blockHeight: 100n }]);
        if (position++ === 11n) { ahead.resolve(); controller.close(); }
      } });
    });
    try {
      await engine.startShieldedSync();
      await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("done"));
      expect(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).toMatchObject({ cursorBookmark: "12" });
      expect((await store.getNotesMap(NETWORK_KEY, WALLET_ID, 0)).size).toBe(2);
    } finally { ahead.resolve(); notes.mockRestore(); query.mockRestore(); }
  });

  it("rejects scan data when the captured chain anchor changes mid-scan", async () => {
    const store = await prepareReviewCache(11n);
    const network = await engine.ensureNetwork();
    const { AddressSyncer } = await import("@dusk/w3sper");
    const query = vi.spyOn(network, "query");
    const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockImplementationOnce(async () => {
      query.mockResolvedValue({ block: { header: { hash: "replacement-branch" } } });
      return new ReadableStream({ start(controller) {
        controller.enqueue([[new Map()], { bookmark: 10n, blockHeight: 100n }]);
        controller.close();
      } });
    });
    try {
      await engine.startShieldedSync();
      await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("error"));
      expect(engine.getShieldedStatus().lastError).toContain("Chain changed");
      expect(await store.getShieldedMeta(NETWORK_KEY, WALLET_ID, 0)).toBeNull();
    } finally { notes.mockRestore(); query.mockRestore(); }
  });

  it.each(["lock", "profile", "network", "sync"])("does not publish abandoned unlock metadata errors after %s changes", async (change) => {
    const store = await import("./shieldedStore.js");
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const init = vi.spyOn(store, "ensureShieldedMeta").mockImplementationOnce(async () => {
      entered.resolve(); return await gate.promise;
    });
    try {
      await engine.unlockWithMnemonic(MNEMONIC);
      await entered.promise;
      if (change === "lock") engine.lock();
      else if (change === "profile") await engine.selectAccountIndex({ index: 1 });
      else if (change === "network") engine.configure({ nodeUrl: "https://testnet.nodes.dusk.network" });
      else {
        const network = await engine.ensureNetwork();
        network.contracts = { transferContract: { call: { num_notes: async () => 0n } } };
        await engine.startShieldedSync();
      }
      const status = engine.getShieldedStatus();
      gate.reject(new Error("Late metadata failure"));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(engine.getShieldedStatus()).toEqual(status);
    } finally { gate.resolve(null); init.mockRestore(); }
  });

  it("still surfaces a current unlock metadata failure", async () => {
    const store = await import("./shieldedStore.js");
    const init = vi.spyOn(store, "ensureShieldedMeta").mockRejectedValueOnce(new Error("Metadata unavailable"));
    try {
      await engine.unlockWithMnemonic(MNEMONIC);
      await vi.waitFor(() => expect(engine.getShieldedStatus()).toMatchObject({ state: "error", lastError: "Metadata unavailable" }));
    } finally { init.mockRestore(); }
  });

  it("allows a balance read to finish when only a newer sync supersedes its metadata read", async () => {
    const store = await prepareReviewCache();
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const count = vi.spyOn(store, "countNotes").mockImplementationOnce(async () => {
      entered.resolve(); return await gate.promise;
    });
    const balance = engine.getShieldedBalance();
    try {
      await entered.promise;
      await engine.startShieldedSync();
      gate.resolve(0);
      await expect(balance).resolves.toMatchObject({ value: 0n });
      expect(engine.getShieldedStatus().state).toBe("done");
    } finally { gate.resolve(0); await balance.catch(() => {}); count.mockRestore(); }
  });

  it("derives the CLI-aligned two default profiles on unlock", async () => {
    await engine.unlockWithMnemonic(MNEMONIC);

    expect(engine.getAccounts()).toEqual(["acct0", "acct1"]);
    expect(engine.getAddresses()).toEqual(["addr0", "addr1"]);
    expect(engine.getSelectedAccountIndex()).toBe(0);
  });

  it.each([0, 1])("keeps the current wallet when replacement profile %i fails", async (index) => {
    engine.configure({ accountCount: 1 });
    await engine.unlockWithMnemonic(MNEMONIC);
    globalThis.__W3SPER_FAIL_PROFILE_INDEX__ = index;
    engine.configure({ accountCount: 2 });

    await expect(engine.unlockWithMnemonic(OTHER_MNEMONIC)).rejects.toThrow(
      "profile derivation failed"
    );
    expect(engine.isUnlocked()).toBe(true);
    expect(engine.getAccounts()).toEqual(["acct0"]);
  });

  it("keeps the current wallet and clears the candidate seed when wallet ID derivation fails", async () => {
    engine.configure({ accountCount: 1 });
    await engine.unlockWithMnemonic(MNEMONIC);
    globalThis.__W3SPER_FAIL_WALLET_ID__ = true;

    await expect(engine.unlockWithMnemonic(OTHER_MNEMONIC)).rejects.toThrow("wallet ID failed");

    expect(engine.isUnlocked()).toBe(true);
    expect(engine.getAccounts()).toEqual(["acct0"]);
    expect((await globalThis.__W3SPER_LAST_SEEDER__()).every((byte) => byte === 0)).toBe(true);
  });

  it("names the wallet a recovery phrase makes without unlocking it, and refuses one that isn't a phrase", async () => {
    await expect(engine.walletIdOf("not a recovery phrase")).rejects.toThrow("That isn't a valid recovery phrase.");
    expect(globalThis.__W3SPER_LAST_SEEDER__).toBeNull();
    await expect(engine.walletIdOf(MNEMONIC)).resolves.toBe(WALLET_ID);
    expect(engine.isUnlocked()).toBe(false);
    expect((await globalThis.__W3SPER_LAST_SEEDER__()).every((byte) => byte === 0)).toBe(true);
  });

  // bip39-vectors.json: what bip39 3.1.0, the library before @scure/bip39,
  // made of each phrase, so a phrase opens the wallet it always opened.
  it("derives the seed bip39 3.1.0 derived from each recovery phrase, stray spaces and all", async () => {
    for (const { phrase, seed, words } of bip39Vectors.seeds) {
      await engine.unlockWithMnemonic(phrase);
      expect(bytesToHex(await globalThis.__W3SPER_LAST_SEEDER__()), `${words} words`).toBe(seed);
    }
  });

  it("accepts and refuses the recovery phrases bip39 3.1.0 did", async () => {
    for (const { case: name, phrase, valid } of bip39Vectors.verdicts) {
      const named = engine.walletIdOf(phrase);
      if (valid) await expect(named, name).resolves.toBe(WALLET_ID);
      else await expect(named, name).rejects.toThrow("That isn't a valid recovery phrase.");
    }
  });

  it("does not let a superseded unlock commit after lock", async () => {
    let releaseProfile;
    let profileStarted;
    const started = new Promise((resolve) => { profileStarted = resolve; });
    globalThis.__W3SPER_PROFILE_GATE__ = async (index) => {
      if (index !== 0) return;
      profileStarted();
      await new Promise((resolve) => { releaseProfile = resolve; });
    };

    const unlock = engine.unlockWithMnemonic(MNEMONIC);
    await started;
    engine.lock();
    releaseProfile();

    await expect(unlock).rejects.toThrow("Unlock superseded");
    expect(engine.isUnlocked()).toBe(false);
    expect(engine.getAccounts()).toEqual([]);
    expect((await globalThis.__W3SPER_LAST_SEEDER__()).every((byte) => byte === 0)).toBe(true);
  });

  // W3sper's ProfileSigner holds a profile's keys: the wallet issues one per
  // profile per unlock, and ends them with the unlock.
  describe("the profiles' signers", () => {
    const wallets = [
      { id: "w1", n: 1, mnemonic: MNEMONIC },
      { id: "w2", n: 2, mnemonic: OTHER_MNEMONIC },
    ];
    const DIGEST = `0x${"11".repeat(32)}`;
    let signers;

    // Holds the issuance of profile `index`'s signer till released.
    function holdSigner(index) {
      let release;
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      globalThis.__W3SPER_SIGNER_GATE__ = async (n) => {
        if (n !== index) return;
        entered();
        await new Promise((resolve) => { release = resolve; });
      };
      return { started, release: () => release() };
    }

    const send = (profileIndex = 0) =>
      engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct1", amount: "1", profileIndex });

    beforeEach(() => {
      signers = [];
      globalThis.__W3SPER_SIGNERS__ = signers;
      globalThis.__W3SPER_SEEDED_ACCOUNTS__ = true;
    });
    afterEach(() => {
      delete globalThis.__W3SPER_SIGNERS__;
      delete globalThis.__W3SPER_SIGNER_GATE__;
      delete globalThis.__W3SPER_SEEDED_ACCOUNTS__;
    });

    it("are issued on first use, one per profile per unlock, and build, sign and read shielded balances", async () => {
      engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 2, selectedAccountIndex: 0 });
      await engine.unlockWithMnemonic(MNEMONIC);
      expect(signers).toEqual([]);

      await send(0);
      await send(0);
      await engine.signTypedData({ digestHex: DIGEST, profileIndex: 0 });
      await engine.signMessage({ origin: "https://example.com", chainId: "dusk:2", message: "0x01", profileIndex: 0 });
      expect(signers).toHaveLength(1);
      expect(globalThis.__W3SPER_LAST_EXEC_TX__.profile).toBe(signers[0]);

      const read = [];
      globalThis.__W3SPER_BALANCE__ = async (identifier) => {
        read.push(identifier);
        return { value: 0n, spendable: 0n };
      };
      await engine.getShieldedBalance();
      expect(read).toEqual([signers[0], signers[0]]);

      await send(1);
      expect(signers.map(Number)).toEqual([0, 1]);
      expect(signers.some((signer) => signer.disposed)).toBe(false);
    });

    it("scan the profile's notes, and a lock disposes the signer the scan has", async () => {
      await prepareReviewCache(11n);
      const { AddressSyncer, ProfileSigner } = await import("@dusk/w3sper");
      const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockResolvedValueOnce(new ReadableStream({
        start(controller) {
          controller.enqueue([[new Map()], { bookmark: 10n, blockHeight: 100n }]);
          controller.close();
        },
      }));
      try {
        await engine.startShieldedSync();
        await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("done"));
        const [[scanned]] = notes.mock.calls;
        expect(scanned).toHaveLength(1);
        expect(scanned[0]).toBeInstanceOf(ProfileSigner);
        expect(Number(scanned[0])).toBe(0);
        engine.lock();
        expect(scanned[0].disposed).toBe(true);
      } finally { notes.mockRestore(); }
    });

    it("are all disposed on lock, and the next unlock issues its own", async () => {
      engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 2, selectedAccountIndex: 0 });
      await engine.unlockWithMnemonic(MNEMONIC);
      await send(0);
      await send(1);
      engine.lock();
      expect(signers.map((signer) => signer.disposed)).toEqual([true, true]);

      await engine.unlockWithMnemonic(MNEMONIC);
      await send(0);
      expect(signers).toHaveLength(3);
      expect(signers[2].disposed).toBe(false);
      expect(globalThis.__W3SPER_LAST_EXEC_TX__.profile).toBe(signers[2]);
    });

    it.each([
      ["a switch to another wallet", (engine) => engine.switchWallet({ walletKey: "w2" })],
      ["the same wallet unlocked again", (engine) => engine.unlockWallets({ wallets, walletKey: "w1" })],
    ])("are disposed on %s, whose signers are its own", async (_, replace) => {
      engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      await send(0);
      const [first] = signers;

      await replace(engine);
      expect(first.disposed).toBe(true);
      await send(0);
      expect(signers).toHaveLength(2);
      expect(signers[1].disposed).toBe(false);
      expect(globalThis.__W3SPER_LAST_EXEC_TX__.profile).toBe(signers[1]);
      expect(signers[1].account.toString()).toBe(engine.getAccounts()[0]);
    });

    it.each([
      ["a lock", (engine) => engine.lock()],
      ["a switch to another wallet", (engine) => engine.switchWallet({ walletKey: "w2" })],
    ])("dispose one whose issuance ends after %s, and nothing is built or signed with it", async (_, replace) => {
      engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      const held = holdSigner(0);
      const sending = send(0);
      const signing = engine.signTypedData({ digestHex: DIGEST, profileIndex: 0 });
      await held.started;

      const replaced = replace(engine);
      globalThis.__W3SPER_SIGNER_GATE__ = null;
      await replaced;
      held.release();

      await expect(sending).rejects.toThrow("Wallet locked");
      await expect(signing).rejects.toThrow("Wallet locked");
      expect(globalThis.__W3SPER_LAST_EXEC_TX__).toBeNull();
      expect(signers).toHaveLength(1);
      expect(signers[0].disposed).toBe(true);
    });

    describe("and a transaction they signed", () => {
      let steps;

      // W3sper's execute as it is now: built, then handed over, with no check of the node's first;
      // or as it was, with that check (`checks`).
      async function executeAs(checks) {
        const network = await engine.ensureNetwork();
        globalThis.__W3SPER_EXECUTE_IMPL__ = async (tx) => {
          const built = await tx.build();
          if (checks) await network.transactions.preverify(built.buffer);
          await network.transactions.propagate(built.buffer);
          return { ...built, hash: "0xsent", nonce: 1n };
        };
      }

      beforeEach(() => {
        steps = [];
        globalThis.__W3SPER_TX_STEPS__ = steps;
      });
      afterEach(() => {
        delete globalThis.__W3SPER_TX_STEPS__;
        delete globalThis.__W3SPER_PREVERIFY__;
        delete globalThis.__W3SPER_TX_RULES__;
        delete globalThis.__W3SPER_PROPAGATE__;
        delete globalThis.__W3SPER_BUILT_HASH__;
      });

      const REPLACED = [
        ["a lock", (engine) => engine.lock()],
        ["a switch to another wallet", (engine) => engine.switchWallet({ walletKey: "w2" })],
        ["the same wallet unlocked again", (engine) => engine.unlockWallets({ wallets, walletKey: "w1" })],
      ];
      const ENDED = "The wallet was locked or switched before this went out, so nothing was sent.";

      // A hold: `held` once it's reached, then waits till `release`.
      function hold() {
        let release;
        let entered;
        const held = new Promise((resolve) => { entered = resolve; });
        const wait = () => {
          entered();
          return new Promise((resolve) => { release = resolve; });
        };
        return { held, wait, release: () => release() };
      }

      describe.each(REPLACED)("after %s", (_, replace) => {
        it.each([
          ["once it was built", (network, gate) => {
            globalThis.__W3SPER_EXECUTE_IMPL__ = async (tx) => {
              const built = await tx.build();
              await gate.wait();
              await network.transactions.propagate(built.buffer);
              return { ...built, nonce: 1n };
            };
          }, []],
          ["as the node checked it", (_network, gate) => {
            globalThis.__W3SPER_PREVERIFY__ = gate.wait;
          }, ["preverify"]],
        ])("a payment from Send isn't checked by the node, nor told of as handed over, past what it reached %s", async (_where, holdAt, reached) => {
          engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
          await engine.unlockWallets({ wallets, walletKey: "w1" });
          const network = await engine.ensureNetwork();
          await executeAs(false);
          const gate = hold();
          holdAt(network, gate);
          globalThis.__W3SPER_BUILT_HASH__ = "0xbuilt";
          const told = vi.fn(async () => {});
          engine.setHandOverHook(told);

          const sending = engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct1", amount: "1", profileIndex: 0, sendId: "send-1" });
          await gate.held;
          globalThis.__W3SPER_PREVERIFY__ = null;
          await replace(engine);
          gate.release();

          const error = await sending.catch((e) => e);
          expect(error.message).toBe(ENDED);
          expect(error.data).toMatchObject({ sent: false });
          expect(steps.map(([step]) => step)).toEqual(reached);
          expect(told).not.toHaveBeenCalled();
        });

        it("isn't broadcast where it came as W3sper asked the node's rules to hand it over, and nothing went", async () => {
          engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
          await engine.unlockWallets({ wallets, walletKey: "w1" });
          await executeAs(false);
          const gate = hold();
          globalThis.__W3SPER_TX_RULES__ = gate.wait;

          const sending = send(0);
          await gate.held;
          globalThis.__W3SPER_TX_RULES__ = async () => {};
          await replace(engine);
          gate.release();

          const error = await sending.catch((e) => e);
          expect(error.message).toBe(ENDED);
          expect(error.data).toMatchObject({ sent: false });
          expect(steps.map(([step]) => step)).toEqual(["preverify"]);
        });

      });

      it.each([
        ["a lock", (engine) => engine.lock(), (engine) => engine.unlockWallets({ wallets, walletKey: "w1" }), null],
        ["a switch to another wallet", (engine) => engine.switchWallet({ walletKey: "w2" }), (engine) => engine.switchWallet({ walletKey: "w1" }), "1"],
        ["the same wallet unlocked again", (engine) => engine.unlockWallets({ wallets, walletKey: "w1" }), async () => {}, "1"],
      ])("keeps the nonce of a send whose answer came after %s only where no lock cleared what sends keep", async (_, replace, back, kept) => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await executeAs(false);
        const gate = hold();
        globalThis.__W3SPER_PROPAGATE__ = gate.wait;

        const sending = send(0);
        await gate.held;
        globalThis.__W3SPER_PROPAGATE__ = null;
        await replace(engine);
        gate.release();

        await expect(sending).resolves.toMatchObject({ hash: "0xsent" });
        await back(engine);
        expect(engine.lastOwnNonce({ profileIndex: 0 }).nonce).toBe(kept);
      });

      it("says nothing went where W3sper's preparation fails, before it broadcasts", async () => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await executeAs(false);
        globalThis.__W3SPER_TX_RULES__ = async () => {
          throw new Error("Node transaction rules are unavailable");
        };

        const error = await send(0).catch((e) => e);
        expect(error.message).toBe("Node transaction rules are unavailable");
        expect(error.data).toMatchObject({ sent: false });
        expect(steps.map(([step]) => step)).toEqual(["preverify"]);
      });

      it.each(REPLACED)("isn't made at all after %s while it waited to take its profile and signer", async (_, replace) => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        const network = await engine.ensureNetwork();
        network.connected = false;
        const gate = hold();
        vi.spyOn(network, "connect").mockImplementation(async () => {
          await gate.wait();
          network.connected = true;
          return true;
        });

        const sending = send(0);
        await gate.held;
        await replace(engine);
        gate.release();

        await expect(sending).rejects.toThrow(/Wallet locked|locked or switched/);
        expect(globalThis.__W3SPER_LAST_EXEC_TX__).toBeNull();
        expect(steps).toEqual([]);
      });

      it("isn't made from the queue after the same wallet is unlocked again behind another send", async () => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await executeAs(false);
        const gate = hold();
        globalThis.__W3SPER_PREVERIFY__ = gate.wait;

        const first = send(0);
        const second = send(0);
        await gate.held;
        globalThis.__W3SPER_PREVERIFY__ = null;
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        gate.release();

        await expect(first).rejects.toThrow(ENDED);
        await expect(second).rejects.toThrow("Wallet or network changed while transaction was queued");
        expect(steps.map(([step]) => step)).toEqual(["preverify"]);
      });

      it.each([false, true])("is checked by the node once, then handed over (W3sper checking it itself: %s)", async (checks) => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await executeAs(checks);

        await expect(send(0)).resolves.toMatchObject({ hash: "0xsent" });
        expect(steps.map(([step]) => step)).toEqual(["preverify", "propagate"]);
        expect(steps[0][1]).toBe(steps[1][1]);
      });

      it.each([
        ["a lock", (engine) => engine.lock()],
        ["a switch to another wallet", (engine) => engine.switchWallet({ walletKey: "w2" })],
        ["the same wallet unlocked again", (engine) => engine.unlockWallets({ wallets, walletKey: "w1" })],
      ])("isn't handed over after %s as the node checked it, and nothing went", async (_, replace) => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await executeAs(false);
        let release;
        let entered;
        const checking = new Promise((resolve) => { entered = resolve; });
        globalThis.__W3SPER_PREVERIFY__ = () => {
          entered();
          return new Promise((resolve) => { release = resolve; });
        };

        const sending = send(0);
        await checking;
        globalThis.__W3SPER_PREVERIFY__ = null;
        await replace(engine);
        release();

        const error = await sending.catch((e) => e);
        expect(error.message).toBe("The wallet was locked or switched before this went out, so nothing was sent.");
        expect(error.data).toMatchObject({ sent: false });
        expect(steps.map(([step]) => step)).toEqual(["preverify"]);
      });
    });

    it("drop a profile derived as another wallet unlocks: it's the wallet before's", async () => {
      engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      let release;
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      globalThis.__W3SPER_PROFILE_GATE__ = async (index) => {
        if (index !== 1) return;
        entered();
        await new Promise((resolve) => { release = resolve; });
      };
      const signing = engine.signTypedData({ digestHex: DIGEST, profileIndex: 1 });
      await started;

      await engine.switchWallet({ walletKey: "w2" });
      const accounts = engine.getAccounts();
      release();

      await expect(signing).rejects.toThrow("Wallet locked");
      expect(engine.getAccounts()).toEqual(accounts);
      expect(accounts).toHaveLength(1);
      expect(signers).toEqual([]);
    });

    it.each([
      ["typed data", (engine) => engine.signTypedData({ digestHex: DIGEST, profileIndex: 0 })],
      ["a message", (engine) => engine.signMessage({ origin: "https://example.com", chainId: "dusk:1", message: "0x01", profileIndex: 0 })],
      ["a sign-in", (engine) => engine.signAuth({ origin: "https://example.com", chainId: "dusk:1", nonce: "n-1", profileIndex: 0 })],
    ])("say the wallet locked, not W3sper's words, for %s whose signer a lock disposed under way", async (_, ask) => {
      engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      await ask(engine);
      const [signer] = signers;
      // Held as it signs: in the transaction signed for a message or sign-in, or in the typed data's own signature.
      let release;
      let entered;
      const signing = new Promise((resolve) => { entered = resolve; });
      const hold = async () => {
        entered();
        await new Promise((resolve) => { release = resolve; });
      };
      globalThis.__W3SPER_BUILD_GATE__ = hold;
      const sign = signer.signBlsMessage.bind(signer);
      vi.spyOn(signer, "signBlsMessage").mockImplementation(async (message) => {
        await hold();
        return sign(message);
      });

      const asked = ask(engine);
      await signing;
      engine.lock();
      release();

      const error = await asked.catch((e) => e);
      expect(error.message).toBe("Wallet locked");
      expect(signer.disposed).toBe(true);
    });

    describe.each([
      ["typed data", (engine) => engine.signTypedData({ digestHex: DIGEST, profileIndex: 0 })],
      ["a message", (engine) => engine.signMessage({ origin: "https://example.com", chainId: "dusk:1", message: "0x01", profileIndex: 0 })],
      ["a sign-in", (engine) => engine.signAuth({ origin: "https://example.com", chainId: "dusk:1", nonce: "n-1", profileIndex: 0 })],
    ])("and %s asked for before", (_, ask) => {
      it.each([
        ["a switch to another wallet", (engine) => engine.switchWallet({ walletKey: "w2" })],
        ["the same wallet unlocked again", (engine) => engine.unlockWallets({ wallets, walletKey: "w1" })],
      ])("is refused after %s, never signed by the signer kept for its index since", async (_, replace) => {
        engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        // Held as the node is asked its chain, after the profile was taken.
        const answer = globalThis.fetch;
        let held = false;
        let release;
        let entered;
        const asking = new Promise((resolve) => { entered = resolve; });
        vi.stubGlobal("fetch", vi.fn(async (url, init) => {
          if (!held && String(url).endsWith("/on/node/info")) {
            held = true;
            entered();
            await new Promise((resolve) => { release = resolve; });
          }
          return answer(url, init);
        }));
        const asked = ask(engine);
        await asking;

        await replace(engine);
        await ask(engine);
        expect(signers).toHaveLength(1);
        const [kept] = signers;
        const used = [vi.spyOn(kept, "assertLive"), vi.spyOn(kept, "signBlsMessage")];
        release();

        await expect(asked).rejects.toThrow("Wallet locked");
        for (const spy of used) expect(spy).not.toHaveBeenCalled();
        expect(kept.disposed).toBe(false);
      });
    });
  });

  describe("more than one recovery phrase", () => {
    const OTHER = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    const wallets = [
      { id: "w1", n: 1, mnemonic: MNEMONIC },
      { id: "w2", n: 2, mnemonic: OTHER },
    ];

    beforeEach(() => {
      globalThis.__W3SPER_SEEDED_ACCOUNTS__ = true;
    });
    afterEach(() => {
      delete globalThis.__W3SPER_SEEDED_ACCOUNTS__;
    });

    async function accountsOf(mnemonic) {
      engine.lock();
      await engine.unlockWithMnemonic(mnemonic);
      const accounts = engine.getAccounts();
      engine.lock();
      return accounts;
    }

    it("unlocks one of them and switches to another without a password", async () => {
      const [first, second] = [await accountsOf(MNEMONIC), await accountsOf(OTHER)];
      expect(first).not.toEqual(second);

      await engine.unlockWallets({ wallets, walletKey: "w2" });
      expect(engine.getWalletKey()).toBe("w2");
      expect(engine.getAccounts()).toEqual(second);
      expect(engine.getWallets()).toEqual([{ key: "w1", n: 1 }, { key: "w2", n: 2 }]);

      await engine.switchWallet({ walletKey: "w1" });
      expect(engine.getWalletKey()).toBe("w1");
      expect(engine.getAccounts()).toEqual(first);
      await engine.switchWallet({ walletKey: "w2" });
      expect(engine.getAccounts()).toEqual(second);

      // Each wallet's contacts at their own place, with their own key.
      const sealed = await engine.sealContactsRecord("{}");
      await engine.switchWallet({ walletKey: "w1" });
      await expect(engine.openContactsRecords({ [sealed.namespace]: sealed.record })).resolves.toMatchObject({ text: null });
    });

    it("gives a held wallet's accounts, as unlocking it makes them, without switching to it", async () => {
      const second = await accountsOf(OTHER);
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      const first = engine.getAccounts();

      await expect(engine.walletAccountsOf({ walletKey: "w2" })).resolves.toEqual(second);
      await expect(engine.walletAccountsOf({ walletKey: "w1" })).resolves.toEqual(first);
      expect([engine.getWalletKey(), engine.getAccounts()]).toEqual(["w1", first]);
      await expect(engine.walletAccountsOf({ walletKey: "gone" })).rejects.toThrow("That wallet isn't here.");
      engine.lock();
      await expect(engine.walletAccountsOf({ walletKey: "w2" })).rejects.toThrow("Wallet locked");
    });

    it("shares a public balance read for a few seconds per wallet, profile and network, never another wallet's, and reads again after a send", async () => {
      const reads = [];
      globalThis.__W3SPER_BALANCE__ = vi.fn(async (account) => {
        reads.push(String(account));
        return { nonce: 0n, value: BigInt(reads.length) };
      });
      globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async (tx) => ({ hash: "0xsent", nonce: tx.nonceValue + 1n }));
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        const first = await engine.getPublicBalance();
        // The popup asks again as it draws: the same read.
        await expect(Promise.all([engine.getPublicBalance(), engine.getPublicBalance({ profileIndex: 0 })])).resolves.toEqual([first, first]);
        expect(reads).toHaveLength(1);

        // Another profile, another wallet's same profile, another network: each its own read.
        await engine.getPublicBalance({ profileIndex: 1 });
        await engine.switchWallet({ walletKey: "w2" });
        await expect(engine.getPublicBalance()).resolves.not.toEqual(first);
        engine.configure({ nodeUrl: "https://testnet.nodes.dusk.network" });
        await engine.getPublicBalance();
        expect(reads).toHaveLength(4);
        expect(new Set(reads.slice(0, 3)).size).toBe(3);

        // A few seconds on, or after a send: read again.
        now.mockReturnValue(1_000_000 + 5_001);
        await engine.getPublicBalance();
        await engine.getPublicBalance();
        expect(reads).toHaveLength(5);
        await engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct0", amount: "1" });
        await engine.getPublicBalance();
        expect(reads).toHaveLength(6);
      } finally {
        now.mockRestore();
        delete globalThis.__W3SPER_EXECUTE_IMPL__;
      }
    });

    it("keeps a wallet's next nonce through a switch away and back, while its send is pending; not past its removal or a lock", async () => {
      const nonces = [];
      globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async (tx) => {
        nonces.push(tx.nonceValue);
        return { hash: `0xhash${nonces.length}`, nonce: tx.nonceValue + 1n };
      });
      const send = () => engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct0", amount: "1" });
      try {
        // The node still has wallet 1's first send pending: its account's nonce reads 0.
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await send();
        await engine.switchWallet({ walletKey: "w2" });
        await engine.switchWallet({ walletKey: "w1" });
        await send();
        expect(nonces).toEqual([0n, 1n]);

        // Wallet 2 removed and added again, or a lock: its nonce is read from the node again.
        await engine.switchWallet({ walletKey: "w2" });
        await send();
        await engine.switchWallet({ walletKey: "w1" });
        engine.removeWallet({ walletKey: "w2" });
        engine.addWallet({ walletKey: "w2", n: 2, mnemonic: wallets[1].mnemonic });
        await engine.switchWallet({ walletKey: "w2" });
        await send();
        engine.lock();
        await engine.unlockWallets({ wallets, walletKey: "w1" });
        await send();
        expect(nonces).toEqual([0n, 1n, 0n, 0n, 0n]);
      } finally {
        delete globalThis.__W3SPER_EXECUTE_IMPL__;
      }
    });

    it("unlocks the first wallet when the one asked for isn't there", async () => {
      await engine.unlockWallets({ wallets, walletKey: "gone" });
      expect(engine.getWalletKey()).toBe("w1");
    });

    it("forgets every phrase on lock", async () => {
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      engine.lock();
      expect(engine.getWallets()).toEqual([]);
      expect(engine.getWalletKey()).toBe("");
      await expect(engine.switchWallet({ walletKey: "w2" })).rejects.toThrow("Wallet locked");

      await engine.unlockWallets({ wallets: wallets.slice(0, 1) });
      await expect(engine.switchWallet({ walletKey: "w2" })).rejects.toThrow("That wallet isn't here.");
    });

    it("lets a lock during a switch win: nothing is unlocked after it", async () => {
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      let release;
      let started;
      const entered = new Promise((resolve) => { started = resolve; });
      globalThis.__W3SPER_PROFILE_GATE__ = async (index) => {
        if (index !== 0) return;
        started();
        await new Promise((resolve) => { release = resolve; });
      };

      const switching = engine.switchWallet({ walletKey: "w2" });
      await entered;
      engine.lock();
      release();

      await expect(switching).rejects.toThrow("Unlock superseded");
      expect(engine.isUnlocked()).toBe(false);
      expect(engine.getWallets()).toEqual([]);
      expect(engine.getAccounts()).toEqual([]);
    });

    it("stays on its wallet when a switch fails", async () => {
      await engine.unlockWallets({ wallets, walletKey: "w1" });
      const before = engine.getAccounts();
      globalThis.__W3SPER_FAIL_PROFILE_INDEX__ = 1;

      await expect(engine.switchWallet({ walletKey: "w2" })).rejects.toThrow("profile derivation failed");
      expect(engine.isUnlocked()).toBe(true);
      expect(engine.getWalletKey()).toBe("w1");
      expect(engine.getAccounts()).toEqual(before);
    });

    it("keeps an added phrase, once, and forgets a removed one, never the one unlocked", async () => {
      await engine.unlockWallets({ wallets: wallets.slice(0, 1) });
      expect(() => engine.addWallet({ walletKey: "w2", n: 2, mnemonic: "" })).toThrow(/recovery phrase/);
      expect(engine.addWallet({ walletKey: "w2", n: 2, mnemonic: OTHER })).toEqual([{ key: "w1", n: 1 }, { key: "w2", n: 2 }]);
      // Asked twice, as a retried message may.
      expect(engine.addWallet({ walletKey: "w2", n: 2, mnemonic: OTHER })).toHaveLength(2);
      expect(() => engine.addWallet({ walletKey: "w2", n: 2, mnemonic: MNEMONIC })).toThrow(/here already/);

      expect(() => engine.removeWallet({ walletKey: "w1" })).toThrow(/another wallet first/);
      await engine.switchWallet({ walletKey: "w2" });
      expect(engine.removeWallet({ walletKey: "w1" })).toEqual([{ key: "w2", n: 2 }]);
      await expect(engine.switchWallet({ walletKey: "w1" })).rejects.toThrow("That wallet isn't here.");
    });

    it("refuses wallets without an ID, a number or a phrase", async () => {
      for (const bad of [[{ n: 1, mnemonic: MNEMONIC }], [{ id: "w1", mnemonic: MNEMONIC }], [{ id: "w1", n: 1 }], [wallets[0], wallets[0]]]) {
        await expect(engine.unlockWallets({ wallets: bad })).rejects.toThrow(/needs an ID/);
      }
      await expect(engine.unlockWallets({ wallets: [] })).rejects.toThrow(/No wallet/);
      expect(engine.isUnlocked()).toBe(false);
    });
  });

  it("keeps the contacts' key from the seed, here and only while unlocked: another seed's fails closed", async () => {
    await expect(engine.sealContactsRecord("{}")).rejects.toThrow("Wallet locked");
    await engine.unlockWithMnemonic(MNEMONIC);
    const { contactsNamespace } = await import("./contactsCrypto.js");
    const book = JSON.stringify({ 1: { id: "1", name: "Alice (landlord, private)", address: "acct9" } });
    const sealed = await engine.sealContactsRecord(book);
    expect(sealed.namespace).toBe(await contactsNamespace(WALLET_ID));
    expect(JSON.stringify(sealed.record)).not.toContain("landlord");
    const records = { [sealed.namespace]: sealed.record };
    expect(await engine.openContactsRecords(records)).toEqual({ namespace: sealed.namespace, text: book });
    // No record at its place: none.
    expect(await engine.openContactsRecords({ elsewhere: sealed.record })).toEqual({ namespace: sealed.namespace, text: null });

    engine.lock();
    await expect(engine.openContactsRecords(records)).rejects.toThrow("Wallet locked");
    await expect(engine.sealContactsRecord(book)).rejects.toThrow("Wallet locked");

    // Another recovery phrase at the same place (this mock's profiles don't
    // depend on the seed) can't read them.
    await engine.unlockWithMnemonic(OTHER_MNEMONIC);
    await expect(engine.openContactsRecords(records)).rejects.toThrow("couldn't be read with this wallet's key");
    // The same one again can.
    await engine.unlockWithMnemonic(MNEMONIC);
    expect((await engine.openContactsRecords(records)).text).toBe(book);
  });

  it.each(["decrypt", "encrypt"])("returns nothing a contacts %s made when the wallet locked during it", async (step) => {
    await engine.unlockWithMnemonic(MNEMONIC);
    const sealed = await engine.sealContactsRecord(JSON.stringify({ 1: { id: "1", name: "Alice (landlord, private)" } }));
    const records = { [sealed.namespace]: sealed.record };
    // The lock lands while WebCrypto works, after the key was checked.
    const real = crypto.subtle[step].bind(crypto.subtle);
    const during = vi.spyOn(crypto.subtle, step).mockImplementationOnce(async (...args) => {
      engine.lock();
      return real(...args);
    });
    try {
      const work = step === "decrypt" ? engine.openContactsRecords(records) : engine.sealContactsRecord("{}");
      await expect(work).rejects.toThrow("Wallet locked");
      expect(during).toHaveBeenCalledTimes(1);
    } finally {
      during.mockRestore();
    }
  });

  it("drops a contacts key made for a wallet that locked meanwhile", async () => {
    await engine.unlockWithMnemonic(MNEMONIC);
    const sealing = engine.sealContactsRecord("{}");
    engine.lock();
    await expect(sealing).rejects.toThrow("Wallet locked");
  });

  it("restores multiple derived accounts on unlock", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 1 });
    await engine.unlockWithMnemonic(MNEMONIC);

    expect(engine.isUnlocked()).toBe(true);
    expect(engine.getAccounts()).toEqual(["acct0", "acct1"]);
    expect(engine.getAddresses()).toEqual(["addr0", "addr1"]);
    expect(engine.getSelectedAccountIndex()).toBe(1);
  });

  it("selectAccountIndex derives missing profiles sequentially", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    expect(engine.getAccounts()).toEqual(["acct0"]);

    const res = await engine.selectAccountIndex({ index: 1 });
    expect(res.selectedAccountIndex).toBe(1);
    expect(res.accounts).toEqual(["acct0", "acct1"]);
    expect(engine.getSelectedAccountIndex()).toBe(1);
  });

  it("selectAccountIndex invalidates stale shielded sync status", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const started = await engine.startShieldedSync({ force: true });
    expect(started.started).toBe(true);
    expect(engine.getShieldedStatus().state).toBe("syncing");

    await engine.selectAccountIndex({ index: 1 });
    expect(engine.getSelectedAccountIndex()).toBe(1);
    expect(engine.getShieldedStatus()).toMatchObject({
      state: "idle",
      progress: 0,
      notes: 0,
      cursorBookmark: "0",
      cursorBlock: "0",
      lastError: "",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(engine.getShieldedStatus().state).toBe("idle");
  });

  it("signMessage signs a domain-separated envelope (uses selected profileIndex)", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const origin = "https://example.com";
    const chainId = "dusk:2";
    const message = "0x0102";

    const msgBytes = toBytes(message);
    const messageHash = await sha256Hex(msgBytes);
    const messageLen = msgBytes.length;

    const res = await engine.signMessage({
      origin,
      chainId,
      message,
      profileIndex: 1,
    });

    expect(res.account).toBe("acct1");
    expect(res.origin).toBe(origin);
    expect(res.chainId).toBe(chainId);
    expect(res.messageHash).toBe(`0x${messageHash}`);
    expect(res.messageLen).toBe(messageLen);
    expect(res.signature).toMatch(/^0x[0-9a-f]+$/i);
    expect(res.payload).toMatch(/^0x[0-9a-f]+$/i);

    const memo = [
      "Dusk Connect SignMessage v1",
      `Origin: ${origin}`,
      `Chain ID: ${chainId}`,
      "Account: acct1",
      `Message Hash: 0x${messageHash}`,
      `Message Len: ${messageLen}`,
    ].join("\n");

    const memoHex = bytesToHex(new TextEncoder().encode(memo));
    expect(res.payload.endsWith(memoHex)).toBe(true);
  });

  it("signMessage signs a Uint8Array that extension messaging turned into an object, as its bytes", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const bytes = new TextEncoder().encode("I agree to the shop terms");
    const res = await engine.signMessage({
      origin: "https://example.com",
      chainId: "dusk:2",
      message: JSON.parse(JSON.stringify(bytes)),
      profileIndex: 0,
    });
    expect(res.messageHash).toBe(`0x${await sha256Hex(bytes)}`);
    expect(res.messageLen).toBe(bytes.length);
  });

  it("signMessage refuses plain text instead of signing bytes guessed from it", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    for (const message of ["I agree to the shop terms", "SGVsbG8sIER1c2sh"]) {
      await expect(
        engine.signMessage({ origin: "https://example.com", chainId: "dusk:2", message, profileIndex: 0 })
      ).rejects.toThrow("Unsupported message encoding");
    }
  });

  // The RPC layer checks its own snapshot, but engineCall is mocked in those
  // tests, so this is the only place the engine-side guard actually runs.
  // Without it a stale approval would still read, or produce a signature.
  it.each([
    ["a public balance read", (engine, ctx) => engine.getPublicBalance({ profileIndex: 0, ...ctx })],
    [
      "signing",
      (engine, ctx) =>
        engine.signMessage({ origin: "https://example.com", chainId: "dusk:2", message: "0x0102", profileIndex: 0, ...ctx }),
    ],
    ["typed-data signing", (engine, ctx) => engine.signTypedData({ digestHex: `0x${"11".repeat(32)}`, profileIndex: 0, ...ctx })],
  ])("rejects %s when the approved engine context changed", async (_, run) => {
    engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const stale = { walletId: WALLET_ID, profileIndex: 0, account: "acct0", nodeUrl: "https://different.example" };
    await expect(run(engine, { _approvalContext: stale })).rejects.toThrow("Wallet changed while awaiting approval");
  });

  it("signs typed data when the approved engine context still matches", async () => {
    engine.configure({
      nodeUrl: NETWORK_KEY,
      accountCount: 1,
      selectedAccountIndex: 0,
    });
    await engine.unlockWithMnemonic(MNEMONIC);

    const accounts = engine.getAccounts();
    const res = await engine.signTypedData({
      digestHex: `0x${"11".repeat(32)}`,
      profileIndex: 0,
      _approvalContext: {
        walletId: WALLET_ID,
        profileIndex: 0,
        account: accounts[0],
        nodeUrl: NETWORK_KEY,
      },
    });

    expect(res.account).toBe(accounts[0]);
    expect(res.signature).toMatch(/^0x[0-9a-f]{96}$/);
    expect(res.publicKeyHex).toMatch(/^0x[0-9a-f]{192}$/);
  });

  it("sends a contract call, as a stake with Sozu, only on the wallet, profile and node its review was for", async () => {
    engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    const stake = { kind: "contract_call", privacy: "public", contractId: "72".repeat(32), fnName: "sozu_stake", fnArgs: [0, 232, 118, 72, 23, 0, 0, 0], amount: "0", deposit: "100000000000", profileIndex: 1 };
    const reviewed = { walletId: WALLET_ID, profileIndex: 1, account: "acct1", nodeUrl: NETWORK_KEY };

    for (const changed of [{ nodeUrl: "https://testnet.nodes.dusk.network" }, { profileIndex: 0, account: "acct0" }, { walletId: "acct9" }]) {
      await expect(engine.sendTransaction({ ...stake, _approvalContext: { ...reviewed, ...changed } })).rejects.toThrow(
        "Wallet changed while awaiting approval"
      );
    }
    expect(globalThis.__W3SPER_LAST_EXEC_TX__).toBeNull();

    await expect(engine.sendTransaction({ ...stake, _approvalContext: reviewed })).resolves.toEqual({ hash: "0xmockhash", nonce: 42 });
    expect(globalThis.__W3SPER_LAST_EXEC_TX__.profile.account.toString()).toBe("acct1");
  });

  it("sends a shielded transfer only on the wallet, profile and node its review was for", async () => {
    engine.configure({ nodeUrl: NETWORK_KEY, accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[new Uint8Array([0xaa]), new Uint8Array([0x01])]]));
    const send = { kind: "transfer", privacy: "shielded", to: "addr0", amount: "1", profileIndex: 0 };
    const reviewed = { walletId: WALLET_ID, profileIndex: 0, account: "acct0", nodeUrl: NETWORK_KEY };

    await expect(
      engine.sendTransaction({ ...send, _approvalContext: { ...reviewed, nodeUrl: "https://testnet.nodes.dusk.network" } })
    ).rejects.toThrow("Wallet changed while awaiting approval");
    expect(globalThis.__W3SPER_LAST_EXEC_TX__).toBeNull();

    await expect(engine.sendTransaction({ ...send, _approvalContext: reviewed })).resolves.toMatchObject({ hash: expect.any(String) });
    expect(globalThis.__W3SPER_LAST_EXEC_TX__).not.toBeNull();
  });

  it("signAuth returns the signed canonical login envelope", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const origin = "https://example.com";
    const chainId = "dusk:2";

    const res = await engine.signAuth({
      origin,
      chainId,
      nonce: "nonce-123",
      statement: "hello",
      profileIndex: 0,
    });

    expect(res.account).toBe("acct0");
    expect(res.origin).toBe(origin);
    expect(res.chainId).toBe(chainId);
    expect(res.nonce).toBe("nonce-123");
    expect(res.message).toContain("Dusk Connect SignAuth v1");
    expect(res.message).toContain("Account: acct0");
    expect(res.message).toContain("Statement: hello");
    expect(res.message).toContain(`URI: ${origin}`);
    expect(res.message).toContain(`Chain ID: ${chainId}`);
    expect(res.message).toContain("Nonce: nonce-123");
    expect(res.message).toContain("Issued At:");
    expect(res.message).toContain("Expiration Time:");
    expect(res.issuedAt).toMatch(/Z$/);
    expect(res.expiresAt).toMatch(/Z$/);

    const msgHex = bytesToHex(new TextEncoder().encode(res.message));
    expect(res.payload.endsWith(msgHex)).toBe(true);
  });

  it("sendTransaction respects profileIndex (transfer)", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const result = await engine.sendTransaction({
      kind: "transfer",
      privacy: "public",
      to: "acct0",
      amount: "1",
      memo: "hi",
      gas: { limit: "1", price: "1" },
      profileIndex: 1,
    });

    expect(result).toEqual({ hash: "0xmockhash", nonce: 42 });

    const tx = globalThis.__W3SPER_LAST_EXEC_TX__;
    expect(tx).toBeTruthy();
    expect(tx.profile?.account?.toString?.()).toBe("acct1");
    expect(tx.toValue).toBe("acct0");
    expect(tx.memoValue).toBe("hi");
  });

  it("sends nothing to a recipient the network's file blocks, whichever screen or site asked", async () => {
    await engine.unlockWithMnemonic(MNEMONIC);
    const { account } = networks.mainnet.display.blocklist.find((entry) => entry.reason === "compromised");

    await expect(engine.sendTransaction({ kind: "transfer", privacy: "public", to: account, amount: "1" })).rejects.toThrow(
      "Transfer restricted: this recipient address has been reported as compromised."
    );
    expect(globalThis.__W3SPER_LAST_EXEC_TX__).toBeNull();
  });

  it("sendTransaction requires transfer privacy and validates recipient rail", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    await expect(
      engine.sendTransaction({ kind: "transfer", to: "acct0", amount: "1" })
    ).rejects.toThrow(/privacy is required/i);
    await expect(
      engine.sendTransaction({ kind: "transfer", privacy: " ", to: "acct0", amount: "1" })
    ).rejects.toThrow(/privacy is required/i);
    await expect(
      engine.sendTransaction({ kind: "transfer", privacy: "private", to: "acct0", amount: "1" })
    ).rejects.toThrow(/Invalid privacy/);
    await expect(
      engine.sendTransaction({ kind: "transfer", privacy: "public", to: "addr0", amount: "1" })
    ).rejects.toThrow(/Public transfer requires/);
    await expect(
      engine.sendTransaction({ kind: "transfer", privacy: "shielded", to: "acct0", amount: "1" })
    ).rejects.toThrow(/Shielded transfer requires/);
  });

  it("serializes transactions against their initially selected profile", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    let releaseFirst;
    let markFirstStarted;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
    const profiles = [];
    const nonces = [];
    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async (tx) => {
      profiles.push(Number(tx.profile));
      nonces.push(tx.nonceValue);
      if (profiles.length === 1) {
        markFirstStarted();
        await firstGate;
      }
      return { hash: `0xhash${profiles.length}`, nonce: tx.nonceValue + 1n };
    });

    const first = engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct0", amount: "1" });
    const second = engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct0", amount: "1" });
    await firstStarted;
    expect(profiles).toEqual([0]);
    await engine.selectAccountIndex({ index: 1 });
    releaseFirst();
    await Promise.all([first, second]);

    expect(profiles).toEqual([0, 0]);
    expect(nonces).toEqual([0n, 1n]);
  });

  it("rejects a queued transaction after the network changes", async () => {
    engine.configure({ accountCount: 1, nodeUrl: "https://node-a.example" });
    await engine.unlockWithMnemonic(MNEMONIC);
    let releaseFirst;
    let markFirstStarted;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async () => {
      markFirstStarted();
      await firstGate;
      return { hash: "0xhash", nonce: 1 };
    });
    const params = { kind: "transfer", privacy: "public", to: "acct0", amount: "1" };

    const first = engine.sendTransaction(params);
    const second = engine.sendTransaction(params);
    await firstStarted;
    engine.configure({ nodeUrl: "https://node-b.example" });
    releaseFirst();

    await expect(first).resolves.toMatchObject({ hash: "0xhash" });
    await expect(second).rejects.toThrow("Wallet or network changed");
    expect(globalThis.__W3SPER_EXECUTE_IMPL__).toHaveBeenCalledOnce();
  });

  it("serializes concurrent Phoenix transfers until pending nullifiers are written", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    const notes = new Map();
    notes.set(new Uint8Array([0xaa]), new Uint8Array([0x01]));
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, notes);

    let releaseFirst = () => {};
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted = () => {};
    const firstStarted = new Promise((resolve) => {
      markFirstStarted = resolve;
    });
    const executeStarts = [];
    let secondSpendableAtStart = null;

    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async () => {
      executeStarts.push(Date.now());
      if (executeStarts.length === 1) {
        markFirstStarted();
        await firstGate;
        return { hash: "0xfirst", nullifiers: [new Uint8Array([0xaa])] };
      }

      const spendable = await store.getSpendableNotesMap(NETWORK_KEY, WALLET_ID, 0);
      secondSpendableAtStart = Array.from(spendable.keys()).map((key) => bytesToHex(key));
      return { hash: "0xsecond", nullifiers: [new Uint8Array([0xbb])] };
    });

    const first = engine.sendTransaction({
      kind: "transfer",
      privacy: "shielded",
      to: "addr0",
      amount: "1",
    });
    const second = engine.sendTransaction({
      kind: "transfer",
      privacy: "shielded",
      to: "addr0",
      amount: "1",
    });

    await firstStarted;
    expect(executeStarts).toHaveLength(1);

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(
      expect.arrayContaining([
        { hash: "0xfirst", nonce: undefined, nullifiers: [new Uint8Array([0xaa])] },
        { hash: "0xsecond", nonce: undefined, nullifiers: [new Uint8Array([0xbb])] },
      ])
    );

    expect(secondSpendableAtStart).toEqual([]);
    expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "0xfirst")).toEqual(["aa"]);
    expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "0xsecond")).toEqual(["bb"]);
  });

  it("keeps no reservation of a Phoenix send that a lock and a new unlock overtook", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([[new Uint8Array([0xaa]), new Uint8Array([0x01])]]));

    const started = Promise.withResolvers();
    const executed = Promise.withResolvers();
    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async () => {
      started.resolve();
      await executed.promise;
      return { hash: "0xlate", nullifiers: [new Uint8Array([0xaa])] };
    });
    const send = engine.sendTransaction({ kind: "transfer", privacy: "shielded", to: "addr0", amount: "1" });
    await started.promise;
    // Reset meanwhile: locked, then unlocked again (here with the same accounts).
    engine.lock();
    await engine.unlockWithMnemonic(MNEMONIC);
    executed.resolve();
    await send.catch(() => {});
    expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "0xlate")).toEqual([]);
  });

  it("persists returned nullifiers for shielded contract calls", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    const notes = new Map();
    notes.set(new Uint8Array([0xcc]), new Uint8Array([0x01]));
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, notes);

    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async () => ({
      hash: "0xcontract",
      nullifiers: [new Uint8Array([0xcc])],
    }));

    const result = await engine.sendTransaction({
      kind: "contract_call",
      privacy: "shielded",
      to: "addr0",
      amount: "0",
      deposit: "0",
      contractId: "00".repeat(32),
      fnName: "transfer",
      fnArgs: "0x",
    });

    expect(result).toEqual({
      hash: "0xcontract",
      nonce: undefined,
      nullifiers: [new Uint8Array([0xcc])],
    });
    expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "0xcontract")).toEqual(["cc"]);
  });

  it("persists returned nullifiers for unshield transactions", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    const notes = new Map();
    notes.set(new Uint8Array([0xdd]), new Uint8Array([0x01]));
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, notes);

    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async () => ({
      hash: "0xunshield",
      nullifiers: [new Uint8Array([0xdd])],
    }));

    const result = await engine.sendTransaction({
      kind: "unshield",
      amount: "1",
    });

    expect(result).toEqual({
      hash: "0xunshield",
      nullifiers: [new Uint8Array([0xdd])],
    });
    expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "0xunshield")).toEqual(["dd"]);
  });

  it.each([
    ["at hand", null],
    ["loading slowly", { sozu_pool: 5 }],
  ])("reads Sozu's hub names, pool, balances, fees and switches in one Multicall for Dusk query, with its pool driver %s", async (_, delays) => {
    globalThis.__W3SPER_DRIVER_DELAYS__ = delays;
    globalThis.__W3SPER_DRIVER_GETS__ = [];
    await engine.unlockWithMnemonic(MNEMONIC);
    const MULTICALL = "93de287b7d349d678a0038fe7772e8960e1a84a1b5da2d0b1f62f532616ce1d4";
    const ids = {
      pool: "6fdfdc713a18fc6ca2ad20eb2b4a3305a935ef47d6a872d9a4df8bc9fd9d169e",
      substrate: "bc6f50f7404d098cdd1117b15dddab6f6f3dad01c5ce3c5ce9b68a8b60bc4c1d",
      "staked-dusk": "eb158fceeae76e59b28c1e6857eb50cf6a7a69532817fc455458096aab527980",
    };
    const u64 = (...values) => {
      const out = new Uint8Array(8 * values.length);
      values.forEach((v, i) => new DataView(out.buffer).setBigUint64(8 * i, BigInt(v), true));
      return out;
    };
    // Every reply in rkyv, as the contracts give it: no driver decodes them.
    const answer = ({ contract, fnName, args }) => {
      if (fnName === "contract") {
        const name = Object.keys(ids).find((n) => args.includes(n));
        return Uint8Array.of(1, ...ids[name].match(/../g).map((b) => parseInt(b, 16)));
      }
      if (fnName === "exchange_rate") return u64(3, 1);
      if (fnName === "balance_of") return contract === ids.pool ? u64(5) : u64(7);
      if (fnName === "stake_fee_rate") return args === "\u0000" ? u64(1, 400) : u64(15, 100);
      return Uint8Array.of(0);
    };
    const node = vi.fn(async (input, init) => {
      if (String(input).endsWith(`/on/contracts:${MULTICALL}/aggregate`)) {
        return new Response(aggregateReply(envelopeCalls(init.body).map(answer)));
      }
      return new Response(new ArrayBuffer(8));
    });
    vi.stubGlobal("fetch", node);

    const status = await engine.getSozuStatus();

    expect(status).toMatchObject({
      configured: true,
      source: "hub",
      contracts: { hub: "b32c917e76abc6fcf2edbee0fa70231d8e19c405b18421794a11badfc66d2f26", ...ids },
      pool: { totalStakeLux: "3", tokenTotalSupply: "1", exchangeRate: 3 },
      position: { poolBalanceLux: "5", stDuskBalanceLux: "7" },
      fees: { deposit: { numerator: "1", denominator: "400" }, reward: { numerator: "15", denominator: "100" } },
      features: { maintenance: false, synchronization: false },
      reason: "",
    });
    const queries = () => node.mock.calls.filter(([input]) => String(input).includes("/on/contracts:"));
    expect(queries().map(([input]) => String(input))).toEqual([`${NETWORK_KEY}/on/contracts:${MULTICALL}/aggregate`]);
    const calls = envelopeCalls(queries()[0][1].body);
    expect(calls.map((c) => `${c.contract.slice(0, 8)}.${c.fnName}`)).toEqual([
      "b32c917e.contract",
      "b32c917e.contract",
      "b32c917e.contract",
      "6fdfdc71.exchange_rate",
      "6fdfdc71.balance_of",
      "eb158fce.balance_of",
      "bc6f50f7.stake_fee_rate",
      "bc6f50f7.stake_fee_rate",
      "bc6f50f7.is_feature_enabled",
      "bc6f50f7.is_feature_enabled",
    ]);
    // The account as the pool's driver encodes it, for both balances.
    expect(calls[5].args).toBe(calls[4].args);
    // Only the pool's driver is loaded; the hub has none.
    expect([...new Set(globalThis.__W3SPER_DRIVER_GETS__)]).toEqual(["sozu_pool"]);

    // Asked again as the popup draws, and the public balance beside it: the same reads.
    const balances = vi.fn(async () => ({ nonce: 0n, value: 0n }));
    globalThis.__W3SPER_BALANCE__ = balances;
    await engine.getSozuStatus();
    await engine.getPublicBalance();
    expect(queries()).toHaveLength(1);
    // The next refresh, a few seconds on: one query again, the hub asked again in it, as it can name others.
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_001);
    try {
      await engine.getSozuStatus();
      await engine.getPublicBalance();
    } finally {
      later.mockRestore();
    }
    expect(queries()).toHaveLength(2);
    expect(balances).toHaveBeenCalledTimes(1);
    expect(envelopeCalls(queries()[1][1].body).map((c) => `${c.contract.slice(0, 8)}.${c.fnName}`)).toEqual(
      calls.map((c) => `${c.contract.slice(0, 8)}.${c.fnName}`)
    );
    delete globalThis.__W3SPER_DRIVER_GETS__;
  });

  it("reads a token's balance once for a few seconds per profile, and again after a send", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    const TOKEN = "cd".repeat(32);
    const node = vi.fn(async () => new Response(new TextEncoder().encode('"42"')));
    vi.stubGlobal("fetch", node);
    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async (tx) => ({ hash: "0xsent", nonce: tx.nonceValue + 1n }));
    const reads = () => node.mock.calls.filter(([url]) => String(url).endsWith(`/on/contracts:${TOKEN}/balance_of`)).length;
    try {
      // The assets view asks on every draw until the answer comes.
      await expect(Promise.all([engine.getDrc20Balance({ contractId: TOKEN }), engine.getDrc20Balance({ contractId: TOKEN })])).resolves.toEqual(["42", "42"]);
      // The first also asks the token which driver it takes, once.
      expect(reads()).toBe(2);
      await engine.getDrc20Balance({ contractId: TOKEN, profileIndex: 1 });
      expect(reads()).toBe(3);
      await engine.sendTransaction({ kind: "transfer", privacy: "public", to: "acct0", amount: "1" });
      await engine.getDrc20Balance({ contractId: TOKEN });
      expect(reads()).toBe(4);
    } finally {
      delete globalThis.__W3SPER_EXECUTE_IMPL__;
    }
  });

  describe("a token that has no note of which driver it takes", () => {
    const BOB = "sqrtP6LvrNqtDWn4cic3hCXZatjoW3U3V2NoCPKt7QMkS2J3Lt7LZ7LZ9YZ7Go7N63RJcSP89GBxDS1Sgg9Fqq17LsvX9FAnCbZcV1LyqSTGRg4fdi8aoq75jdomJEgsC4y";
    let tokens = 0;
    // A token new to this test, as the engine keeps what each says.
    const newToken = () => (++tokens).toString(16).padStart(2, "0").repeat(32);
    // A node whose contract answers the forms of a balance it takes, and refuses
    // the rest as the node refuses a call: a 500 that gives no reason.
    const formOf = (init) => {
      const args = JSON.parse(new TextDecoder().decode(init.body));
      const form = Object.keys(args?.account ?? {})[0] ?? "plain";
      // The one contract asked of in the older form, which the standard's driver can't read.
      return args?.account?.Contract === "ff".repeat(32) ? "OlderContract" : form;
    };
    const nodeOf = (forms, balance = "42") =>
      vi.fn(async (_url, init) =>
        forms.includes(formOf(init))
          ? new Response(new TextEncoder().encode(JSON.stringify(balance)))
          : new Response('{"error":"Internal server error"}', { status: 500 })
      );
    const STANDARD = ["Moonlight", "Phoenix", "Contract"];
    const OLDER = ["External", "OlderContract"];
    // As Sozu's stDUSK answered on testnet: the standard's account, not its contract.
    const SOZU_LIKE = ["Moonlight", "Phoenix", "plain"];
    const formsAsked = (node) => node.mock.calls.map(([, init]) => formOf(init));

    beforeEach(async () => {
      engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
      await engine.unlockWithMnemonic(MNEMONIC);
    });

    it("reads the standard's exact balance, and asks in its form from then on", async () => {
      const TOKEN = newToken();
      const node = nodeOf(STANDARD, "9007199254740993");
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).resolves.toBe("9007199254740993");
      await engine.getDrc20Balance({ contractId: TOKEN, profileIndex: 1 });
      expect(formsAsked(node)).toEqual(["Contract", "Moonlight", "Moonlight"]);
    });

    it("reads an older token's as before, whatever a saved token's note says", async () => {
      const TOKEN = newToken();
      const node = nodeOf(OLDER, "18446744073709551615");
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: TOKEN, driver: "drc20" })).resolves.toBe("18446744073709551615");
      await engine.getDrc20Balance({ contractId: TOKEN, profileIndex: 1 });
      expect(formsAsked(node)).toEqual(["Contract", "OlderContract", "External", "External"]);
    });

    it("reads Sozu's stDUSK by its note, without asking which it is", async () => {
      const node = nodeOf(["plain"], "7");
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: newToken(), driver: "sozu_staked_dusk" })).resolves.toBe("7");
      expect(formsAsked(node)).toEqual(["plain"]);
    });

    it("keeps nothing from a contract that takes neither form, and fails the read", async () => {
      const TOKEN = newToken();
      const refuses = nodeOf([]);
      vi.stubGlobal("fetch", refuses);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).rejects.toThrow("Internal server error");
      expect(formsAsked(refuses)).toEqual(["Contract", "OlderContract"]);
      const node = nodeOf(STANDARD);
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).resolves.toBe("42");
    });

    it("takes a connection that failed for nothing about the token", async () => {
      const TOKEN = newToken();
      const down = vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      });
      vi.stubGlobal("fetch", down);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).rejects.toThrow("Failed to fetch");
      // Not on to the older form, which a standard token could read as something else.
      expect(down).toHaveBeenCalledOnce();
      const node = nodeOf(STANDARD);
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).resolves.toBe("42");
      expect(formsAsked(node)).toEqual(["Contract", "Moonlight"]);
    });

    it("takes Sozu's stDUSK with no note for no token it can read, rather than as the standard's", async () => {
      const node = nodeOf(SOZU_LIKE);
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: newToken() })).rejects.toThrow("Internal server error");
      expect(formsAsked(node)).toEqual(["Contract", "OlderContract"]);
    });

    it("doesn't take a standard token for an older one over a passing error", async () => {
      const TOKEN = newToken();
      let down = true;
      const node = vi.fn(async (url, init) => {
        const passing = down && formOf(init) === "Contract";
        down = false;
        return passing ? new Response('{"error":"Internal server error"}', { status: 500 }) : nodeOf(STANDARD)(url, init);
      });
      vi.stubGlobal("fetch", node);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).rejects.toThrow("Internal server error");
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).resolves.toBe("42");
      expect(formsAsked(node)).toEqual(["Contract", "OlderContract", "Contract", "Moonlight"]);
    });

    describe("writing its calls, with the real drivers", () => {
      beforeEach(async () => {
        const { dataDrivers } = await vi.importActual("@dusk/w3sper");
        const { readFile } = await import("node:fs/promises");
        const load = async (key) => {
          const driver = await dataDrivers.load(new Uint8Array(await readFile(`public/drivers/${key}_data_driver.wasm`)));
          driver.init?.();
          return [key, driver];
        };
        const standard = await load("drc20_standard");
        const older = await load("drc20");
        const sozu = await load("sozu_staked_dusk");
        // A balance in the test's JSON, as this file's Contract sends it.
        const read = (driver) =>
          Object.assign(Object.create(null), {
            decodeInputFn: (fn, bytes) => driver.decodeInputFn(fn, bytes),
            encodeInputFn: (fn, json) => driver.encodeInputFn(fn, json),
            decodeOutputFn: (_fn, bytes) => JSON.parse(new TextDecoder().decode(bytes)),
          });
        globalThis.__W3SPER_REAL_DRIVERS__ = Object.fromEntries([standard, older, sozu].map(([key, driver]) => [key, read(driver)]));
      });

      afterEach(() => {
        delete globalThis.__W3SPER_REAL_DRIVERS__;
      });

      const toTheRecipient = { to: { External: BOB }, value: "9007199254740993" };

      it("asks a token in a form the real driver writes", async () => {
        const contractId = newToken();
        const node = nodeOf(STANDARD);
        vi.stubGlobal("fetch", node);
        await engine.getDrc20Balance({ contractId });
        const drivers = globalThis.__W3SPER_REAL_DRIVERS__;
        const [asked] = node.mock.calls.map(([, init]) => new TextDecoder().decode(init.body));
        expect(JSON.parse(asked).account.Contract).toBe(contractId);
        expect(drivers.drc20_standard.encodeInputFn("balance_of", asked)).toHaveLength(194);
      });

      it("asks an older token in a form the real older driver writes and the standard's can't read", async () => {
        const node = nodeOf(OLDER);
        vi.stubGlobal("fetch", node);
        await engine.getDrc20Balance({ contractId: newToken() });
        const drivers = globalThis.__W3SPER_REAL_DRIVERS__;
        const asked = new TextDecoder().decode(node.mock.calls[1][1].body);
        const bytes = drivers.drc20.encodeInputFn("balance_of", asked);
        expect(drivers.drc20.decodeInputFn("balance_of", bytes)).toEqual(JSON.parse(asked));
        expect(() => drivers.drc20_standard.decodeInputFn("balance_of", bytes)).toThrow();
      });

      it("writes an older token's call only after that answer, for any account", async () => {
        // Some accounts' older balance calls read as a standard call, so an
        // answer to one says nothing: the older form must not be taken from it.
        vi.stubGlobal("fetch", nodeOf(["External", "Moonlight"]));
        await expect(
          engine.encodeDrc20Input({ contractId: newToken(), fnName: "transfer", args: toTheRecipient })
        ).rejects.toThrow("Couldn't read this token");
      });

      it("writes a send in the form the token takes, asking it when nothing says yet", async () => {
        const { readDrc20Call } = await import("./drc20Calls.js");
        const drivers = globalThis.__W3SPER_REAL_DRIVERS__;
        const write = (contractId, form) => {
          vi.stubGlobal("fetch", nodeOf(form));
          return engine.encodeDrc20Input({ contractId, fnName: "transfer", args: toTheRecipient });
        };
        const standard = await write(newToken(), STANDARD);
        expect(readDrc20Call(drivers, "transfer", standard)).toEqual({
          driver: "drc20_standard",
          fn: "transfer",
          to: { kind: "account", value: BOB },
          amount: "9007199254740993",
        });
        const older = await write(newToken(), OLDER);
        expect(readDrc20Call(drivers, "transfer", older)).toEqual({
          driver: "drc20",
          fn: "transfer",
          to: { kind: "account", value: BOB },
          amount: "9007199254740993",
        });
      });

      it("writes nothing for a contract that takes neither, a connection that failed, or no contract", async () => {
        vi.stubGlobal("fetch", nodeOf(SOZU_LIKE));
        const refused = "Couldn't read this token, so nothing was sent. Try again.";
        await expect(engine.encodeDrc20Input({ contractId: newToken(), fnName: "transfer", args: toTheRecipient })).rejects.toThrow(refused);
        vi.stubGlobal("fetch", vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }));
        await expect(engine.encodeDrc20Input({ contractId: newToken(), fnName: "transfer", args: toTheRecipient })).rejects.toThrow(refused);
        await expect(engine.encodeDrc20Input({ fnName: "transfer", args: toTheRecipient })).rejects.toThrow(refused);
      });

      it("writes a call of Sozu's stDUSK by its note", async () => {
        const fetched = vi.fn();
        vi.stubGlobal("fetch", fetched);
        const bytes = await engine.encodeDrc20Input({ driver: "sozu_staked_dusk", fnName: "transfer", args: toTheRecipient });
        const { readDrc20Call } = await import("./drc20Calls.js");
        expect(readDrc20Call({ sozu_staked_dusk: globalThis.__W3SPER_REAL_DRIVERS__.sozu_staked_dusk }, "transfer", bytes)).toMatchObject({
          amount: "9007199254740993",
          to: { kind: "account", value: BOB },
        });
        expect(fetched).not.toHaveBeenCalled();
      });

      it("asks nothing and writes nothing once locked", async () => {
        const fetched = vi.fn();
        vi.stubGlobal("fetch", fetched);
        engine.lock();
        await expect(engine.encodeDrc20Input({ contractId: newToken(), fnName: "transfer", args: toTheRecipient })).rejects.toThrow("Wallet locked");
        expect(fetched).not.toHaveBeenCalled();
      });
    });
  });

  it("asks again for a token balance whose read stalled past 15 s, rather than wait on it for good", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    const TOKEN = "cd".repeat(32);
    let stalled = true;
    const node = vi.fn(async () => (stalled ? new Promise(() => {}) : new Response(new TextEncoder().encode('"42"'))));
    vi.stubGlobal("fetch", node);
    const reads = () => node.mock.calls.filter(([url]) => String(url).endsWith(`/on/contracts:${TOKEN}/balance_of`)).length;
    const ran = () => new Promise((resolve) => setTimeout(resolve, 20));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      engine.getDrc20Balance({ contractId: TOKEN }).catch(() => {});
      await vi.waitFor(() => expect(reads()).toBe(1));
      // A draw a few seconds on shares the read under way.
      now.mockReturnValue(1_005_000);
      engine.getDrc20Balance({ contractId: TOKEN }).catch(() => {});
      await ran();
      expect(reads()).toBe(1);
      // Past 15 s it's asked again.
      stalled = false;
      now.mockReturnValue(1_015_001);
      await expect(engine.getDrc20Balance({ contractId: TOKEN })).resolves.toBe("42");
      // Asked again from the start: which driver the token takes, then its balance.
      expect(reads()).toBe(3);
    } finally {
      now.mockRestore();
    }
  });

  it("reads the Sozu of the network a custom node says it's on, by the chain ID its settings keep", async () => {
    engine.configure({ nodeUrl: "https://my-node.example", chainId: 2, accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));

    const status = await engine.getSozuStatus();
    expect(status).toMatchObject({ networkKey: "testnet", configured: true, source: "fallback" });
    expect(status.contracts).toEqual({
      hub: "bae85f8c24730a5a19fbe3d3bd58248ac8c302b62fe414a8c640d8c0ed286b9e",
      pool: "72883945ac1aa032a88543aacc9e358d1dfef07717094c05296ce675f23078f2",
      substrate: "0077ecbf88aa20d6d0a6afa20bd26300a2b562fdbac368bf1e3c1325e8555941",
      "staked-dusk": "fdbf49102e76cf58224003451c6cb9e3403c54ff1d9042f8bc46ec25c6a4337c",
    });
  });

  it("has no Sozu on a node whose network isn't known yet, and its network's once the chain ID comes", async () => {
    engine.configure({ nodeUrl: "https://testnet.example.com", chainId: null, accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    // Its name says testnet; the node didn't say when it was chosen.
    await expect(engine.getSozuStatus()).resolves.toMatchObject({ networkKey: "custom", configured: false });
    // A status check read it since: it comes with the next config, never given up on.
    engine.configure({ nodeUrl: "https://testnet.example.com", chainId: 2 });
    await expect(engine.getSozuStatus()).resolves.toMatchObject({ networkKey: "testnet", configured: true });
    // Another node starts without it.
    engine.configure({ nodeUrl: "https://other.example.com" });
    await expect(engine.getSozuStatus()).resolves.toMatchObject({ networkKey: "custom", configured: false });
  });

  it("returns owner-separated stake status for local owner profiles", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => ({
      amount: { value: 10n, locked: 0n, eligibility: 0n, total: 10n },
      reward: 0n,
      faults: 0,
      hardFaults: 0,
    }));
    globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async () => ({
      account: "acct0",
      owner: { Account: "acct1" },
    }));

    await engine.selectAccountIndex({ index: 1 });
    const status = await engine.getStakeOwnerStatus({ profileIndex: 0 });

    expect(status.ownerKind).toBe("local");
    expect(status.ownerProfileIndex).toBe(1);
    expect(status.manageable).toBe(true);
    expect(status.info.amount.value).toBe("10");
  });

  it("returns related stake positions owned by the selected profile", async () => {
    engine.configure({ accountCount: 3, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const stakeInfoByAccount = new Map([
      ["acct0", {
        amount: { value: 10n, locked: 1n, eligibility: 0n, total: 11n },
        reward: 2n,
        faults: 0,
        hardFaults: 0,
      }],
      ["acct1", {
        amount: { value: 100n, locked: 0n, eligibility: 4320n, total: 100n },
        reward: 3n,
        faults: 1,
        hardFaults: 0,
      }],
    ]);
    const stakeKeysByAccount = new Map([
      ["acct0", { account: "acct0", owner: { Account: "acct1" } }],
      ["acct1", { account: "acct1", owner: { Account: "acct0" } }],
    ]);
    const balanceByAccount = new Map([
      ["acct0", { nonce: 7n, value: 1_000n }],
      ["acct1", { nonce: 0n, value: 0n }],
    ]);

    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async (account) =>
      stakeInfoByAccount.get(String(account)) ?? {
        amount: null,
        reward: 0n,
        faults: 0,
        hardFaults: 0,
      }
    );
    globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async (account) =>
      stakeKeysByAccount.get(String(account)) ?? null
    );
    globalThis.__W3SPER_BALANCE__ = vi.fn(async (account) =>
      balanceByAccount.get(String(account)) ?? { nonce: 0n, value: 0n }
    );

    const status = await engine.getStakeOwnerStatus({ profileIndex: 0 });

    expect(status.relatedStakes).toHaveLength(2);
    expect(status.relatedStakes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          profileIndex: 0,
          ownerProfileIndex: 1,
          publicBalance: { nonce: "7", value: "1000" },
          info: expect.objectContaining({
            amount: expect.objectContaining({ value: "10", locked: "1", eligibility: "0" }),
            reward: "2",
          }),
        }),
        expect.objectContaining({
          profileIndex: 1,
          ownerProfileIndex: 0,
          publicBalance: { nonce: "0", value: "0" },
          info: expect.objectContaining({
            amount: expect.objectContaining({ value: "100", eligibility: "4320" }),
            reward: "3",
            faults: 1,
          }),
        }),
      ])
    );
  });

  // Round 40's review: a stake whose request timed out came back as no stake, which Staking kept as read.
  it("says whether the stake itself was read, not where its request failed", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async () => null);
    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => {
      throw new Error("Stake request timed out");
    });
    await expect(engine.getStakeOwnerStatus({ profileIndex: 0 })).resolves.toMatchObject({ hasStake: false, infoRead: false });
    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => ({ amount: null, reward: 0n, faults: 0, hardFaults: 0 }));
    await expect(engine.getStakeOwnerStatus({ profileIndex: 0 })).resolves.toMatchObject({ hasStake: false, infoRead: true });
  });

  // Round 40's second review: another profile's stake, which the selected one owns, unread as its request failed,
  // went from relatedStakes, and the status was said read all the same.
  it("says the stakes weren't all read where another profile's failed", async () => {
    engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);
    globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async (account) => (String(account) === "acct1" ? { account: "acct1", owner: { Account: "acct0" } } : null));
    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async (account) => {
      if (String(account) === "acct1") throw new Error("Stake request timed out");
      return { amount: null, reward: 0n, faults: 0, hardFaults: 0 };
    });
    await expect(engine.getStakeOwnerStatus({ profileIndex: 0 })).resolves.toMatchObject({ infoRead: false, relatedStakes: [] });
    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async (account) =>
      String(account) === "acct1" ? { amount: { value: 100n, locked: 0n, eligibility: 0n, total: 100n }, reward: 0n, faults: 0, hardFaults: 0 } : { amount: null, reward: 0n, faults: 0, hardFaults: 0 }
    );
    await expect(engine.getStakeOwnerStatus({ profileIndex: 0 })).resolves.toMatchObject({ infoRead: true, relatedStakes: [expect.objectContaining({ profileIndex: 1 })] });
  });

  it("marks missing and contract stake owners as not wallet-manageable", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => ({
      amount: { value: 10n, locked: 0n, eligibility: 0n, total: 10n },
      reward: 0n,
      faults: 0,
      hardFaults: 0,
    }));
    globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async () => ({
      account: "acct0",
      owner: { Account: "acct9" },
    }));

    await expect(engine.getStakeOwnerStatus({ profileIndex: 0 })).resolves.toMatchObject({
      ownerKind: "missing",
      manageable: false,
      ownerAccount: "acct9",
    });

    globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async () => ({
      account: "acct0",
      owner: { Contract: "00".repeat(32) },
    }));

    await expect(engine.getStakeOwnerStatus({ profileIndex: 0 })).resolves.toMatchObject({
      ownerKind: "contract",
      manageable: false,
    });
  });

  describe("owner-aware staking", () => {
    const STAKED = { amount: { value: 10n, locked: 0n, eligibility: 0n, total: 10n }, reward: 5n, faults: 0, hardFaults: 0 };
    let signers;

    beforeEach(async () => {
      signers = [];
      globalThis.__W3SPER_SIGNERS__ = signers;
      engine.configure({ accountCount: 2, selectedAccountIndex: 0 });
      await engine.unlockWithMnemonic(MNEMONIC);
    });
    afterEach(() => {
      delete globalThis.__W3SPER_SIGNERS__;
    });

    const send = (params) => engine.sendTransaction({ gas: { limit: "1", price: "1" }, ...params });
    const builtWith = () => {
      const tx = globalThis.__W3SPER_LAST_EXEC_TX__;
      return { tx, owner: tx.ownerSigner && Number(tx.ownerSigner), candidates: tx.ownerSignersValue.map(Number) };
    };

    it("passes the chosen owner's signer, and no other, as the builder's owner", async () => {
      globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => STAKED);

      await expect(send({ kind: "stake", amount: "1", ownerProfileIndex: 1 })).resolves.toEqual({ hash: "0xmockhash", nonce: 42 });
      const { tx, owner, candidates } = builtWith();
      expect(Number(tx.profile)).toBe(0);
      expect(owner).toBe(1);
      expect(candidates).toEqual([]);
      // The very signer the wallet issued for that profile.
      expect(tx.ownerSigner).toBe(signers.find((signer) => Number(signer) === 1));
      expect(tx.paymentValue).toBe("account");
      expect(signers.map(Number).sort()).toEqual([0, 1]);
    });

    it("makes a new stake with none chosen the staking profile's own, taking no other profile's keys", async () => {
      globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async () => null);

      await send({ kind: "stake", amount: "1" });
      const { tx, owner, candidates } = builtWith();
      expect(tx.amount).toBe(1n);
      expect(owner).toBeNull();
      expect(candidates).toEqual([]);
      expect(signers.map(Number)).toEqual([0]);
      expect(globalThis.__W3SPER_STAKE_KEYS__).not.toHaveBeenCalled();
    });

    it.each([
      ["a top-up", { kind: "stake", amount: "1" }],
      ["an unstake", { kind: "unstake" }],
      ["a reward's withdrawal", { kind: "withdraw_reward" }],
    ])("passes, for %s of a stake another profile here owns, that profile's signer alone", async (_, params) => {
      globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => STAKED);
      globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(async (account) => (String(account) === "acct0" ? { account: "acct0", owner: { Account: "acct1" } } : null));

      await send(params);
      const { owner, candidates } = builtWith();
      expect(owner).toBe(1);
      expect(candidates).toEqual([]);
      expect(signers.map(Number).sort()).toEqual([0, 1]);
    });

    it.each([
      ["owns it", async () => ({ account: "acct0", owner: { Account: "acct0" } })],
      ["isn't here", async () => ({ account: "acct0", owner: { Account: "acct9" } })],
      ["can't be read", async () => { throw new Error("Stake owner request timed out"); }],
    ])("leaves the owner of a stake to W3sper where the staking profile %s", async (_, keys) => {
      globalThis.__W3SPER_STAKE_INFO__ = vi.fn(async () => STAKED);
      globalThis.__W3SPER_STAKE_KEYS__ = vi.fn(keys);

      await send({ kind: "unstake" });
      const { owner, candidates } = builtWith();
      expect(owner).toBeNull();
      expect(candidates).toEqual([]);
      expect(signers.map(Number)).toEqual([0]);
    });
  });

  it("persists returned nullifiers for shielded staking when explicitly requested", async () => {
    engine.configure({ accountCount: 1, selectedAccountIndex: 0 });
    await engine.unlockWithMnemonic(MNEMONIC);

    const store = await import("./shieldedStore.js");
    await store.clearNotes(NETWORK_KEY, WALLET_ID, 0);
    const notes = new Map();
    notes.set(new Uint8Array([0xee]), new Uint8Array([0x01]));
    await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, notes);

    globalThis.__W3SPER_EXECUTE_IMPL__ = vi.fn(async () => ({
      hash: "0xstake",
      nullifiers: [new Uint8Array([0xee])],
    }));

    const result = await engine.sendTransaction({
      kind: "stake",
      payment: "address",
      amount: "1",
    });

    expect(result).toEqual({
      hash: "0xstake",
      nullifiers: [new Uint8Array([0xee])],
    });
    expect(globalThis.__W3SPER_LAST_EXEC_TX__.paymentValue).toBe("address");
    expect(await store.getPendingNullifiersForTx(NETWORK_KEY, WALLET_ID, 0, "0xstake")).toEqual(["ee"]);
  });

  describe("shielded history", () => {
    const bytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
    const leaves = (hex) => Array.from({ length: hex.length / 1472 }, (_, i) => bytes(hex.slice(i * 1472, (i + 1) * 1472)));
    const FIRST = leaves(phoenix.firstLeaves);
    const [, L493, L494, L495] = leaves(phoenix.leaves492);
    const event = phoenix.blocks.e3602438.json.find((e) => e.topic === "phoenix");
    const NULLIFIERS = [bytes(event.data.slice(0, 64)), bytes(event.data.slice(64, 128))];

    // A first scan of a 6-note tree (Testnet's first leaves), as w3sper's
    // syncer reads it: one stream of leaves from the first. `hold` is awaited
    // once the leaves are read.
    async function scanTree(hold) {
      await engine.unlockWithMnemonic(MNEMONIC);
      const network = await engine.ensureNetwork();
      network.blockHeight = 4_000_000n;
      const leavesFromPos = vi.fn(async () => new Response(Uint8Array.from(FIRST.flatMap((l) => [...l]))));
      network.contracts = { transferContract: { call: { num_notes: async () => 6n, leaves_from_pos: leavesFromPos } } };
      const { AddressSyncer } = await import("@dusk/w3sper");
      const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockImplementation(async function () {
        const res = await this.network.contracts.transferContract.call.leaves_from_pos(new Uint8Array(8), {});
        await res.arrayBuffer();
        await hold?.();
        return new ReadableStream({
          start(controller) {
            controller.enqueue([[new Map()], { bookmark: 5n, blockHeight: 234369n }]);
            controller.close();
          },
        });
      });
      await engine.startShieldedSync();
      await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("done"));
      notes.mockRestore();
      return { leavesFromPos };
    }

    it("keeps the note tree's heights from a scan that starts at the first note", async () => {
      const { leavesFromPos } = await scanTree();
      expect(leavesFromPos).toHaveBeenCalledTimes(1);
      const activity = await import("./activityStore.js");
      await vi.waitFor(async () => expect(await activity.getNoteHeightPool("mainnet")).toMatchObject({ heights: [184423, 226951, 234329, 234369], notes: 6 }));
    });

    // The tree since the scan, grown to Testnet's leaves 492 to 495 (the
    // unshield's outputs and the shield's note): leaves 6 to 491 made up, all
    // at one height between.
    const GROWN = 300_000;
    // `distinct`: each made-up leaf at a height of its own, for a pool of hundreds.
    async function growTree(leavesFromPos, { distinct = false } = {}) {
      const made = [];
      for (let pos = 6; pos < 492; pos++) {
        const leaf = FIRST[5].slice();
        const view = new DataView(leaf.buffer);
        view.setBigUint64(648, BigInt(pos), true);
        view.setBigUint64(728, BigInt(distinct ? GROWN + pos : GROWN), true);
        made.push(leaf);
      }
      const grown = [...made, ...leaves(phoenix.leaves492)];
      const network = await engine.ensureNetwork();
      network.contracts.transferContract.call.num_notes = async () => 496n;
      leavesFromPos.mockImplementation(async () => new Response(Uint8Array.from(grown.flatMap((l) => [...l]))));
    }
    const position = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0, true);

    // The first profile's notes as its sync keeps them: two the unshield
    // spent, its two outputs, and the shield's note, with the values its
    // keys give them, by position.
    async function profileNotes() {
      const store = await import("./shieldedStore.js");
      await store.putNotesMap(NETWORK_KEY, WALLET_ID, 0, new Map([
        [NULLIFIERS[0], FIRST[0]], [NULLIFIERS[1], FIRST[1]],
        [bytes("aa".repeat(32)), L493], [bytes("bb".repeat(32)), L494], [bytes("cc".repeat(32)), L495],
      ]));
      await store.markNullifiersSpent(NETWORK_KEY, WALLET_ID, 0, NULLIFIERS);
      const values = { 0: 10_000_000_000n, 1: 500_000_000n, 493: 1_000_000_000n, 494: 12_000_000n, 495: 2_000_000_000n };
      globalThis.__W3SPER_BALANCE__ = async (_address, treasury) => {
        const [[, leaf]] = [...(await treasury.address())];
        const pos = new DataView(leaf.buffer, leaf.byteOffset).getBigUint64(648, true);
        return { value: values[Number(pos)], spendable: 0n };
      };
    }

    // The archive, with the recorded blocks; `hold` is awaited before each answer.
    function archive(hold) {
      const queries = [];
      vi.stubGlobal("fetch", vi.fn(async (url, init) => {
        expect(String(url)).toBe("https://nodes.dusk.network/on/graphql/query");
        const query = String(init.body);
        queries.push(query);
        await hold?.();
        const data = {};
        for (const [, h] of query.matchAll(/b(\d+): block\(/g)) {
          data[`e${h}`] = phoenix.blocks[`e${h}`] ?? { json: [] };
          data[`b${h}`] = phoenix.blocks[`b${h}`] ?? { header: { timestamp: 1 }, transactions: [] };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(data) };
      }));
      return queries;
    }

    // What the profile's notes did, as Activity shows and keeps it: the
    // shield, the unshield that spent notes 0 and 1, and the notes it spent,
    // as they were received.
    const madeBy = (h, topic) => phoenix.blocks[`e${h}`].json.find((e) => e.topic === topic).origin;
    const row = (fields) => ({ source: "shielded", privacy: "shielded", direction: "in", feePaid: undefined, status: "executed", error: undefined, ...fields });
    const ROWS = [
      row({ hash: madeBy(3861643, "convert"), kind: "shield", amount: "2000000000", timestamp: 1_784_723_688_000, blockHeight: 3861643 }),
      row({
        hash: madeBy(3602438, "phoenix"),
        kind: "unshield",
        direction: "out",
        amount: String(10_500_000_000n - 1_012_000_000n - 12_429_102n),
        feePaid: "12429102",
        timestamp: 1_782_131_528_000,
        blockHeight: 3602438,
      }),
      // An unshield as its event says, to a profile that only got its change.
      row({ hash: madeBy(226951, "phoenix"), kind: "unshield", amount: "500000000", timestamp: 1_747_065_974_000, blockHeight: 226951 }),
      row({ hash: madeBy(184423, "convert"), kind: "shield", amount: "10000000000", timestamp: 1_746_640_694_000, blockHeight: 184423 }),
    ];
    // A kept row as the entry it was, as the popup is given it.
    const entryOf = ({ amount, blockHeight, direction, error, feePaid, hash, kind, status, timestamp }) => ({
      blockHeight,
      direction,
      ...(error ? { error } : {}),
      fee: feePaid ?? null,
      hash,
      kind,
      success: status !== "failed",
      timestamp: timestamp ?? null,
      value: amount ?? "0",
    });
    const ENTRIES = ROWS.map(entryOf);

    it("works the history out and keeps it as Activity's rows, its notes' blocks asked for once among the tree's other heights, and reads rows kept before back as they were", async () => {
      const { leavesFromPos } = await scanTree();
      await profileNotes();
      await growTree(leavesFromPos);
      const queries = archive();

      const first = await engine.getShieldedHistory();
      // Whose it is, for whoever reads the answer after another wallet or node opened.
      expect(first).toEqual({ walletId: WALLET_ID, nodeUrl: NETWORK_KEY, profileIndex: 0, entries: ENTRIES });
      // The profile's heights went out among the tree's others, all in one request.
      expect(queries).toHaveLength(1);
      const asked = [...queries[0].matchAll(/b(\d+): block\(/g)].map(([, h]) => Number(h)).sort((a, b) => a - b);
      // Leaf 492 (3577762) and the made-up ones are among them: the tree as it grew.
      expect(asked).toEqual([184423, 226951, 234329, 234369, GROWN, 3577762, 3602438, 3861643]);
      // The scan's heights served, and only the leaves added since it were read.
      expect(leavesFromPos).toHaveBeenCalledTimes(2);
      expect(position(leavesFromPos.mock.calls[1][0])).toBe(6n);
      const activity = await import("./activityStore.js");
      expect(await activity.getNoteHeightPool("mainnet")).toMatchObject({ notes: 496 });
      const key = `mainnet::${WALLET_ID}::0`;
      expect(await activity.getShieldedHistoryRecord(key)).toEqual({
        ownerKey: key,
        at: expect.any(Number),
        fingerprint: "0s,1s,493,494,495",
        entries: ROWS,
        decoys: expect.any(Array),
      });

      // Kept: asking again asks the node nothing.
      await expect(engine.getShieldedHistory()).resolves.toEqual(first);
      // Rows kept before for the same notes read back as they were: a failed
      // send with its error and fee, and one to the profile itself.
      const kept = [
        { ...ROWS[1], hash: "ab".repeat(32), kind: "transfer", amount: "500000000", status: "failed", error: "Panic: out of gas", feePaid: "2000000" },
        { ...ROWS[0], direction: "self", amount: undefined, feePaid: "1000" },
      ];
      await activity.putShieldedHistoryRecord(key, { fingerprint: "0s,1s,493,494,495", entries: kept, decoys: [GROWN] });
      await expect(engine.getShieldedHistory()).resolves.toEqual({ walletId: WALLET_ID, nodeUrl: NETWORK_KEY, profileIndex: 0, entries: kept.map(entryOf) });
      expect(queries).toHaveLength(1);

      // A profile without shielded notes reads nothing: pending until its
      // own notes are synced, as there may be some.
      await engine.selectAccountIndex({ index: 1 });
      await expect(engine.getShieldedHistory()).resolves.toEqual({ walletId: WALLET_ID, nodeUrl: NETWORK_KEY, profileIndex: 1, entries: [], pending: true });
      expect(queries).toHaveLength(1);
    });

    it.each(["lock", "profile", "network", "reset", "chain"])("keeps nothing of a build a %s change overtook", async (change) => {
      const activity = await import("./activityStore.js");
      // Nothing kept by an earlier test.
      await activity.clearActivityStore();
      const { leavesFromPos } = await scanTree();
      await profileNotes();
      await growTree(leavesFromPos);
      const asked = Promise.withResolvers();
      const held = Promise.withResolvers();
      archive(async () => {
        asked.resolve();
        await held.promise;
      });

      const build = engine.getShieldedHistory();
      build.catch(() => {});
      await asked.promise;
      let scan = null;
      if (change === "lock") engine.lock();
      else if (change === "profile") await engine.selectAccountIndex({ index: 1 });
      else if (change === "network") engine.configure({ nodeUrl: "https://testnet.nodes.dusk.network" });
      else if (change === "reset") await activity.clearActivityStore();
      else {
        // The sync finds the chain it anchored to replaced.
        const store = await import("./shieldedStore.js");
        await store.putShieldedMeta(NETWORK_KEY, WALLET_ID, 0, { anchorBlock: "100", anchorHash: "old-chain" });
        const { AddressSyncer } = await import("@dusk/w3sper");
        scan = vi.spyOn(AddressSyncer.prototype, "notes").mockImplementation(() => new Promise(() => {}));
        await engine.startShieldedSync({ force: true });
        await vi.waitFor(async () => expect(await activity.getNoteHeightPool("mainnet")).toBeNull());
      }
      held.resolve();

      await expect(build).rejects.toThrow();
      scan?.mockRestore();
      // Nothing it read is kept: at most the decoys it was to ask among, kept
      // before it asked, for next time.
      const record = await activity.getShieldedHistoryRecord(`mainnet::${WALLET_ID}::0`);
      expect(record?.entries ?? []).toEqual([]);
    });

    it("is pending, and keeps nothing, when the sync starts over while the notes are read", async () => {
      const activity = await import("./activityStore.js");
      await activity.clearActivityStore();
      const { leavesFromPos } = await scanTree();
      await profileNotes();
      await growTree(leavesFromPos);
      archive();
      // The notes' read, held until the sync has started over.
      const reading = Promise.withResolvers();
      const held = Promise.withResolvers();
      globalThis.__NOTES_READ__ = async () => {
        reading.resolve();
        await held.promise;
      };
      const history = engine.getShieldedHistory();
      await reading.promise;
      globalThis.__NOTES_READ__ = null;
      const { AddressSyncer } = await import("@dusk/w3sper");
      const scan = vi.spyOn(AddressSyncer.prototype, "notes").mockImplementation(() => new Promise(() => {}));
      try {
        await engine.startShieldedSync({ force: true });
        await vi.waitFor(() => expect(engine.getShieldedStatus().state).toBe("syncing"));
        held.resolve();
        await expect(history).resolves.toEqual({ walletId: WALLET_ID, nodeUrl: NETWORK_KEY, profileIndex: 0, entries: [], pending: true });
        expect(await activity.getShieldedHistoryRecord(`mainnet::${WALLET_ID}::0`)).toBeNull();
      } finally {
        scan.mockRestore();
      }
    });

    it("shows a history it couldn't keep", async () => {
      const activity = await import("./activityStore.js");
      await activity.clearActivityStore();
      const { leavesFromPos } = await scanTree();
      await profileNotes();
      await growTree(leavesFromPos);
      archive();
      const keep = activity.updateShieldedHistoryRecord;
      // The store has room for the decoys, not for the history.
      const update = vi.spyOn(activity, "updateShieldedHistoryRecord").mockImplementation(async (key, change, epoch) => {
        const next = change(await activity.getShieldedHistoryRecord(key));
        if (next.entries.length) throw new DOMException("The store is full", "QuotaExceededError");
        return keep(key, () => next, epoch);
      });
      try {
        await expect(engine.getShieldedHistory()).resolves.toEqual({ walletId: WALLET_ID, nodeUrl: NETWORK_KEY, profileIndex: 0, entries: ENTRIES });
      } finally {
        update.mockRestore();
      }
      const record = await activity.getShieldedHistoryRecord(`mainnet::${WALLET_ID}::0`);
      expect(record?.entries ?? []).toEqual([]);
    });

    it("asks among the decoys another read of the profile kept meanwhile, and keeps them", async () => {
      const activity = await import("./activityStore.js");
      await activity.clearActivityStore();
      const { leavesFromPos } = await scanTree();
      await profileNotes();
      // Hundreds of heights to draw decoys from: two draws all but never match.
      await growTree(leavesFromPos, { distinct: true });
      const queries = archive();
      const key = `mainnet::${WALLET_ID}::0`;
      // The four real heights' sixteen decoys, as another read of the profile
      // drew and kept them while this one valued its notes.
      const OTHER = Array.from({ length: 16 }, (_, i) => GROWN + 10 + i);
      const value = globalThis.__W3SPER_BALANCE__;
      let other = true;
      globalThis.__W3SPER_BALANCE__ = async (...args) => {
        if (other) {
          other = false;
          await activity.putShieldedHistoryRecord(key, { fingerprint: "", entries: [], decoys: OTHER });
        }
        return value(...args);
      };

      await expect(engine.getShieldedHistory()).resolves.toEqual({ walletId: WALLET_ID, nodeUrl: NETWORK_KEY, profileIndex: 0, entries: ENTRIES });
      const real = new Set([184423, 226951, 3602438, 3861643]);
      const asked = queries.flatMap((q) => [...q.matchAll(/b(\d+): block\(/g)].map(([, h]) => Number(h))).filter((h) => !real.has(h));
      expect(new Set(asked)).toEqual(new Set(OTHER));
      expect((await activity.getShieldedHistoryRecord(key)).decoys).toEqual(OTHER);
    });

    it("forgets the tree's heights and the histories kept on a chain the sync finds replaced", async () => {
      const activity = await import("./activityStore.js");
      await activity.clearActivityStore();
      const { leavesFromPos } = await scanTree();
      await profileNotes();
      await growTree(leavesFromPos);
      archive();
      await engine.getShieldedHistory();
      expect(await activity.getNoteHeightPool("mainnet")).not.toBeNull();
      expect(await activity.getShieldedHistoryRecord(`mainnet::${WALLET_ID}::0`)).not.toBeNull();
      // The node's chain was rebuilt: the block the sync anchored to is another one.
      const store = await import("./shieldedStore.js");
      await store.putShieldedMeta(NETWORK_KEY, WALLET_ID, 0, { anchorBlock: "100", anchorHash: "old-chain" });
      const { AddressSyncer } = await import("@dusk/w3sper");
      const notes = vi.spyOn(AddressSyncer.prototype, "notes").mockImplementation(() => new Promise(() => {}));
      try {
        await engine.startShieldedSync({ force: true });
        await vi.waitFor(async () => expect(await activity.getNoteHeightPool("mainnet")).toBeNull());
        expect(await activity.getShieldedHistoryRecord(`mainnet::${WALLET_ID}::0`)).toBeNull();
      } finally {
        notes.mockRestore();
      }
    });

    it("keeps no note heights a scan read before a reset", async () => {
      const activity = await import("./activityStore.js");
      await activity.clearActivityStore();
      const put = vi.spyOn(activity, "putNoteHeightPool");
      const read = Promise.withResolvers();
      const held = Promise.withResolvers();
      const scan = scanTree(async () => {
        read.resolve();
        await held.promise;
      });
      await read.promise;
      await activity.clearActivityStore();
      held.resolve();
      await scan;
      await vi.waitFor(() => expect(put).toHaveBeenCalled());
      await Promise.allSettled(put.mock.results.map((r) => r.value));
      expect(await activity.getNoteHeightPool("mainnet")).toBeNull();
      put.mockRestore();
    });
  });
});
