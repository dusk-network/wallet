import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { dataDrivers } from "@dusk/w3sper";

import { decodeU64, parseFeeRate, sozuCall } from "@dusk-network/protocols/sozu";
import { encodeSozuAccount } from "@dusk-network/contracts/codecs";

async function loadDriverFromPublic(relPath) {
  const wasmPath = path.resolve(process.cwd(), "public", "drivers", relPath);
  const bytes = await readFile(wasmPath);
  const driver = await dataDrivers.load(new Uint8Array(bytes));
  // Some generated drivers require an explicit init() call before use.
  try {
    driver.init?.();
  } catch {
    // ignore
  }
  return driver;
}

// A known-good base58 Moonlight public key string (taken from local DRC standards examples).
const EXAMPLE_PK =
  "26brdzqNXEG1jTzCubJAPhks18bSSDY4n21ZW6VLYkCv6bBUdBAZZAbn1Coz1LPBYc4uEekBbzFnZvhL9untGCqRamhZS2cBV51fdZog3qkP3NbMEaqgNMcKEahAFV8t2Cke";

describe("Canonical data-drivers conformance (DRC20 / DRC721)", () => {
  it("wallet engine binds fetch for extension data-driver loading", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src", "shared", "walletEngine.js"), "utf8");
    expect(source).toContain("globalThis.fetch.bind(globalThis)");
    expect(source).toContain("new dataDrivers.DataDriverRegistry(fetchAsset)");
  });

  it("DRC20 driver can encode+decode standard inputs", async () => {
    const driver = await loadDriverFromPublic("drc20_data_driver.wasm");

    // transfer(TransferCall)
    {
      const args = {
        to: { External: EXAMPLE_PK },
        value: "42",
      };
      const rkyv = driver.encodeInputFn("transfer", JSON.stringify(args));
      expect(rkyv).toBeInstanceOf(Uint8Array);
      expect(rkyv.byteLength).toBeGreaterThan(0);
      expect(driver.decodeInputFn("transfer", rkyv)).toEqual(args);
    }

    // approve(ApproveCall)
    {
      const args = {
        spender: { External: EXAMPLE_PK },
        value: "18446744073709551615",
      };
      const rkyv = driver.encodeInputFn("approve", JSON.stringify(args));
      expect(rkyv).toBeInstanceOf(Uint8Array);
      expect(rkyv.byteLength).toBeGreaterThan(0);
      expect(driver.decodeInputFn("approve", rkyv)).toEqual(args);
    }

    // transfer_from(TransferFromCall)
    {
      const args = {
        owner: { External: EXAMPLE_PK },
        to: { External: EXAMPLE_PK },
        value: "1",
      };
      const rkyv = driver.encodeInputFn("transfer_from", JSON.stringify(args));
      expect(rkyv).toBeInstanceOf(Uint8Array);
      expect(rkyv.byteLength).toBeGreaterThan(0);
      expect(driver.decodeInputFn("transfer_from", rkyv)).toEqual(args);
    }
  });

  it("DRC20 standard driver is the standard's own and takes its struct calls, writing a u64 as a bare integer", async () => {
    // dusk-network/contracts 18d7ac7, standards/examples/drc20_roles_pausable, built for size
    // with nightly-2026-02-27 (rustc 1.95.0-nightly 6a979b3e3) and wasm-opt 0.116.1 (binaryen 116):
    //   CARGO_PROFILE_RELEASE_OPT_LEVEL=z CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
    //   CARGO_PROFILE_RELEASE_PANIC=abort CARGO_PROFILE_RELEASE_STRIP=true RUSTFLAGS="--remap-path-prefix $HOME=" \
    //   cargo build --locked --release --target wasm32-unknown-unknown --features data-driver-js -p drc20-roles-pausable
    //   (sha256 645ac6c94924adddeee8738d090921938195801ce451b8bb808b64b1e0dc616e), then
    //   wasm-opt -Oz --enable-bulk-memory --enable-multivalue --enable-mutable-globals \
    //   --enable-nontrapping-float-to-int --enable-reference-types --enable-sign-ext.
    // It reads and writes as the default release build does (sha256 8e414705…3bb3a0), which
    // Dusk Connect 0.3.0 tests against.
    const wasm = await readFile(path.resolve(process.cwd(), "public", "drivers", "drc20_standard_data_driver.wasm"));
    expect(createHash("sha256").update(wasm).digest("hex")).toBe("426eeef8217e1d48d2165b85f1906e4f84afb5e671fb85b74d21c53cee93b049");
    const driver = await loadDriverFromPublic("drc20_standard_data_driver.wasm");

    const calls = [
      ["transfer", `{"to":{"Moonlight":"${EXAMPLE_PK}"},"amount":42}`],
      ["approve", `{"spender":{"Contract":"${"18".repeat(32)}"},"amount":7}`],
      ["transfer_from", `{"owner":{"Moonlight":"${EXAMPLE_PK}"},"to":{"Phoenix":"J3W3PD1aVTtUwf4N7mthhuKb4KVutxQuZgy5SAt8RmkL"},"amount":1}`],
      ["increase_allowance", `{"spender":{"Moonlight":"${EXAMPLE_PK}"},"added_amount":3}`],
      ["decrease_allowance", `{"spender":{"Moonlight":"${EXAMPLE_PK}"},"subtracted_amount":2}`],
    ];
    for (const [fn, json] of calls) {
      expect(driver.decodeInputFn(fn, driver.encodeInputFn(fn, json))).toEqual(JSON.parse(json));
    }
    // An amount as a string isn't the standard's; one above 2^53 comes back from
    // decodeInputFn's JSON.parse rounded, so the wallet reads it from the bytes (drc20Calls.js).
    expect(() => driver.encodeInputFn("transfer", `{"to":{"Moonlight":"${EXAMPLE_PK}"},"amount":"42"}`)).toThrow();
    const large = driver.encodeInputFn("transfer", `{"to":{"Moonlight":"${EXAMPLE_PK}"},"amount":9007199254740993}`);
    expect(driver.decodeInputFn("transfer", large).amount).toBe(2 ** 53);
  });

  it("DRC721 driver can encode+decode standard inputs", async () => {
    const driver = await loadDriverFromPublic("drc721_data_driver.wasm");

    // approve(ApproveCall)
    {
      const args = {
        approved: { External: EXAMPLE_PK },
        token_id: "1",
      };
      const rkyv = driver.encodeInputFn("approve", JSON.stringify(args));
      expect(rkyv).toBeInstanceOf(Uint8Array);
      expect(rkyv.byteLength).toBeGreaterThan(0);
      expect(driver.decodeInputFn("approve", rkyv)).toEqual(args);
    }

    // set_approval_for_all(SetApprovalForAllCall)
    {
      const args = {
        operator: { External: EXAMPLE_PK },
        approved: true,
      };
      const rkyv = driver.encodeInputFn("set_approval_for_all", JSON.stringify(args));
      expect(rkyv).toBeInstanceOf(Uint8Array);
      expect(rkyv.byteLength).toBeGreaterThan(0);
      expect(driver.decodeInputFn("set_approval_for_all", rkyv)).toEqual(args);
    }

    // transfer_from(TransferFromCall)
    {
      const args = {
        from: { External: EXAMPLE_PK },
        to: { External: EXAMPLE_PK },
        token_id: "42",
      };
      const rkyv = driver.encodeInputFn("transfer_from", JSON.stringify(args));
      expect(rkyv).toBeInstanceOf(Uint8Array);
      expect(rkyv.byteLength).toBeGreaterThan(0);
      expect(driver.decodeInputFn("transfer_from", rkyv)).toEqual(args);
    }
  });

  it("Sozu's codec writes the account as its stDUSK driver does, for both balances, and reads replies as it decodes them", async () => {
    // The wallet encodes the account once, with app-core's codec, for the pool's
    // and the token's balance_of reads; the pool takes it alike (194 bytes: a
    // tag, then the raw key).
    const token = await loadDriverFromPublic("sozu_staked_dusk_data_driver.wasm");
    const account = encodeSozuAccount(EXAMPLE_PK);
    expect(account).toEqual(token.encodeInputFn("balance_of", JSON.stringify(EXAMPLE_PK)));
    expect(account.byteLength).toBe(194);
    expect(token.decodeInputFn("balance_of", account)).toBe(EXAMPLE_PK);

    const balance = new Uint8Array([42, 0, 0, 0, 0, 0, 0, 0]);
    expect(token.decodeOutputFn("balance_of", balance)).toBe("42");
    expect(decodeU64(balance)).toBe(42n);
    // The pool's exchange_rate, numerator first, as its driver decoded it.
    const rate = Uint8Array.from(Buffer.from("4cdec6cd31a898000d872d7fb1797600", "hex"));
    expect(parseFeeRate(rate)).toEqual({ numerator: 42_969_128_319_245_900n, denominator: 33_347_850_501_719_821n });
  });

  it("Sozu's pool calls carry the amount as a u64, as the pool's driver wrote 10^12", () => {
    const pool = "11".repeat(32);
    const stake = sozuCall(pool, "sozu_stake", 1_000_000_000_000n);
    expect(Array.from(stake.fnArgs)).toEqual([0, 16, 165, 212, 232, 0, 0, 0]);
    expect(stake.deposit).toBe(1_000_000_000_000n);
    const unstake = sozuCall(pool, "sozu_unstake", 1_000_000_000_000n);
    expect(Array.from(unstake.fnArgs)).toEqual([0, 16, 165, 212, 232, 0, 0, 0]);
    expect(unstake.deposit).toBe(0n);
  });

  it("Sozu stDUSK token driver can encode/decode token reads and transfers", async () => {
    const driver = await loadDriverFromPublic("sozu_staked_dusk_data_driver.wasm");
    const rkyv = driver.encodeInputFn("balance_of", JSON.stringify(EXAMPLE_PK));
    expect(rkyv).toBeInstanceOf(Uint8Array);
    expect(rkyv.byteLength).toBeGreaterThan(0);
    expect(driver.decodeInputFn("balance_of", rkyv)).toBe(EXAMPLE_PK);

    const transfer = [EXAMPLE_PK, "42"];
    const transferBytes = driver.encodeInputFn("transfer", JSON.stringify(transfer));
    expect(transferBytes).toBeInstanceOf(Uint8Array);
    expect(driver.decodeInputFn("transfer", transferBytes)).toEqual(transfer);

    const approve = [EXAMPLE_PK, "84"];
    const approveBytes = driver.encodeInputFn("approve", JSON.stringify(approve));
    expect(approveBytes).toBeInstanceOf(Uint8Array);
    expect(driver.decodeInputFn("approve", approveBytes)).toEqual(approve);

    const balance = new Uint8Array([42, 0, 0, 0, 0, 0, 0, 0]);
    expect(driver.decodeOutputFn("balance_of", balance)).toBe("42");
  });
});
