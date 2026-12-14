import { expect, it } from "vitest";
import { feeOfGas, finalGas, gasFeeLux, overrideGas, startingGas } from "./gasModel.js";

const gas = (limit, price = "1") => ({ limit, price });
const transfer = gas("2500000");
const custom = gas("3000000", "3");
const draft = gas("4000000", "2");

it.each([
  [transfer, "2000000", null, null, transfer],
  [transfer, "2000000", custom, null, custom],
  [transfer, "2000000", custom, draft, draft],
  [transfer, "3000000", custom, null, custom],
  [gas("50000000"), "30000000", custom, null, gas("50000000", "3")],
  [gas("500000000"), null, custom, null, gas("500000000", "3")],
  [null, null, custom, null, null],
  [gas("1", "bad"), null, null, null, null],
])("selects gas for %j with floor %s, settings %j and draft %j", (defaultGas, minLimit, customGas, gas, expected) => {
  expect(startingGas({ defaultGas, minLimit, customGas, gas })).toEqual(expected);
});

it.each([
  [gas("500000000", "3"), 1500000000n],
  [gas("9007199254740993", "7"), 63050394783186951n],
  [null, 0n],
])("reserves exact Lux for %j without implying a preview for absent gas", (input, fee) => {
  expect(gasFeeLux(input)).toBe(fee);
  expect(feeOfGas(input)).toBe(input ? fee : null);
});

it.each([
  [gas("1.2"), "Gas limit must be a whole number"],
  [gas("2", "-1"), "Gas price must be a whole number"],
  [gas("2", ""), "Enter both"],
  [gas("1"), "under 2"],
  [gas("2", "0"), "at least 1 LUX"],
])("rejects %j for both direct sends and site overrides", (input, error) => {
  expect(() => finalGas(input, 2n)).toThrow(error);
  expect(() => overrideGas(input, 2n, transfer)).toThrow(error);
});

it("distinguishes cleared fields from an unchanged site request", () => {
  const empty = gas("", "");
  expect(finalGas(empty, null)).toBeUndefined();
  expect(overrideGas(empty, null, transfer)).toEqual({ gas: gas(null, null) });
  expect(overrideGas(transfer, null, transfer)).toBeNull();
});
