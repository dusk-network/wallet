import { groupThousands } from "../../shared/amount.js";
import { getDefaultGas, getMinimumGas } from "../../shared/txDefaults.js";

export const whole = (v) => /^\d+$/.test(String(v ?? "").trim());

/**
 * The gas a Review starts from: the draft's own, else custom gas from
 * Settings, else the transaction's default. Custom gas brings its price, and
 * its limit only where the transaction has a minimum the limit clears: a
 * transaction without one, such as a contract call, keeps its own limit,
 * which may need more. Amount forms reserve this gas's fee, so Max and the
 * balance check match what Review asks.
 *
 * @param {{
 *   defaultGas?: { limit?: string|number|bigint, price?: string|number|bigint } | null,
 *   minLimit?: string | null,
 *   customGas?: { limit: string, price: string } | null,
 *   gas?: { limit: string, price: string } | null,
 * }} opts
 * @returns {{ limit: string, price: string } | null}
 */
export function startingGas({ defaultGas, minLimit, customGas, gas } = {}) {
  if (whole(gas?.limit) && whole(gas?.price)) return { limit: String(gas.limit), price: String(gas.price) };
  if (!whole(defaultGas?.limit)) return null;
  const own = String(defaultGas.limit);
  if (whole(customGas?.limit) && whole(customGas?.price)) {
    const clears = whole(minLimit) && BigInt(customGas.limit) >= BigInt(minLimit);
    return { limit: clears ? String(customGas.limit) : own, price: String(customGas.price) };
  }
  return whole(defaultGas?.price) ? { limit: own, price: String(defaultGas.price) } : null;
}

export const sameGas = (a, b) =>
  Boolean(a && b) && String(a.limit ?? "") === String(b.limit ?? "") && String(a.price ?? "") === String(b.price ?? "");

/** A gas's fee at most: limit times price, in Lux; 0 without gas. */
export function gasFeeLux(gas) {
  return gas ? BigInt(gas.limit) * BigInt(gas.price) : 0n;
}

export const feeOfGas = (gas) => {
  const { limit, price } = gas ?? {};
  return whole(limit) && whole(price) ? BigInt(limit) * BigInt(price) : null;
};

/** The amount forms reserve the same fee as Review, including draft edits. */
export function transactionGas(kind, { privacy, fnName, customGas, gas, networkPrice } = {}) {
  const opts = { privacy, fnName };
  const defaults = getDefaultGas(kind, opts);
  return startingGas({
    defaultGas: networkPrice && defaults ? { ...defaults, price: networkPrice } : defaults,
    minLimit: getMinimumGas(kind, opts)?.limit,
    customGas,
    gas,
  });
}

// The editor supplies trimmed strings and a bigint minimum (null without a floor).
export function gasProblems({ limit, price }, minimum) {
  const low = minimum !== null && whole(limit) && BigInt(limit) < minimum;
  const limitError = low ? `The gas limit can't be under ${groupThousands(minimum.toString())} for this transaction.` : "";
  const priceError = whole(price) && BigInt(price) === 0n ? "The gas price must be at least 1 LUX." : "";
  return { limitError, priceError, error: limitError || priceError };
}

const BOTH = "Enter both the gas limit and the gas price, or clear both.";

/** A direct send takes both fields or the wallet's defaults. */
export function finalGas(gas, minimum) {
  const { limit, price } = gas;
  if (limit && !whole(limit)) throw new Error("Gas limit must be a whole number");
  if (price && !whole(price)) throw new Error("Gas price must be a whole number");
  if (Boolean(limit) !== Boolean(price)) throw new Error(BOTH);
  if (!limit) return undefined;
  const { error } = gasProblems(gas, minimum);
  if (error) throw new Error(error);
  return gas;
}

/** Approvals send only edits, including an explicit null for each cleared field. */
export function overrideGas(gas, minimum, baseGas) {
  if (Boolean(gas.limit) !== Boolean(gas.price)) throw new Error(BOTH);
  const { error } = gasProblems(gas, minimum);
  if (error) throw new Error(error);
  const changes = {};
  for (const key of ["limit", "price"]) {
    const base = baseGas?.[key] == null ? null : String(baseGas[key]);
    const value = gas[key] || null;
    if (value && !whole(value)) throw new Error(`Gas ${key} must be a whole number`);
    if (value !== base) changes[key] = value;
  }
  return Object.keys(changes).length ? { gas: changes } : null;
}
