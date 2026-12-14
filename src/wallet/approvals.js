import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { networkNameFromNodeUrl } from "../shared/network.js";
import { askNodeChainId, chainRefusal } from "../shared/nodeNetwork.js";
import { sendPasswordTerms } from "../shared/sendPassword.js";
import { noteSiteRequest } from "../shared/siteRecords.js";

const signing = new Set(["send_tx", "sign_message", "sign_auth", "sign_typed_data"]);
const unknown = () => ({ ok: false, error: "Unknown request" });

export function approvalQueue() {
  const pending = new Map();
  function wait(rid, entry, show) {
    if (pending.has(rid)) return Promise.reject(rpcError(ERROR_CODES.INTERNAL, "Duplicate approval request"));
    return new Promise((resolve, reject) => {
      Object.assign(entry, { rid, resolve, reject });
      if (entry.shown && typeof entry.shown === "object") entry.shown.rid = rid;
      pending.set(rid, entry);
      show(entry);
    });
  }
  function take(entry, rid = entry?.rid) {
    if (!entry || pending.get(rid) !== entry) return false;
    pending.delete(rid);
    clearTimeout(entry.timer);
    return true;
  }
  async function approve(entry, message, finish) {
    if (entry.checking) return unknown();
    if (entry.beforeApprove) {
      entry.checking = true;
      try {
        await entry.beforeApprove(message);
      } catch (error) {
        return { ok: false, error: { code: error?.code, message: error?.message ?? String(error), data: error?.data } };
      } finally {
        entry.checking = false;
      }
    }
    return take(entry) ? finish(entry, message) : unknown();
  }
  return { pending, wait, take, approve, current: () => pending.values().next().value };
}

export function answerApproval(entry, message) {
  if (message.decision === "approve") entry.resolve(Object.hasOwn(message, "approvedParams") ? message.approvedParams : null);
  else entry.reject(rpcError(ERROR_CODES.USER_REJECTED, "User rejected the request"));
  return { ok: true };
}

export function recordAnswer(entry, answer, walletId, connectRequestId) {
  if (!walletId) return;
  const { kind, origin, params, asked, rid } = entry;
  noteSiteRequest(walletId, origin, { kind, params, answer, asked, id: rid, ...(connectRequestId !== undefined && { connectRequestId }) }).catch(() => {});
}

async function payBalance(params, profileIndex, status, readBalance) {
  const shielded = String(params?.privacy ?? "").toLowerCase() === "shielded";
  if (shielded && profileIndex !== Number(status.selectedAccountIndex ?? 0)) return null;
  const read = readBalance(shielded, profileIndex).then(balance => shielded ? balance?.spendable ?? balance?.value : balance?.value);
  const late = new Promise(resolve => setTimeout(resolve, 2_000, null));
  const lux = await Promise.race([read.catch(() => null), late]);
  return /^\d+$/.test(String(lux ?? "")) ? String(lux) : null;
}

export async function approvalRecord(entry, settings, status, perm, { readBalance, current, optional }) {
  const { rid, kind, origin, params } = entry;
  const nodeUrl = String(settings?.nodeUrl ?? "");
  const send = kind === "send_tx";
  const index = Number(perm?.accountIndex ?? status.selectedAccountIndex ?? 0) || 0;
  const check = signing.has(kind) && status.isUnlocked
    ? askNodeChainId(settings.nodeUrl, { timeoutMs: 2_000 }).then(observed =>
        chainRefusal(settings.nodeUrl, settings.chainId, observed, { required: send, ahead: true }))
    : Promise.resolve("");
  const balance = () => send && status.isUnlocked ? payBalance(params, index, status, readBalance) : null;
  const [refusal, funds] = optional ? await Promise.all([check.catch(() => ""), balance()]) : [await check, await balance()];
  if (current && !current()) return null;
  const terms = send ? sendPasswordTerms(params, String(params?.nodeUrl ?? nodeUrl)) : null;
  return {
    rid, kind, origin, params, payBalance: funds, nodeUrl,
    proverUrl: String(settings?.proverUrl ?? ""),
    archiverUrl: String(settings?.archiverUrl ?? ""),
    chainId: settings?.chainId ?? null,
    chainRefusal: refusal,
    networkName: networkNameFromNodeUrl(nodeUrl),
    sendPassword: optional ? await terms?.catch(() => null) ?? null : await terms,
    isUnlocked: status.isUnlocked, accounts: status.accounts, addresses: status.addresses,
    accountCount: settings?.accountCount ?? 1,
    selectedAccountIndex: status.selectedAccountIndex ?? settings?.selectedAccountIndex ?? 0,
    permissionAccountIndex: perm?.accountIndex == null ? null : Number(perm.accountIndex) || 0,
  };
}
