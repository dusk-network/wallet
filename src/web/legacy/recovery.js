import { formatDuskExact } from "../../shared/amount.js";
import { explorerTxUrl } from "../../shared/explorer.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../../shared/storageLock.js";
import { h } from "../../ui/lib/dom.js";
import { shortAddress } from "../../ui/lib/strings.js";
import { readJson } from "./state.js";

const link = (href, text) => h("a", { class: "text-btn chain-link", href, text, target: "_blank", rel: "noopener noreferrer" });

function callout(title, content, journal, key) {
  if (journal.dismissed?.includes(key)) return null;
  const box = h("section", { class: "callout home-waiting" }, [
    h("div", { class: "callout-title", text: title }), ...content,
    h("button", {
      type: "button", class: "text-btn", text: "Dismiss",
      onclick: () => withStorageLock(WALLET_LIFECYCLE_LOCK, () => {
        const current = readJson(K.WEB_LEGACY_MIGRATION);
        if (current?.at !== journal.at || current?.stage !== "complete") return;
        const dismissed = [...new Set([...(current.dismissed ?? []), key])];
        localStorage.setItem(K.WEB_LEGACY_MIGRATION, JSON.stringify({ ...current, dismissed }));
        box.remove();
      }).catch(() => {}),
    }),
  ]);
  return box;
}

export function recoveryLinks(ov, hidden) {
  const nodes = [];
  const journal = readJson(K.WEB_LEGACY_MIGRATION);
  if (journal?.stage !== "complete" || !journal.migratedIds?.includes(ov.walletKey)) return nodes;
  for (const send of journal.legacyPendingSends ?? []) {
    if (send.id !== ov.walletKey) continue;
    const url = explorerTxUrl(send.nodeUrl, send.hash);
    const amount = hidden ? "••••" : formatDuskExact(BigInt(send.lux));
    nodes.push(callout("Check this payment before sending again", [
      h("p", { text: amount + " DUSK to " + shortAddress(send.to), title: send.to }),
      send.hash && h("p", { class: "muted", text: send.hash }),
      url && link(url, "Check on Explorer"),
    ], journal, send.sendId));
  }
  return nodes.filter(Boolean);
}
