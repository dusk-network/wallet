/**
 * The address book's state with nothing of any wallet in it: no contacts
 * read, no form filled in.
 */
export function emptyAddressBook() {
  return contactVisit(null, null, {
    prefillName: "",
    detailId: null,
    editReturnView: "list",
    editShielded: false,
  });
}

// Settings manages contacts. Send and Review pick one and return to the
// screen that opened the list. Only Review carries its read of the contacts.
export function contactVisit(previous, fromRoute, fields) {
  const pick = fromRoute === "send" || fromRoute === "confirm";
  return {
    ...previous,
    mode: pick ? "pick" : "manage",
    fromRoute,
    pickReturnRoute: pick ? fromRoute : null,
    prefillAddress: "",
    view: "list", // "list" | "detail" | "edit"
    query: "",
    loaded: false,
    loading: false,
    error: null,
    items: null,
    editId: null,
    editName: "",
    editAddress: "",
    ...fields,
  };
}
