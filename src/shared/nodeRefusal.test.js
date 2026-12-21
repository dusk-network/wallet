import { describe, expect, it } from "vitest";


describe("what's said of an error sending a transaction out", () => {
  it("is a refusal only on the node's own word", async () => {
    const { ALREADY_THERE, NO_CLEAR_ANSWER, propagationError } = await import("./nodeRefusal.js");
    const { sendRefused } = await import("../ui/popup/views/sent.js");

    // A gateway's answer, JSON or not, and Rusk's own when it says nothing of the transaction (its 500s).
    for (const unsure of ["Gateway Timeout", '{"error":"Gateway Timeout"}', "<html>502 Bad Gateway</html>", '{"error":"Internal server error"}', "Invalid nonce", '{"error":"Invalid input: Data: InvalidData"}', ""]) {
      expect(propagationError(unsure)).toBe(NO_CLEAR_ANSWER);
      expect(sendRefused(propagationError(unsure))).toBe(false);
    }
    // Rusk's refusal of the transaction (1.7.3's map_check_tx_error), and the plain text of a node before it.
    const id = "4f".repeat(32);
    expect(sendRefused(propagationError(`{"error":"Invalid input: Tx ${id} not accepted: this transaction is invalid Value spent larger than account holds"}`))).toBe(true);
    expect(propagationError(`Tx ${id} not accepted: gas price lower than minimum 1`)).toBe("The node refused it: the network fee is too low. Raise it under Custom fee.");
    expect(propagationError(`{"error":"Invalid input: Tx ${id} not accepted: this transaction exists in the mempool"}`)).toBe(ALREADY_THERE);
    expect(sendRefused(ALREADY_THERE)).toBe(false);
  });
});

describe("structured admission replies", () => {
  it("uses each rejection code before legacy words, regardless of retryability", async () => {
    const { isNodeReply, isRefusal, nodeRefusalText, propagationError } = await import("./nodeRefusal.js");
    for (const [code, wording] of Object.entries({
      nonce_too_low: "nonce", nonce_gap_too_large: "earlier transactions", insufficient_funds: "balance",
      replacement_underpriced: "replace", account_limit_exceeded: "pending transactions",
      account_blob_limit_exceeded: "pending blob", verification_failed: "verification",
      gas_price_too_low: "fee is too low", gas_limit_too_low: "gas limit is too low",
      gas_limit_too_high: "block limit", unsupported_format: "format", tx_too_large: "too large", invalid_blob: "blob",
      mempool_full: "busy", queued_pool_full: "busy", queue_full: "busy", inflight_limit_exceeded: "busy",
      phoenix_verification_busy: "busy", node_syncing: "busy", preverification_unavailable: "busy",
    })) {
      const error = Object.assign(new Error("already known"), { code, retryable: true });
      for (const reply of [error, JSON.stringify({ error: "already known", code, retryable: false })]) {
        expect(isNodeReply(reply), code).toBe(true);
        expect(isRefusal(reply), code).toBe(true);
        expect(nodeRefusalText(reply), code).toContain(wording);
        expect(propagationError(reply), code).toBe(nodeRefusalText(reply));
      }
    }
  });

  it("recognizes pre-admission middleware refusals at their HTTP status", async () => {
    const { isRefusal, propagationError } = await import("./nodeRefusal.js");
    const busy = "the network is busy. Try again in a moment.";
    const unreadable = "the transaction could not be read by the node.";
    for (const [code, status, reason] of [
      ["too_many_requests", 429, busy], ["overloaded", 503, busy],
      ["payload_too_large", 413, "this transaction is too large for the network."],
      ["forbidden", 403, "this node does not allow submitting transactions."],
      ["invalid_input", 400, unreadable], ["invalid_payload", 422, unreadable], ["invalid_encoding", 400, unreadable],
      ["version_mismatch", 400, "this wallet needs an update for this node."],
    ]) {
      expect(isRefusal({ code, status }), code).toBe(true);
      expect(propagationError({ code, status }), code).toBe(`The node refused it: ${reason}`);
    }
  });

  it("keeps the nonce for duplicates, unknown codes and ambiguous server replies", async () => {
    const { isRefusal, nodeRefusalText, propagationError, ALREADY_THERE, NO_CLEAR_ANSWER } = await import("./nodeRefusal.js");
    const message = `Invalid input: Tx ${"0".repeat(64)} not accepted: gas price lower than minimum 1`;
    for (const code of ["already_known", "already_confirmed"]) {
      expect(isRefusal({ code, message })).toBe(false);
      expect(nodeRefusalText({ code, message })).toBe(ALREADY_THERE);
      expect(propagationError(JSON.stringify({ code, error: message }))).toBe(ALREADY_THERE);
    }
    const unavailable = { message, code: "service_unavailable", status: 503, retryable: true };
    expect(isRefusal(unavailable)).toBe(false);
    expect(propagationError(unavailable)).toBe("The network is busy. This may still go through. Check Activity before trying again.");
    for (const error of [
      { message, code: "internal_error" }, { message, code: "internal" }, { message, code: "future_fault" },
      { message, status: 500 }, { message, status: 504 },
      { message: JSON.stringify({ error: message, code: "invalid_blob" }), code: "internal" },
    ]) {
      expect(isRefusal(error)).toBe(false);
      expect(propagationError(error)).toBe(NO_CLEAR_ANSWER);
    }
  });
});
