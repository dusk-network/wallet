import { parseDuskToLux, safeBigInt } from "../../shared/amount.js";

// A malformed or ambiguous amount needs the field's choice of readings.
// A parsed amount needs the transaction's own balance and minimum checks.
// Only an empty error string accepts it. Null means wait without a warning.
export function readAmount(value, { empty = "", wrong = () => "" } = {}) {
  const raw = String(value ?? "").trim();
  if (!raw) return { lux: null, error: empty };
  let lux;
  try {
    lux = safeBigInt(parseDuskToLux(raw), 0n);
  } catch {
    return { lux: null, problem: raw };
  }
  const error = lux > 0n ? wrong(lux) : "Enter an amount greater than 0.";
  return { lux: error === "" ? lux : null, error };
}
