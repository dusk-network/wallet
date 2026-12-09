// What the command bar offers (components/CommandBar.js): the wallet's
// actions and pages, each contact to send to, and the newest activity to open.

import { TX_KIND } from "../../shared/constants.js";
import { contactNameText } from "../lib/contactNames.js";
import { shortAddress } from "../lib/strings.js";
import { keptSendDraft } from "../lib/sendDraft.js";
import { balancesHidden } from "../components/Balance.js";
import { ownProfileName } from "../components/ProfileName.js";
import { activityRows } from "./activity.js";
import { amountText, describeTx, recentText, whenText } from "./views/txRow.js";

// Whether this profile holds a stake, natively or with Sozu, as Home's total reads it.
const heldStake = (ov) => ["native", "sozu"].some((part) => /^\d+$/.test(String(ov?.staked?.[part] ?? "")) && BigInt(ov.staked[part]) > 0n);

/** How many of the newest activity rows it searches. */
const ACTIVITY_ROWS = 30;

/**
 * @param {object} ov - the overview
 * @param {{ state: object, go: (route: string, setup?: () => void) => void, openSettings: () => void,
 *   copy?: (text: string) => Promise<boolean>, showToast?: (text: string) => void, now?: number }} ctx -
 *   `go`: the screen to show, after `setup` readies its state; `copy`, the clipboard's, said with `showToast`
 * @returns {import("../components/CommandBar.js").Command[]}
 */
export function walletCommands(ov, { state, go, openSettings, copy, showToast, now = Date.now() } = {}) {
  if (!ov?.isUnlocked) return [];
  const action = (id, label, icon, keywords, run) => ({ id, group: "Actions", label, icon, keywords, run });
  const page = (id, label, icon, keywords, run) => ({ id, group: "Go to", label, icon, keywords, run });
  // This profile's public account, as Receive shows it.
  const idx = Math.max(0, Math.floor(Number(ov?.selectedAccountIndex) || 0));
  const own = String(ov?.accounts?.[idx] ?? "");
  const items = [
    ...(own && copy
      ? [
          action("copy-address", "Copy my address", "copy", "account public receive mine", async () => {
            const ok = await copy(own);
            showToast?.(ok ? "Address copied" : "Couldn't copy the address");
          }),
        ]
      : []),
    action("send", "Send", "send", "pay transfer", () =>
      go("send", () => {
        state.draft = keptSendDraft(ov);
      })
    ),
    action("receive", "Receive", "receive", "request address qr deposit", () => go("receive")),
    action("shield", "Shield", "shield", "convert public to shielded private", () =>
      go("convert", () => {
        state.draft = { kind: TX_KIND.SHIELD, amountDusk: "", amountLux: "" };
      })
    ),
    action("unshield", "Unshield", "unshield", "convert shielded to public", () =>
      go("convert", () => {
        state.draft = { kind: TX_KIND.UNSHIELD, amountDusk: "", amountLux: "" };
      })
    ),
    action("stake", "Stake", "stake", "staking sozu liquid native rewards", () => go("stake")),
    // Where there's a stake, natively or with Sozu: Staking's overview has both Unstakes.
    ...(heldStake(ov)
      ? [
          action("unstake", "Unstake", "stake", "withdraw unstake sozu native stake", () =>
            go("stake", () => {
              if (state?.staking) state.staking.screen = "overview";
            })
          ),
        ]
      : []),
    action("add-token", "Add token", "plus", "drc20 asset", () => go("asset_add_token")),
    action("import-nft", "Import NFT", "nft", "drc721 collectible", () => go("asset_add_nft")),
    page("home", "Home", "home", "dashboard balance", () => go("home")),
    page("activity", "Activity", "activity", "history transactions export", () => go("activity")),
    page("staking", "Staking", "stake", "stake rewards sozu", () => go("stake")),
    page("contacts", "Contacts", "contacts", "address book", () => go("contacts")),
    page("settings", "Settings", "settings", "preferences appearance theme dark light network lock password", () => openSettings?.()),
  ];

  // Each contact: Send to them.
  const contacts = state?.addressBook?.loaded && Array.isArray(state.addressBook.items) ? state.addressBook.items : [];
  for (const entry of contacts) {
    const address = String(entry?.address ?? "").trim();
    const name = contactNameText(entry?.name);
    if (!address || !name) continue;
    items.push({
      id: `contact:${address}`,
      group: "Contacts",
      label: name,
      hint: `Send to ${shortAddress(address)}`,
      keywords: address,
      icon: "contacts",
      run: () =>
        go("send", () => {
          state.draft = { ...(keptSendDraft(ov) ?? {}), to: address };
        }),
    });
  }

  // The newest activity: its details, Back going where the bar was opened, as
  // a row's own click does (txRow.js).
  const hidden = balancesHidden(ov);
  const from = ["activity", "contacts"].includes(state?.route) ? state.route : "home";
  // A contact by its name, and one of the wallet's profiles by its own ("Profile 2"), as Activity names them.
  const named = (address) => {
    const key = String(address ?? "").trim().toLowerCase();
    return contactNameText(contacts.find((c) => String(c?.address ?? "").trim().toLowerCase() === key)?.name) || ownProfileName(ov, address);
  };
  for (const tx of activityRows(ov, state).slice(0, ACTIVITY_ROWS)) {
    const hash = String(tx?.hash ?? "");
    if (!hash) continue;
    const desc = describeTx(tx, { contactName: named, nodeUrl: String(ov?.nodeUrl ?? "") });
    const when = whenText(tx, (t) => recentText(t, now));
    items.push({
      id: `tx:${hash}`,
      group: "Activity",
      label: [desc.lead, desc.name].filter(Boolean).join(" "),
      hint: [desc.amount ? amountText(desc.amount, hidden) : "", when].filter(Boolean).join(" · "),
      keywords: [desc.address, desc.alias, tx?.memo && !tx?.entry?.memoBinary ? tx.memo : "", hash].filter(Boolean).join(" "),
      icon: "activity",
      run: () =>
        go("tx", () => {
          state.afterAllOpen = null;
          state.txDetailHash = hash;
          state.txDetailFrom = from;
        }),
    });
  }
  return items;
}
