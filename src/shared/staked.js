/**
 * What a profile has staked, in lux as text, from the engine's two reads: its
 * native stake (eligible and locked, rewards aside) and what its Sozu stake is
 * worth now. Null where either read failed: a total without it isn't one.
 * Shared by the extension's background and the app's local bus, so Home's
 * total is the same on every surface.
 * @param {any} stake - dusk_getStakeInfo's (bigints or their text)
 * @param {any} sozu - dusk_getSozuStatus's
 * @returns {{ lux: string, native: string, sozu: string } | null}
 */
export function stakedOf(stake, sozu) {
  const lux = (value) => (/^\d+$/.test(String(value ?? "")) ? BigInt(String(value)) : null);
  if (!stake || !sozu) return null;
  const native = stake.amount ? (lux(stake.amount.value) ?? 0n) + (lux(stake.amount.locked) ?? 0n) : 0n;
  // No Sozu on this network is none; a position that couldn't be read isn't known.
  const liquid = sozu.configured === false ? 0n : lux(sozu.position?.poolBalanceLux);
  if (liquid === null) return null;
  return { lux: String(native + liquid), native: String(native), sozu: String(liquid) };
}
