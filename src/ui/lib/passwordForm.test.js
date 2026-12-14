import { expect, it, vi } from "vitest";
import { sendPasswordRefusal, unlockSession } from "./passwordForm.js";

it.each([
  ["Incorrect password", "Wrong password."],
  ["Too many attempts. Wait 1 minute.", "Too many attempts. Wait 1 minute."],
  ["Incorrect password: internal detail", "Couldn't check the password. Try again."],
  [null, "Couldn't check the password. Try again."],
])("limits what a refusal repeats (%s)", (message, words) => {
  expect(sendPasswordRefusal(message)).toBe(words);
});

it.each(["success", "refusal", "offline"])("allows one unlock and clears the password on %s", async (outcome) => {
  const reply = Promise.withResolvers();
  let field = "secret";
  const send = vi.fn(() => reply.promise);
  const done = vi.fn(() => field);
  const failed = vi.fn();
  const session = unlockSession({ read: () => field, wipe: () => { field = ""; }, hold: vi.fn(), send, done, failed });
  const first = session.submit();
  await session.submit();
  expect(send.mock.calls).toEqual([[{ type: "DUSK_UI_UNLOCK", password: "secret" }]]);
  if (outcome === "offline") reply.reject(new Error("offline"));
  else reply.resolve(outcome === "refusal" ? { error: {} } : {});
  await first;
  expect([session.busy(), field]).toEqual([false, ""]);
  expect(done.mock.results.map((r) => r.value)).toEqual(outcome === "success" ? [""] : []);
  expect(failed.mock.calls.map(([e]) => e.message)).toEqual({ success: [], offline: ["offline"], refusal: ["Unlock failed"] }[outcome]);
});
