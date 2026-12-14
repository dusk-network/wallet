import { expect, it, vi } from "vitest";
import { publicSendLine, recipientKind } from "./sendModel.js";

it.each([
  [{}, "the amount and both accounts"],
  [{ memo: "rent" }, "the amount, memo and both accounts"],
  [{ name: "alice.dusk" }, "the amount, your name alice.dusk and the recipient"],
  [{ memo: "0x1", memoAs: "bridge recipient" }, "the amount, bridge recipient and your account"],
  [{ memo: "0x1", memoAs: "bridge recipient", name: "alice.dusk" }, "the amount, bridge recipient and your name alice.dusk"],
])("discloses public fields for %j", (parts, words) => {
  expect(publicSendLine(parts)).toBe(`Anyone can see ${words}.`);
});

it.each([true, false])("refuses look-alikes before suggesting a payee (names enabled %s)", (names) => {
  const suggestions = vi.fn(() => ({ profiles: ["sofia"], contacts: [] }));
  const options = { names, suggestions, isRequest: () => false };
  expect(recipientKind("sofia。dusk", options)).toEqual({ error: "That looks like sofia.dusk, but it isn't. Check it, or paste it again." });
  expect(suggestions).not.toHaveBeenCalled();
  expect(recipientKind("sofia", options)).toEqual({ profiles: ["sofia"], contacts: [] });
});
