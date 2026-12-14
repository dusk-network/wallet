// The host owns the lifecycle lock, session and notifications. Only the
// engine signs. Keep the reviewed payment and its original network together
// across first submission, lookup and any retransmission of the same bytes.
import { TX_KIND } from "../shared/constants.js";
import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { checkNode } from "../shared/networkStatus.js";
import { markSent } from "../shared/sendOutcome.js";
import { sendPasswordOnce } from "../shared/sendPassword.js";
import { getSettings } from "../shared/settings.js";
import { accountNonce, accountNonceNow, handedOverState, sentMeanwhileOf } from "../shared/txLifecycle.js";
import { sendingProfile, signedTxFields, submittedTxMeta, typedRecipientName, unclearTxMeta, walletSendFields } from "../shared/txRecord.js";
import { forgetTxs, getTxEpoch, getTxMeta, patchTxMeta, putTxMeta } from "../shared/txStore.js";
import { cancelWaitingSend, checkedOnNode, dropUnsent, reviewedParams, sendHeld, sendWhenReachable, waitingRecordOf } from "../shared/waitingSends.js";
import { sendParams } from "./uiCommands.js";

export function waitingEngine(engineCall, { recovery, found }) {
  return {
    async follow({ record, hash, unclear = false, txEpoch, session }) {
      const owner = recovery?.(session);
      if (recovery && !owner) return false;
      const epoch = txEpoch === undefined || (!recovery && txEpoch === null) ? await getTxEpoch() : txEpoch;
      const meta = recoveredPayment(record, unclear);
      if (!await putTxMeta(hash, meta, { epoch, fence: owner?.fence })) return false;
      owner?.seed?.(record, { ...meta, hash });
      if (!unclear && (!owner?.fence || owner.fence())) found(hash, owner?.fence);
      return true;
    },
    answers: async () => (await checkNode((await getSettings()).nodeUrl))?.nodeStatus === "online",
    cancelInEngine: sendId => engineCall("dusk_cancelSend", { sendId }),
    release: sendId => engineCall("dusk_forgetHandedOver", { sendId }),
    underWay: async sendId => (await engineCall("dusk_sendUnderWay", { sendId }))?.underWay,
    check: record => handedOverState(record.nodeUrl, record),
    nonceNow: record => accountNonceNow(record.nodeUrl, record.account),
    meanwhile: (record, range) => sentMeanwhileOf(record.nodeUrl, { account: record.account, ...range, at: record.at }),
    chainNonce: record => accountNonce(record.nodeUrl, record.account),
    ownNonce: async record => (await engineCall("dusk_lastOwnNonce", { profileIndex: Number(record.profileIndex) || 0 }))?.nonce ?? null,
    txEpoch: () => getTxEpoch(),
  };
}

function recoveredPayment(record, unclear) {
  const params = { kind: TX_KIND.TRANSFER, privacy: record.privacy, to: record.to, amount: record.lux, memo: record.memo };
  const sent = { walletId: record.walletId, origin: "Wallet", nodeUrl: record.nodeUrl, profileIndex: Number(record.profileIndex) || 0, nonce: record.nonce };
  const extras = { toName: typedRecipientName(record.toName) };
  return unclear ? unclearTxMeta(params, sent, extras) : { ...submittedTxMeta(params, sent, extras), submittedAt: Number(record.at) || Date.now() };
}

const validId = value => typeof value === "string" && /^[\w-]{8,64}$/.test(value) ? value : "";

function walletOf(status) {
  if (!status?.isUnlocked) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
  return String(status.accounts?.[0] ?? "");
}

function sameUnlockSession(entry, status) {
  if (Number.isInteger(entry?.unlockGeneration) && status?.unlockGeneration !== entry.unlockGeneration) return false;
  if (Number.isInteger(entry?.hostGeneration) && status?.hostGeneration !== entry.hostGeneration) return false;
  return true;
}

async function readStrictStatus(host, { markUnsent = true } = {}) {
  try {
    return await host.getEngineStatusStrict();
  } catch (error) {
    throw markUnsent ? markSent(error, { sent: false }) : error;
  }
}

async function sendPayment(message, host) {
  const { engineCall, waitingHost, assertOwner } = host;
  const sendId = String(message.params?.kind ?? "").toLowerCase() === TX_KIND.TRANSFER ? validId(message.sendId) : "";
  const reviewed = { params: reviewedParams(message.params) };
  const expected = String(message.walletId ?? "");
  const ticket = message.sendTicket;
  let granted;
  // Take the password ticket before queuing. Recheck its terms under the
  // lifecycle lock on each new signature, even after the ticket expires.
  const entry = host.entryStatus ?? await readStrictStatus(host);
  if (entry?.isUnlocked && (!expected || expected === walletOf(entry))) {
    granted = await sendPasswordOnce(await sendParams(reviewed, host), undefined, {
      ticket, walletId: walletOf(entry), nodeUrl: (await getSettings()).nodeUrl,
    });
  }

  let made;
  const attempt = ({ waited = false, resend = false, found = null } = {}) => host.lifecycle(async () => {
    assertOwner();
    const status = await readStrictStatus(host, { markUnsent: !found && !resend });
    const walletId = walletOf(status);
    if (expected && expected !== walletId) {
      throw rpcError(ERROR_CODES.UNAUTHORIZED, "The wallet changed while you reviewed it.");
    }
    // A confirmed handover (`found`) only records what is already on-chain.
    // A stale `resend` marks `gone: true` so waitingSends ends it and unblocks the queue.
    if (!found && (!entry?.isUnlocked || !sameUnlockSession(entry, status))) {
      throw markSent(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked"), resend ? { sent: false, gone: true } : { sent: false });
    }
    const txEpoch = await getTxEpoch();
    const write = { epoch: txEpoch, ...host.submissionWrite };
    let result;
    if (found || resend) {
      await host.ensureEngineConfigured();
      result = found ? { ...found, found: true } : await engineCall("dusk_resendSend", { sendId, txEpoch });
    } else {
      const params = await sendParams(reviewed, host);
      const settings = await getSettings();
      const { nodeUrl } = settings;
      granted = await sendPasswordOnce(params, granted, { ticket, walletId, nodeUrl });
      const sent = { walletId, origin: "Wallet", nodeUrl, profileIndex: sendingProfile(params, status, settings) };
      const extras = walletSendFields(params, message);
      made = { params, sent, extras };
      try {
        result = await engineCall("dusk_sendTransaction", { ...params, txEpoch, ...(sendId && { sendId }) });
      } catch (error) {
        // Waiting public payments are checked by nonce before promotion.
        const hash = error?.data?.sent === "unknown" ? String(error.data.hash ?? "") : "";
        if (hash && !(sendId && checkedOnNode(params))) {
          const signed = await engineCall("dusk_handedOverTx", { hash }).catch(() => null);
          const record = unclearTxMeta(params, sent, { ...extras, ...signedTxFields(signed) });
          const persisted = await putTxMeta(hash, record, write).catch(() => false);
          await host.unknown?.({ walletId, nodeUrl, hash, state: "unknown" });
          if (!persisted) throw markSent(error, { txPersisted: false });
        }
        throw error;
      }
    }

    // Promote the payment before removing it from the waiting list. Failed
    // storage must leave enough information to recover the hash and nonce.
    const { params, sent, extras } = made;
    const record = submittedTxMeta(params, { ...sent, nonce: result.nonce, nullifiers: result.nullifiers }, extras);
    const persisted = await putTxMeta(result.hash, record, write).catch(() => false);
    return { result, record, txEpoch, txPersisted: Boolean(persisted) };
  }, { timeout: !waited });

  async function queuePayment() {
    const { nodeUrl, selectedAccountIndex } = await getSettings();
    return sendWhenReachable({
      sendId, attempt, host: waitingHost, fence: host.fence, replaces: validId(message.replaces),
      record: waitingRecordOf(message, { nodeUrl, profileIndex: Number(selectedAccountIndex) || 0 }),
    }).finally(host.waitingChanged);
  }
  const { result, record, txEpoch } = await (sendId ? queuePayment() : attempt());
  const { hash, nonce, found } = result;
  await host.submitted(hash, { record, txEpoch, found: Boolean(found) });
  return { hash, ...(nonce != null && { nonce: String(nonce) }) };
}

// Replay the exact bytes only for a transaction the node never saw. Keep
// following an ambiguous handover until either it or another uses its nonce.
async function resendPayment(hash, host) {
  const entry = host.entryStatus ?? await readStrictStatus(host);
  if (!entry?.isUnlocked) throw markSent(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked"), { sent: false });
  const { record, result, txEpoch } = await host.lifecycle(async () => {
    host.assertOwner();
    const status = await readStrictStatus(host);
    const walletId = walletOf(status);
    if (!sameUnlockSession(entry, status)) {
      throw markSent(rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked"), { sent: false });
    }
    const meta = await getTxMeta(hash);
    if (!meta?.signedTx || meta.status !== "unsent" || meta.dontSendAt || String(meta.walletId ?? "") !== walletId) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "This send can't be sent again from here.");
    }
    await host.ensureEngineConfigured();
    const txEpoch = await getTxEpoch();
    const patch = fields => patchTxMeta(hash, fields, { epoch: txEpoch, lock: host.lock });
    const result = await host.engineCall("dusk_rebroadcastTx", {
      hex: meta.signedTx, hash, nonce: meta.nonce, account: meta.account,
      profileIndex: Number(meta.profileIndex) || 0, nodeUrl: meta.nodeUrl, at: meta.submittedAt, txEpoch,
      ...(Number.isInteger(status?.unlockGeneration) ? { unlockGeneration: status.unlockGeneration } : {}),
    }).catch(async error => {
      if (error?.data?.replaced) await patch({ status: "not_sent", recoveryReason: "replaced", signedTx: undefined }).catch(() => {});
      else if (error?.data?.sent === "unknown") await patch({ status: "unknown", recoveryReason: "handover_unclear", lastCheckedAt: Date.now() }).catch(() => {});
      throw error;
    });
    await patch({ status: "submitted", lastCheckedAt: Date.now() });
    return { record: { ...meta, status: "submitted" }, result, txEpoch };
  });
  await host.submitted(hash, { record, txEpoch });
  return { hash: result?.hash ?? hash };
}

async function dropPayment(hash, host) {
  const meta = await getTxMeta(hash);
  if (host.fence) {
    const walletId = walletOf(await host.getEngineStatus());
    if (meta && String(meta.walletId ?? "") !== walletId) return { dropped: false };
  }
  const options = { lock: host.lock, fence: host.fence };
  if (meta?.status === "unsent" && !meta.dontSendAt) {
    const stored = await patchTxMeta(hash, { dontSendAt: Date.now(), signedTx: undefined }, options);
    return stored?.dontSendAt ? { dropped: true, followed: true }
      : { dropped: false, went: stored?.status === "executed" || stored?.status === "failed" };
  }
  const dropped = meta?.status === "not_sent";
  if (dropped) await forgetTxs([hash], options);
  return { dropped };
}

const commands = {
  DUSK_UI_SEND_TX: sendPayment,
  DUSK_UI_RESEND_TX: (message, host) => resendPayment(String(message.hash ?? ""), host),
  DUSK_UI_DROP_TX: (message, host) => host.ownerWrite(() => dropPayment(String(message.hash ?? ""), host)),
  DUSK_UI_CANCEL_SEND: async (message, host) => ({ cancelled: await cancelWaitingSend(String(message.sendId ?? ""), host.waitingHost) }),
  DUSK_UI_SEND_HELD: async (message, host) => ({ sending: await sendHeld(String(message.sendId ?? ""), host.waitingHost) }),
  DUSK_UI_DROP_UNSENT: async (message, host) => {
    const dropped = await dropUnsent(String(message.sendId ?? ""), { fence: host.fence });
    host.assertOwner();
    return { dropped };
  },
};

export async function handleSendCommand(message, host) {
  const type = message?.type;
  if (typeof type !== "string" || !Object.hasOwn(commands, type)) return null;
  host.assertOwner();
  return { ok: true, result: await commands[type](message, host) };
}
