// Shared defaults / helpers for transaction parameters.
//
// The wallet should present deterministic, user-friendly defaults that are
// safe enough for most interactions without scaring users with huge "max fee"
// values.
//
// Limits are in gas units and prices in LUX per gas, both as decimal strings.

import { GAS_PRICE_BUSY, SHIELDED_TRANSFER_GAS, SHIELD_GAS, STAKE_GAS, SOZU_GAS as PACKAGE_SOZU_GAS, TRANSFER_GAS, U64_MAX, defaultGasPrice, parseJsonExact } from "@dusk-network/primitives";

import { TX_KIND } from "./constants.js";

/** What a Review says while the default gas price is held under a busy network's median. */
export { GAS_PRICE_BUSY };

// Keep validated decimals as strings until the summary crosses extension messaging.
const PRICE_FIELDS = ["min", "median", "p50", "p75", "p90", "max", "average"];
export function feeSummaryStats(text) {
  // The published exact parser quotes large bare integers. Check original JSON
  // types as well so those cannot stand in for quoted u64/u128 fields.
  const s = JSON.parse(text);
  const exact = parseJsonExact(text, { numbersAsText: true, strictKeys: true });
  const count = (n, token) => Number.isSafeInteger(n) && n >= 0 && String(n) === token;
  const decimal = (n, max = U64_MAX) => typeof n === "string" && /^(?:0|[1-9]\d{0,38})$/.test(n) && BigInt(n) <= max;
  const limits = s?.limits;
  const prices = s?.gas_price;
  if (
    s?.version !== 1 || exact.version !== "1" ||
    !decimal(s.tip_height) || !decimal(s.admission_height) ||
    !count(s.eligible_count, exact.eligible_count) || !count(s.queued_count, exact.queued_count) ||
    !decimal(s.eligible_gas, (1n << 128n) - 1n) || !count(s.eligible_bytes, exact.eligible_bytes) ||
    !decimal(limits?.min_gas_price) || !decimal(limits.block_gas) || limits.block_gas === "0" ||
    !count(limits.block_transactions, exact.limits.block_transactions) || !count(limits.block_bytes, exact.limits.block_bytes) ||
    limits.block_transactions === 0 || limits.block_bytes === 0 ||
    (prices !== null && !PRICE_FIELDS.every((key) => decimal(prices?.[key])))
  ) throw new Error("Invalid fee summary");

  return {
    version: s.version,
    tipHeight: s.tip_height,
    admissionHeight: s.admission_height,
    queuedCount: s.queued_count,
    eligibleCount: s.eligible_count,
    eligibleBytes: s.eligible_bytes,
    eligibleGas: s.eligible_gas,
    gasPrice: prices === null ? null : Object.fromEntries(PRICE_FIELDS.map((key) => [key, prices[key]])),
    limits: {
      blockTransactions: limits.block_transactions,
      blockBytes: limits.block_bytes,
      blockGas: limits.block_gas,
      minGasPrice: limits.min_gas_price,
    },
  };
}

/** Use the eligible summary first. Older nodes supply a mempool page or just a median. */
export function defaultGasPriceOf(stats) {
  if (stats?.summary) {
    const { tipHeight, admissionHeight, eligibleGas, gasPrice, limits } = stats.summary;
    return defaultGasPrice({
      summary: {
        ...stats.summary,
        tipHeight: BigInt(tipHeight),
        admissionHeight: BigInt(admissionHeight),
        eligibleGas: BigInt(eligibleGas),
        gasPrice: gasPrice === null ? null : Object.fromEntries(PRICE_FIELDS.map((key) => [key, BigInt(gasPrice[key])])),
        limits: { ...limits, blockGas: BigInt(limits.blockGas), minGasPrice: BigInt(limits.minGasPrice) },
      },
    });
  }
  if (Array.isArray(stats?.mempool)) return defaultGasPrice({ mempool: stats.mempool });
  const median = String(stats?.median ?? "").trim();
  return defaultGasPrice(/^\d+$/.test(median) ? { median: BigInt(median) } : {});
}

/**
 * Whether the node said what its gas price is worked out from (what waits in
 * its summary, a mempool page, or a median): else the wallet's own default stands in.
 * @param {unknown} stats
 */
export const gasStatsRead = (stats) => !!stats?.summary || Array.isArray(stats?.mempool) || /^\d+$/.test(String(stats?.median ?? "").trim());

/**
 * @dusk-network/primitives supplies the Cerberus limits and client-side
 * floors. Typical gas spent is 4.2M for a public transfer, 42M for shield,
 * and 46.2M, 49.3M and 55.3M for public stake, unstake and reward withdrawal.
 * Defaults leave headroom because a failed transaction can cost its full limit.
 * Phoenix transfers and unshield need 28.7M plus data for admission.
 * Shielded staking keeps the wallet's conservative shielded contract limits.
 */
export const DEFAULT_TRANSFER_GAS_BY_PRIVACY = Object.freeze({
  public: Object.freeze({
    limit: String(TRANSFER_GAS.limit),
    price: "1",
  }),
  shielded: Object.freeze({
    limit: String(SHIELDED_TRANSFER_GAS.limit),
    price: "1",
  }),
});

export const MIN_TRANSFER_GAS_BY_PRIVACY = Object.freeze({
  public: Object.freeze({
    limit: String(TRANSFER_GAS.minimum),
  }),
  shielded: Object.freeze({
    limit: String(SHIELDED_TRANSFER_GAS.minimum),
  }),
});

export const DEFAULT_GAS_BY_KIND = Object.freeze({
  [TX_KIND.TRANSFER]: Object.freeze({
    ...DEFAULT_TRANSFER_GAS_BY_PRIVACY.public,
  }),
  [TX_KIND.SHIELD]: Object.freeze({
    limit: String(SHIELD_GAS.limit),
    price: "1",
  }),
  [TX_KIND.UNSHIELD]: Object.freeze({
    limit: String(SHIELDED_TRANSFER_GAS.limit),
    price: "1",
  }),
  [TX_KIND.STAKE]: Object.freeze({
    limit: String(STAKE_GAS.stake.limit),
    price: "1",
  }),
  [TX_KIND.UNSTAKE]: Object.freeze({
    limit: String(STAKE_GAS.unstake.limit),
    price: "1",
  }),
  [TX_KIND.WITHDRAW_REWARD]: Object.freeze({
    limit: String(STAKE_GAS.withdrawReward.limit),
    price: "1",
  }),
  [TX_KIND.CONTRACT_CALL]: Object.freeze({
    limit: "500000000",
    price: "1",
  }),
});

export const SHIELDED_STAKING_GAS = Object.freeze({
  limit: "500000000",
  price: "1",
});

export const MIN_GAS_BY_KIND = Object.freeze({
  [TX_KIND.TRANSFER]: Object.freeze({
    ...MIN_TRANSFER_GAS_BY_PRIVACY.public,
  }),
  [TX_KIND.SHIELD]: Object.freeze({
    limit: String(SHIELD_GAS.minimum),
  }),
  [TX_KIND.UNSHIELD]: Object.freeze({
    limit: String(SHIELDED_TRANSFER_GAS.minimum),
  }),
  [TX_KIND.STAKE]: Object.freeze({
    limit: String(STAKE_GAS.stake.minimum),
  }),
  [TX_KIND.UNSTAKE]: Object.freeze({
    limit: String(STAKE_GAS.unstake.minimum),
  }),
  [TX_KIND.WITHDRAW_REWARD]: Object.freeze({
    limit: String(STAKE_GAS.withdrawReward.minimum),
  }),
});

export const MIN_CONTRACT_CALL_GAS_BY_PRIVACY = Object.freeze({
  shielded: Object.freeze({
    limit: "100000000",
  }),
});

export const MIN_SHIELDED_STAKING_GAS = Object.freeze({
  limit: "100000000",
});

/**
 * Gas for the wallet's own calls of Sozu's liquid staking pool, which are
 * public: @dusk-network/primitives's limits and minimums, at the network's
 * price (the wallet's default until the node answers). A site's contract
 * call keeps the contract call default.
 */
export const SOZU_GAS = Object.freeze(
  Object.fromEntries(
    Object.entries(PACKAGE_SOZU_GAS).map(([fnName, { limit, minimum }]) => [
      fnName,
      Object.freeze({ limit: String(limit), price: "1", minimum: String(minimum) }),
    ])
  )
);

// Sozu's gas for one of the wallet's own public calls of its pool, by its function.
function sozuGasFor(kind, opts = {}) {
  const fnName = String(opts?.fnName ?? "");
  if (kind !== TX_KIND.CONTRACT_CALL || privacyIsShielded(opts) || !Object.hasOwn(SOZU_GAS, fnName)) return null;
  return SOZU_GAS[fnName];
}

/**
 * Return the default gas object for a given kind, or null.
 * @param {string} kind
 * @param {{privacy?: string, fnName?: string}} [opts] - `fnName` names a call
 *   of Sozu's pool, sozu_stake or sozu_unstake, which has its own gas
 */
export function getDefaultGas(kind, opts = {}) {
  const k = String(kind || "").toLowerCase();
  const sozu = sozuGasFor(k, opts);
  if (sozu) return Object.freeze({ limit: sozu.limit, price: sozu.price });
  if (k === TX_KIND.TRANSFER) {
    const privacy = String(opts?.privacy ?? "").trim().toLowerCase();
    if (privacy === "shielded") return DEFAULT_TRANSFER_GAS_BY_PRIVACY.shielded;
    if (privacy === "public") return DEFAULT_TRANSFER_GAS_BY_PRIVACY.public;
  }
  if (
    privacyIsShielded(opts) &&
    (k === TX_KIND.STAKE || k === TX_KIND.UNSTAKE || k === TX_KIND.WITHDRAW_REWARD)
  ) {
    return SHIELDED_STAKING_GAS;
  }
  return DEFAULT_GAS_BY_KIND[k] ?? null;
}

function privacyIsShielded(opts = {}) {
  return String(opts?.privacy ?? "").trim().toLowerCase() === "shielded";
}

/**
 * Return the client-side minimum gas floor for a given kind, or null.
 * @param {string} kind
 * @param {{privacy?: string, fnName?: string}} [opts] - `fnName` as getDefaultGas
 */
export function getMinimumGas(kind, opts = {}) {
  const k = String(kind || "").toLowerCase();
  const sozu = sozuGasFor(k, opts);
  if (sozu) return Object.freeze({ limit: sozu.minimum });
  const privacy = String(opts?.privacy ?? "").trim().toLowerCase();
  if (k === TX_KIND.TRANSFER) {
    if (privacy === "shielded") return MIN_TRANSFER_GAS_BY_PRIVACY.shielded;
    if (privacy === "public") return MIN_TRANSFER_GAS_BY_PRIVACY.public;
  }
  if (k === TX_KIND.CONTRACT_CALL && privacy === "shielded") {
    return MIN_CONTRACT_CALL_GAS_BY_PRIVACY.shielded;
  }
  if (
    privacy === "shielded" &&
    (k === TX_KIND.STAKE || k === TX_KIND.UNSTAKE || k === TX_KIND.WITHDRAW_REWARD)
  ) {
    return MIN_SHIELDED_STAKING_GAS;
  }
  return MIN_GAS_BY_KIND[k] ?? null;
}

function parseGasLimit(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid gas limit");
    return BigInt(value);
  }
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) throw new Error("Invalid gas limit");
  return BigInt(s);
}

/**
 * Enforce client-side minimum gas floors.
 * @param {string} kind
 * @param {any} gas
 * @param {{privacy?: string}} [opts]
 */
export function assertMinimumGas(kind, gas, opts = {}) {
  if (!gas || typeof gas !== "object" || Array.isArray(gas)) return gas;
  const min = getMinimumGas(kind, opts);
  if (!min?.limit) return gas;

  const limit = parseGasLimit(gas.limit);
  if (limit === null) return gas;
  const minLimit = BigInt(min.limit);
  if (limit < minLimit) {
    const privacy = String(opts?.privacy ?? "").trim().toLowerCase();
    const prefix =
      String(kind || "").toLowerCase() === TX_KIND.CONTRACT_CALL && privacy === "shielded"
        ? "Shielded contract call"
        : privacy === "shielded"
        ? "Shielded transaction"
        : "Transaction";
    throw new Error(`${prefix} gas limit must be at least ${min.limit}`);
  }
  return gas;
}

/**
 * Apply defaults to a gas object.
 *
 * Rules:
 * - If gas is null/undefined or missing fields, fill from defaults.
 * - Returns `undefined` if no defaults exist and no gas provided.
 *
 * @param {string} kind
 * @param {any} gas
 * @param {Object} [opts]
 * @param {string} [opts.dynamicPrice] - Override default price with live network value.
 * @param {string} [opts.privacy] - Privacy rail for transfer defaults.
 */
export function applyGasDefaults(kind, gas, { dynamicPrice, privacy } = {}) {
  const def = getDefaultGas(kind, { privacy });
  if (!def) return gas === undefined ? undefined : gas;

  const out =
    gas && typeof gas === "object" && !Array.isArray(gas) ? { ...gas } : {};

  if (out.limit === undefined || out.limit === null || out.limit === "") {
    out.limit = def.limit;
  }
  if (out.price === undefined || out.price === null || out.price === "") {
    // Use dynamic price if provided, otherwise fall back to static default
    out.price = dynamicPrice ?? def.price;
  }

  return assertMinimumGas(kind, out, { privacy });
}

/**
 * Apply defaults to a tx params object.
 * @param {any} params
 * @param {Object} [opts]
 * @param {string} [opts.dynamicPrice] - Override default gas price with live network value.
 */
export function applyTxDefaults(params, { dynamicPrice } = {}) {
  if (!params || typeof params !== "object") return params;
  const kind = String(params.kind || "").toLowerCase();
  if (!kind) return params;

  const gas = applyGasDefaults(kind, params.gas, {
    dynamicPrice,
    privacy: params.privacy ?? (params.payment === "address" ? "shielded" : undefined),
  });
  const out = { ...params };

  if (gas === undefined) {
    // Keep undefined (means "auto" for most call sites).
    delete out.gas;
  } else {
    out.gas = gas;
  }

  return out;
}

/**
 * Enforce the invariant: gas must contain *both* limit and price, or neither.
 *
 * This prevents constructing partially-specified gas objects that may break
 * tx building.
 *
 * @param {any} gas
 * @returns {boolean}
 */
export function isCompleteGas(gas) {
  if (gas == null) return true; // undefined/null => treat as auto
  if (typeof gas !== "object" || Array.isArray(gas)) return false;
  const hasLimit = gas.limit !== undefined && gas.limit !== null && gas.limit !== "";
  const hasPrice = gas.price !== undefined && gas.price !== null && gas.price !== "";
  return hasLimit === hasPrice;
}
