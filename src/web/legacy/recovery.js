import { networks, routes } from "@dusk-network/networks";
import { formatDuskExact } from "../../shared/amount.js";
import { explorerTxUrl } from "../../shared/explorer.js";
import { isLocalNode, networkForNode } from "../../shared/nodeNetwork.js";
import { STORAGE_KEYS as K } from "../../shared/storage.js";
import { WALLET_LIFECYCLE_LOCK, withStorageLock } from "../../shared/storageLock.js";
import { h } from "../../ui/lib/dom.js";
import { shortAddress } from "../../ui/lib/strings.js";
import { remainingRoute } from "./remaining.js";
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

// Match bridge-frontend's permalink.js: EVM hashes include 0x and native
// deposits are bare Dusk hashes. The bridge has its own origin and storage.
function transfers(suffix, net) {
  const list = key => {
    const rows = readJson(key + suffix);
    return Array.isArray(rows) ? rows : [];
  };
  const pending = new Map();
  const add = (kind, hash) => {
    if (typeof hash === "string" && /^(0x)?[0-9a-f]{64}$/i.test(hash)) pending.set(hash.toLowerCase(), kind);
  };
  const enabled = routes(net).filter(route => route.running);
  const chainId = net.duskEvm?.chainId;
  const matches = row => row?.chainId != null && Number(row.chainId) === chainId;
  if (chainId != null && enabled.some(r => r.kind === "duskevm-withdrawal")) {
    const withdrawals = list("dusk-evm:withdrawal-activity:v1");
    for (const row of withdrawals) {
      if (matches(row) && !["finalized", "failed"].includes(row.stage)) add("Withdrawal", row.transactionHash);
    }
    const last = localStorage.getItem("dusk-evm:last-withdrawal-tx-hash" + suffix)?.toLowerCase();
    if (last && !withdrawals.some(row => String(row?.transactionHash).toLowerCase() === last)) add("Withdrawal", last);
  }
  if (chainId != null && enabled.some(r => r.kind === "duskevm-deposit")) {
    for (const row of list("dusk-evm:deposit-activity:v1")) {
      if (matches(row) && !["completed", "failed"].includes(row.stage)) add("Deposit", row.transactionHash);
    }
  }
  // Confirmation is on the source chain. The Dusk payout may still be pending.
  // Legacy web-wallet had one network per origin; on official hosts, do not
  // attribute unscoped migrations to another network. On non-official hosts,
  // qualify routes shared by multiple networks (such as bsc-to-dusk) with the
  // selected network name.
  const origin = globalThis.location?.origin;
  const hostNet = origin ? Object.values(networks).find(n => n.apps?.wallet && new URL(n.apps.wallet).origin === origin) : null;
  if (!hostNet || hostNet.name === net.name) {
    for (const row of list("web-wallet-migrations")) {
      if (row && !row.failed && enabled.some(r => r.kind === "migration" && r.id === row.routeId)) {
        const ambiguous = !hostNet && Object.values(networks).filter(n =>
          routes(n).some(r => r.running && r.kind === "migration" && r.id === row.routeId)
        ).length > 1;
        add(ambiguous ? `Migration (${net.name})` : "Migration", row.hash);
      }
    }
  }
  return pending;
}

export function recoveryLinks(ov, hidden, { state, actions } = {}) {
  const nodes = [];
  const net = networkForNode(ov.nodeUrl);
  const bridge = !isLocalNode(ov.nodeUrl) && net?.apps?.bridge;
  if (bridge) nodes.push(link(bridge + "/", "Bridge / Migrate"));
  const journal = readJson(K.WEB_LEGACY_MIGRATION);
  if (journal?.stage !== "complete") return nodes;
  const unopened = journal.unopenedIds?.length ?? 0;
  const unreadable = (journal.mismatchedIds?.length ?? 0) + (journal.invalidCount ?? 0);
  const count = unopened + unreadable;
  if (count) nodes.push(h("section", { class: "callout home-waiting" }, [
    h("div", { class: "callout-title", text: count + (count === 1 ? " previous wallet wasn’t upgraded" : " previous wallets weren’t upgraded") }),
    unopened ? h("p", { text: "A different password may open " + unopened + (unopened === 1 ? " wallet." : " wallets.") }) : null,
    unopened ? h("button", {
      type: "button", class: "text-btn", text: unopened === 1 ? "Import remaining wallet" : "Import remaining wallets",
      onclick: () => {
        state.route = remainingRoute;
        actions.render();
      },
    }) : null,
    unreadable ? h("p", { text: unreadable + (unreadable === 1 ? " wallet" : " wallets") +
      " couldn’t be read or verified. Use Add wallet → Import wallet with each recovery phrase." }) : null,
  ]));
  if (journal.skippedImports?.length) nodes.push(callout("Some previous wallet data couldn’t be imported", [
    h("p", { text: "Your wallet is ready. The original data is still on this device (" + journal.skippedImports.join(", ") + ")." }),
  ], journal, "skipped:" + journal.skippedImports.join(",")));
  if (!journal.migratedIds?.includes(ov.walletKey)) return nodes.filter(Boolean);
  const suffix = journal.suffixes?.[ov.walletKey];
  if (bridge && typeof suffix === "string") {
    const items = transfers(suffix, net);
    if (items.size) {
      const key = [ov.walletKey, bridge, ...[...items.keys()].sort()].join(":");
      nodes.push(callout("Check transfers from your previous wallet", [
        ...Array.from(items, ([hash, kind]) => h("p", {}, [
          link(bridge + "/#/transfer/" + hash, kind + " " + shortAddress(hash)),
        ])),
        link(bridge + "/#/transfers", "View transfers"),
      ], journal, key));
    }
  }
  for (const send of journal.legacyPendingSends ?? []) {
    if (send.id !== ov.walletKey || (send.nodeUrl && send.nodeUrl !== ov.nodeUrl)) continue;
    const url = explorerTxUrl(send.nodeUrl, send.hash);
    const amount = hidden ? "••••" : formatDuskExact(send.lux);
    nodes.push(callout("Check this payment before sending again", [
      h("p", { text: amount + " DUSK to " + shortAddress(send.to), title: send.to }),
      send.hash && h("p", { class: "muted", text: send.hash }),
      url && link(url, "Check on Explorer"),
    ], journal, send.sendId));
  }
  for (const send of journal.legacyLandedSends ?? []) {
    if (send.id !== ov.walletKey || (send.nodeUrl && send.nodeUrl !== ov.nodeUrl)) continue;
    const url = explorerTxUrl(send.nodeUrl || ov.nodeUrl, send.hash);
    nodes.push(callout("A payment you chose not to send from your previous wallet landed on-chain", [
      h("p", { class: "muted", text: send.hash }),
      url && link(url, send.nodeUrl ? "Check on Explorer" : "Check on Explorer (" + net.name + ")"),
    ], journal, "landed:" + send.id + ":" + send.hash));
  }
  return nodes.filter(Boolean);
}
