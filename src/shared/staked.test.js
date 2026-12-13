import { describe, expect, it } from "vitest";
import { stakedOf } from "./staked.js";

describe("stakedOf", () => {
  it("adds native (eligible + locked) and Sozu stake", () => {
    expect(stakedOf({ amount: { value: "10", locked: 5n } }, { configured: true, position: { poolBalanceLux: "7" } })).toEqual({ lux: "22", native: "15", sozu: "7" });
  });
  it("counts no Sozu on a network without it", () => {
    expect(stakedOf({ amount: null }, { configured: false })).toEqual({ lux: "0", native: "0", sozu: "0" });
  });
  it("is unknown where either read failed or the Sozu position couldn't be read", () => {
    expect(stakedOf(undefined, { configured: false })).toBeNull();
    expect(stakedOf({ amount: null }, undefined)).toBeNull();
    expect(stakedOf({ amount: null }, { configured: true, position: null })).toBeNull();
  });
});
