import { expect, it } from "vitest";
import { contactVisit, emptyAddressBook } from "./contactVisit.js";

it.each([
  ["send", "pick", "send"],
  ["confirm", "pick", "confirm"],
  ["options", "manage", null],
  [null, "manage", null],
])("resets stale contact details when opened from %s", (fromRoute, mode, pickReturnRoute) => {
  const stale = { view: "edit", editName: "Alice", editAddress: "A", query: "Al", items: ["Alice"], loaded: true };
  expect(contactVisit(stale, fromRoute, { prefillAddress: "B" })).toMatchObject({
    mode, fromRoute, pickReturnRoute, prefillAddress: "B", view: "list",
    editName: "", editAddress: "", query: "", items: null, loaded: false,
  });
  expect(emptyAddressBook().prefillAddress).toBe("");
});
