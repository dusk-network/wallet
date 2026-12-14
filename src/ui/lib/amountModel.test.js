import { expect, it } from "vitest";
import { readAmount } from "./amountModel.js";

it.each([
  [" ", { lux: null, error: "Required" }],
  ["0", { lux: null, error: "Enter an amount greater than 0." }],
  [" 1,000 ", { lux: null, problem: "1,000" }],
  ["0.0000000001", { lux: null, problem: "0.0000000001" }],
  ["0.000000001", { lux: 1n, error: "" }],
  ["2", { lux: null, error: null }],
  ["3", { lux: null, error: "Insufficient balance" }],
])("only accepts unambiguous amounts that pass the balance check (%s)", (input, expected) => {
  const wrong = (lux) => lux === 2_000_000_000n ? null : lux > 2_000_000_000n ? "Insufficient balance" : "";
  expect(readAmount(input, { empty: "Required", wrong })).toEqual(expected);
});
