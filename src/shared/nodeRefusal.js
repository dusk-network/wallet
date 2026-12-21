// What a node's refusal of a transaction comes to, in the wallet's own words.
// Its reply is JSON or free text the node chose: a custom node can write
// anything there, so it never reaches a screen or a site as it came.

import { parseJsonExact } from "@dusk-network/primitives";

/** What a send says when the node's answer doesn't settle whether it went: it may have. */
export const NO_CLEAR_ANSWER = "The node gave no clear answer, so this may still go through. Check Activity before sending again.";

/** What a send says when the network turns out to have it already. */
export const ALREADY_THERE = "The network has this transaction already. Check Activity.";

const BUSY = "the network is busy. Try again in a moment.";
const LOW_FEE = "the network fee is too low. Raise it under Custom fee.";
const BALANCE = "the balance doesn't cover the amount and the network fee.";
const UNREADABLE = "the transaction could not be read by the node.";
const SIZE = "this transaction is too large for the network.";

// Only these codes establish non-delivery. Retryable alone says nothing
// about insertion. Rusk also uses service_unavailable for a lost reply from
// its admission worker, which may have inserted the transaction already.
// Backpressure (node_syncing, queue_full, inflight_limit_exceeded) can
// precede deduplication. Check node state before rebroadcast and settle
// uncertain nonces before reuse, since only this attempt was refused.
const REJECTIONS = new Map([
  ["too_many_requests", BUSY],
  ["payload_too_large", SIZE],
  ["overloaded", BUSY],
  ["forbidden", "this node does not allow submitting transactions."],
  ["invalid_input", UNREADABLE],
  ["invalid_payload", UNREADABLE],
  ["invalid_encoding", UNREADABLE],
  ["version_mismatch", "this wallet needs an update for this node."],
  ["nonce_too_low", "another transaction already used this nonce. Check Activity before sending again."],
  ["nonce_gap_too_large", "earlier transactions are missing. Check Activity before sending again."],
  ["insufficient_funds", BALANCE],
  ["replacement_underpriced", "the fee is too low to replace the pending transaction. Check Activity."],
  ["account_limit_exceeded", "this account has too many pending transactions. Wait for one to finish."],
  ["account_blob_limit_exceeded", "this account has too many pending blob transactions. Wait for one to finish."],
  ["verification_failed", "the transaction failed verification."],
  ["gas_price_too_low", LOW_FEE],
  ["gas_limit_too_low", "the gas limit is too low. Raise it under Custom fee."],
  ["gas_limit_too_high", "the gas limit exceeds the block limit. Lower it under Custom fee."],
  ["unsupported_format", "the network doesn't support this transaction format."],
  ["tx_too_large", SIZE],
  ["invalid_blob", "the transaction contains invalid blob data."],
  ["mempool_full", BUSY],
  ["queued_pool_full", BUSY],
  ["queue_full", BUSY],
  ["inflight_limit_exceeded", BUSY],
  ["phoenix_verification_busy", BUSY],
  ["node_syncing", BUSY],
  ["preverification_unavailable", BUSY],
]);

// Legacy nodes only.
const LEGACY_REASONS = [
  [/value spent|larger than account|insufficient|not enough/i, BALANCE],
  [/gas (price|limit) (is )?(lower|too low)|too low/i, LOW_FEE],
  [/nonce/i, "another transaction from this profile got there first, and it may be an earlier try. Check Activity before sending again."],
  [/spend ?id|nullifier|double/i, "these funds are already being spent by another transaction, and it may be an earlier try. Check Activity before sending again."],
  [/maximum count|mempool (is )?full/i, BUSY],
  [/too large/i, SIZE],
];

// Rusk's refusal of a transaction, as map_check_tx_error writes it (rusk
// 1.7.3, src/lib/http/chain.rs): "Tx <its ID> not accepted: <why>", as
// {"error":"Invalid input: …"} behind HTTP 400 since 1.7, in plain text
// before. The whys that turn this transaction down, as TxAcceptanceError says
// them (node/src/mempool.rs); "exists in the mempool" or "ledger" means the
// network has it, and Rusk's own failures say "Internal server error".
const RUSK_REFUSAL = /^(?:Invalid input: )?Tx [0-9a-f]{64} not accepted: (.+)$/s;
const REFUSED_BECAUSE =
  /^(?:this transaction's spendId exists in the mempool|this transaction is invalid\b|gas (?:price|limit) lower than minimum\b|transaction format .+ is not supported for live ingress|Maximum future nonce retry queue size exceeded|Maximum queued future Moonlight transactions per account exceeded|Missing intermediate nonce|this transaction is too large to be serialized|Maximum transaction size exceeded|Transaction blob id \w+ is missing sidecar|No blobs provided|Transaction has too many blobs|Invalid blob:)/;

function replyOf(error) {
  const text = String(error?.message ?? error?.error ?? error ?? "").trim();
  let body;
  if (text.startsWith("{")) {
    try {
      body = parseJsonExact(text, { strictKeys: true });
    } catch {
      // A broken reply gives no evidence of delivery.
    }
  }
  const code = error?.code || body?.code;
  const words = typeof body?.error === "string" ? body.error : text;
  const known = code === "already_known" || code === "already_confirmed";
  return { code, known, text, words, status: error?.status };
}

/** A duplicate can be reported during preverification of a retry. */
export function alreadyKnown(error) {
  return replyOf(error).known;
}

export function isNodeReply(error) {
  const { code, text } = replyOf(error);
  return Boolean(code) || /^[{[]/.test(text) || /\bnot accepted\b|^invalid input\b/i.test(text);
}

function refusalText({ code, known, words }) {
  if (known) return ALREADY_THERE;
  const reason = code ? REJECTIONS.get(code) : LEGACY_REASONS.find(([re]) => re.test(words))?.[1];
  if (code === "service_unavailable") return "The network is busy. Try again in a moment.";
  return reason ? `The node refused it: ${reason}` : "The node refused this transaction.";
}

/** Preverification stops before submission, even for an unrecognized reply. */
export function nodeRefusalText(error) {
  return refusalText(replyOf(error));
}

function refused({ code, words, status }) {
  if (status === 408 || (status >= 500 && status !== 503)) return false;
  if (code) return REJECTIONS.has(code);
  const why = RUSK_REFUSAL.exec(words)?.[1] ?? "";
  return status !== 503 && REFUSED_BECAUSE.test(why);
}

/** Only an explicit rejection permits the wallet to release the nonce. */
export function isRefusal(error) {
  return refused(replyOf(error));
}

export function propagationError(error) {
  const reply = replyOf(error);
  if (reply.known || (!reply.code && /exists in the (mempool|ledger)|already (exists|known)/i.test(reply.words))) return ALREADY_THERE;
  if (reply.code === "service_unavailable") return "The network is busy. This may still go through. Check Activity before trying again.";
  return refused(reply) ? refusalText(reply) : NO_CLEAR_ANSWER;
}
