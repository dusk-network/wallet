// What a DRC20 or DRC721 call carries, as the popup and the approval window both say it.

import { safeBigInt } from "../../shared/amount.js";

/** The most a DRC20 amount holds: an approval of it is unlimited. */
export const MAX_U64 = 18446744073709551615n;

/**
 * Who a token call names, as the token drivers write one, { External } or { Contract }: its account or contract ID.
 * @param {unknown} a
 * @returns {string}
 */
export function accountEnumToString(a) {
  if (!a) return "";
  if (typeof a === "string") return a;
  if (typeof a === "object") {
    if (typeof a.External === "string") return a.External;
    if (typeof a.Contract === "string") return a.Contract;
  }
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

/**
 * A token's units in its decimals, plain ("1234.5"), cut to `maxFrac` decimals: groupThousands (amount.js) writes it
 * for a person.
 * @param {string|bigint|number} units
 * @param {number} decimals
 * @param {{ maxFrac?: number }} [opts]
 * @returns {string}
 */
export function formatTokenUnits(units, decimals, { maxFrac = 6 } = {}) {
  let d = Number(decimals ?? 0);
  if (!Number.isFinite(d) || d < 0) d = 0;
  d = Math.min(64, Math.floor(d));

  const s = safeBigInt(units, 0n).toString();
  if (d === 0) return s;

  const pad = s.padStart(d + 1, "0");
  const frac = pad.slice(-d).slice(0, maxFrac).replace(/0+$/, "");
  return frac ? `${pad.slice(0, -d)}.${frac}` : pad.slice(0, -d);
}
