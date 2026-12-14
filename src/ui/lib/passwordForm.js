import { formatDuskExact } from "../../shared/amount.js";

/** Why the password is asked, for a send above the amount chosen, or one that can't be counted. */
export function sendPasswordWhy({ limit, always }) {
  return always ? "The wallet can't count this in DUSK, so it asks on any amount." : `This is above the ${formatDuskExact(limit)} DUSK you set in Settings.`;
}

/** What a refusal of the password says: its own words for a wait, in plain ones for a wrong one. */
export function sendPasswordRefusal(message) {
  const text = String(message ?? "");
  if (/^Incorrect password$/.test(text)) return "Wrong password.";
  return /^Too many attempts/.test(text) ? text : "Couldn't check the password. Try again.";
}

// One unlock at a time, whether typed or kept by a fingerprint. Read the
// password only at submission. Clear it before refreshing the view, and
// also on a refusal or a failed transport.
export function unlockSession({ read, wipe, hold, send, done, failed, staleFingerprint }) {
  let busy = false;
  async function submit(kept) {
    if (busy) return;
    busy = true;
    const password = kept ?? read();
    hold(true);
    try {
      const result = await send({ type: "DUSK_UI_UNLOCK", password });
      if (result?.error) {
        const message = result.error.message ?? "Unlock failed";
        if (kept != null && message === "Incorrect password") await staleFingerprint();
        throw new Error(message);
      }
      wipe();
      await done(password, kept != null);
    } catch (error) {
      failed(error);
    } finally {
      wipe();
      busy = false;
      hold(false);
    }
  }
  return { submit, busy: () => busy };
}
