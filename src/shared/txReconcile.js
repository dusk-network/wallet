// What the node says of a transaction the wallet sent, written on its record:
// in a block (and how it went), waiting in the mempool, or not found. For the
// background's watcher events and rechecks, and the app's (localBus.js).

import { getSettings } from "./settings.js";
import { classifyTxPresence, finalizedTxMetadata, handedOverState } from "./txLifecycle.js";
import { forgetTxs, getTxEpoch, getTxMeta, isPrePropagateInFlight, patchTxMeta as patchStored } from "./txStore.js";

export function isShieldedTxMeta(meta) {
  return (
    String(meta?.privacy ?? "") === "shielded" ||
    (Array.isArray(meta?.pendingNullifiers) && meta.pendingNullifiers.length > 0)
  );
}

/**
 * @param {string} hash
 * @param {{ preserveRemoved?: boolean, executionOnly?: boolean, epoch?: number }} [opts] - `epoch`: the
 *   store's reset count when the work began; after a reset since, nothing is kept
 */
export async function reconcileTxPresence(hash, { preserveRemoved = false, executionOnly = false, epoch, fence, lock } = {}) {
  const meta = await getTxMeta(hash);
  // Nothing kept to reconcile: forgotten once the chain's history had it (as
  // Activity settles a send, in any window), or cleared by a reset. Where it
  // stands is still asked of the node the wallet's on, and nothing written:
  // the Sent screen still hears its block and fee (Lena's, third time:
  // "Completed … Network fee Up to 0,0025" for good, Home opened meanwhile).
  if (!meta) return presenceOnly(hash);
  // What's written goes on the record as it's kept by then, never makes one:
  // one dropped meanwhile, as a send refused after it was read, stays gone. An
  // outcome holds whatever the record says; anything less only for the record
  // as this look-up read it, and while no send of it is being handed over in
  // this process: what a send did since says more than a look-up from before
  // it (one gone to the node never said "unsent" again; one refused dropped).
  const asRead = (stored) =>
    stored.status === meta.status && stored.prePropagateAttemptId === meta.prePropagateAttemptId && !isPrePropagateInFlight(hash);
  const patchOutcome = (h, patch) => patchStored(h, patch, { epoch, fence, lock, existingOnly: true });
  const patchTxMeta = (h, patch) => patchStored(h, patch, { epoch, fence, lock, existingOnly: true, onlyIf: asRead });
  const settings = await getSettings();
  const nodeUrl = meta?.nodeUrl ?? settings?.nodeUrl ?? "";
  const origin = meta?.origin ?? "Wallet";
  // What the look-up found, where it was written; where it wasn't, the record
  // as it stands now, which is what the page is told (with the node's trouble
  // answering, if it had any: that's still so).
  const said = async (patch, result) => {
    if (await patchTxMeta(hash, patch)) return result;
    const now = await getTxMeta(hash);
    return { status: now?.status ?? "unknown", origin, nodeUrl, ...(result.error ? { error: result.error } : {}) };
  };
  const now = Date.now();
  const terminalStatus = meta?.status === "executed" || meta?.status === "failed"
    ? meta.status
    : "";
  // Not sent, as another of its account's transactions took its nonce: it
  // never will go, and it's said so for good (Astra's: looked up again, it
  // went back to "Not confirmed yet" for good).
  if (meta.status === "not_sent") {
    await patchTxMeta(hash, { lastCheckedAt: now });
    return { status: "not_sent", origin, nodeUrl };
  }
  // Don't send, on one handed over with no clear answer (`dontSendAt`): it may
  // still arrive, and is followed till its nonce is used. Used by it, it went
  // after all, Sent, as the store marks it as its outcome's written
  // (`wentAfterAll`, txStore.js), the page told so once; by another, it never
  // will, and its record goes.
  const afterAll = (stored) => (stored?.wentAfterAll && !meta.wentAfterAll ? { wentAfterAll: true } : {});

  async function keepTerminal() {
    await patchTxMeta(hash, { lastCheckedAt: now });
    return {
      status: terminalStatus,
      ok: terminalStatus === "executed",
      origin,
      nodeUrl,
      error: meta?.error || "",
    };
  }

  if (!nodeUrl) {
    if (executionOnly) return { status: meta.status, origin, nodeUrl };
    if (terminalStatus) return keepTerminal();
    const status = preserveRemoved ? meta?.status ?? "unknown" : "unknown";
    return said({
      status,
      lastCheckedAt: now,
      recoveryReason: "node_url_missing",
    }, { status, origin, nodeUrl, error: "node_url_missing" });
  }

  const presence = await classifyTxPresence(nodeUrl, hash) ?? {
    state: "unavailable",
    error: "reconciliation_unavailable",
  };
  if (presence.state === "executed_success" || presence.state === "executed_failed") {
    const finalized = finalizedTxMetadata(presence.tx);
    const failed = terminalStatus === "failed" || presence.state === "executed_failed";
    const status = failed ? "failed" : "executed";
    const error = failed ? presence.error || meta.error || "" : "";
    const stored = await patchOutcome(hash, {
      ...finalized, status, error: error || undefined,
      executedAt: now,
      lastCheckedAt: now,
      ...(isShieldedTxMeta(meta) ? { reservationStatus: "spent", reservationUpdatedAt: now } : {}),
    });
    return { status, ok: !failed, origin, nodeUrl, error, ...finalized, ...afterAll(stored) };
  }

  // The watcher may still be live. Only an observed outcome can supersede it.
  if (executionOnly) return { status: meta.status, origin, nodeUrl };

  if (terminalStatus) return keepTerminal();

  if (presence.state === "mempool") {
    return said({
      status: "mempool",
      error: undefined,
      mempoolSeenAt: now,
      lastCheckedAt: now,
      reservationStatus: isShieldedTxMeta(meta) ? "pending" : meta?.reservationStatus,
    }, { status: "mempool", origin, nodeUrl });
  }

  if (presence.state === "not_found" && meta.dontSendAt) {
    const where = meta.account && /^\d+$/.test(String(meta.nonce ?? ""))
      ? (await handedOverState(nodeUrl, { hash, account: meta.account, nonce: meta.nonce, at: meta.submittedAt }).catch(() => null))?.state
      : null;
    if (where === "replaced") {
      await forgetTxs([hash], { epoch, fence, lock });
      return { status: "not_sent", origin, nodeUrl };
    }
    return said({ lastCheckedAt: now }, { status: meta.status, origin, nodeUrl });
  }

  if (presence.state === "not_found") {
    // A public send handed over without a clear answer, kept as it was signed
    // (txRecord.js signedTxFields): nowhere and its nonce unused, the node
    // never had it, and it's Not sent yet, which Send it now sends again as it
    // is; the account's transaction at its nonce another, it never will go
    // (Chen's: "Not confirmed yet" for good, with nothing to tap, though the
    // node never had it). Its nonce gone past it, nothing seen at it yet, it's
    // looked up again as before.
    const unsent = meta?.signedTx && meta?.account && /^\d+$/.test(String(meta?.nonce ?? ""))
      ? (await handedOverState(nodeUrl, { hash, account: meta.account, nonce: meta.nonce, at: meta.submittedAt }).catch(() => null))?.state
      : null;
    if (unsent === "absent" || unsent === "replaced") {
      const status = unsent === "absent" ? "unsent" : "not_sent";
      return said({
        status,
        lastCheckedAt: now,
        recoveryReason: unsent === "absent" ? "not_reached" : "replaced",
        ...(unsent === "replaced" ? { signedTx: undefined } : {}),
      }, { status, origin, nodeUrl });
    }
    const confirmedRemoved = preserveRemoved && (
      meta?.recoveryReason === "removed_unconfirmed" || meta?.status === "removed"
    );
    const status = confirmedRemoved ? "removed" : "unknown";
    return said({
      status,
      lastCheckedAt: now,
      recoveryReason: preserveRemoved
        ? confirmedRemoved ? "removed" : "removed_unconfirmed"
        : "not_found",
      reservationStatus: confirmedRemoved && isShieldedTxMeta(meta)
        ? "recoverable"
        : meta?.reservationStatus,
      removedAt: confirmedRemoved ? now : meta?.removedAt,
      reservationUpdatedAt:
        confirmedRemoved && isShieldedTxMeta(meta) ? now : meta?.reservationUpdatedAt,
    }, { status, origin, nodeUrl });
  }

  const confirmedRemoved = preserveRemoved && meta?.status === "removed";
  const status = confirmedRemoved ? "removed" : "unknown";
  return said({
    status,
    lastCheckedAt: now,
    recoveryReason: preserveRemoved
      ? confirmedRemoved ? "removed" : "removed_unconfirmed"
      : presence.error || "reconciliation_unavailable",
  }, {
    status,
    origin,
    nodeUrl,
    error: presence.error || "reconciliation_unavailable",
  });
}

// Where a transaction no record is kept of stands, as the node the wallet's on
// says it: in a block, with its fee, or not known here.
async function presenceOnly(hash) {
  const nodeUrl = String((await getSettings().catch(() => null))?.nodeUrl ?? "");
  const presence = nodeUrl ? await classifyTxPresence(nodeUrl, hash) : null;
  if (presence?.state === "executed_success" || presence?.state === "executed_failed") {
    const failed = presence.state === "executed_failed";
    return { status: failed ? "failed" : "executed", ok: !failed, origin: "Wallet", nodeUrl, error: failed ? presence.error || "" : "", ...finalizedTxMetadata(presence.tx) };
  }
  return { status: "unknown", origin: "Wallet", nodeUrl: "", error: "" };
}

/**
 * Looks a sent transaction up again by its ID, now: its record as the node
 * says it, and the status event for the page.
 * @param {string} hash
 */
export async function recheckTx(hash, { fence, lock } = {}) {
  const epoch = await getTxEpoch();
  const meta = await getTxMeta(hash);
  const reconciled = await reconcileTxPresence(hash, {
    preserveRemoved:
      meta?.status === "removed" || meta?.recoveryReason === "removed_unconfirmed",
    epoch,
    fence,
    lock,
  });
  return {
    reconciled,
    event: {
      hash,
      status: reconciled.status || meta?.status || "unknown",
      ok: reconciled.status === "executed" ? true : reconciled.status === "failed" ? false : undefined,
      error: reconciled.error,
      // Its block and fee, as the node has them now: Sent says the fee charged, not the most it could be.
      ...(reconciled.feePaid ? { feePaid: reconciled.feePaid } : {}),
      ...(reconciled.blockHeight ? { blockHeight: reconciled.blockHeight } : {}),
    },
  };
}

// Both hosts use the epoch captured before submission. A timeout is never
// evidence of rejection. A removal needs a second lookup before recovery.
export async function recordTxEvent(message, options) {
  const hash = String(message.hash ?? "");
  if (message.type !== "DUSK_TX_EXECUTED") {
    let preserveRemoved = true;
    if (message.type === "DUSK_TX_UNKNOWN") {
      const meta = await getTxMeta(hash);
      preserveRemoved = meta?.status === "removed" || meta?.recoveryReason === "removed_unconfirmed";
      if (meta) {
        await patchStored(hash, {
          status: meta.status === "removed" ? "removed" : "unknown",
          lastCheckedAt: Date.now(),
          ...(meta.status !== "removed" && isShieldedTxMeta(meta) ? { reservationStatus: "pending" } : {}),
          recoveryReason: preserveRemoved ? meta.recoveryReason : String(message.reason || "watcher_timeout"),
        }, {
          ...options,
          existingOnly: true,
          onlyIf: (stored) =>
            stored.status === meta.status &&
            stored.prePropagateAttemptId === meta.prePropagateAttemptId &&
            !isPrePropagateInFlight(hash),
        });
      }
    }
    const executionOnly = preserveRemoved && message.type === "DUSK_TX_UNKNOWN" && message.reason === "watcher_unavailable";
    const { status, error, ok } = await reconcileTxPresence(hash, { ...options, preserveRemoved, executionOnly });
    return { hash, status, ok, error };
  }

  const blockHeight = /^[1-9]\d*$/.test(String(message.blockHeight ?? "")) ? String(message.blockHeight) : undefined;
  const observed = message.ok === false ? "failed" : "executed";
  const error = String(message.error || "");
  let result = { origin: "Wallet", nodeUrl: "" };
  try {
    const meta = await getTxMeta(hash);
    const now = Date.now();
    await patchStored(hash, {
      status: observed,
      executedAt: now,
      lastCheckedAt: now,
      ...(blockHeight ? { blockHeight } : {}),
      error: observed === "failed" ? error || undefined : undefined,
      ...(isShieldedTxMeta(meta) ? { reservationStatus: "spent", reservationUpdatedAt: now } : {}),
    }, options);
    result = await reconcileTxPresence(hash, options);
  } catch {
    // The host can still notify the user when storage or the node is unavailable.
  }
  const ok = observed === "executed" && result.status !== "failed";
  return {
    hash, ...result, blockHeight: result.blockHeight || blockHeight,
    status: ok ? "executed" : "failed", ok, error: ok ? "" : result.error || error,
  };
}
