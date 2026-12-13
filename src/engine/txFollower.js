import { waitTxExecuted, waitTxRemoved } from "../shared/walletEngine.js";
import { executionBlockHeight, executionEventError, executionEventOk, waitForTxExecution } from "../shared/txExecution.js";

// A removal can be followed by execution. Keep listening, even if delivering
// the removal to the host fails. Losing a watcher never proves non-delivery.
export async function followTransaction(hash, epoch, deliver) {
  const emit = async (event) => {
    try {
      await deliver({ hash, epoch, ...event });
    } catch {
      // Storage and the extension message port are best-effort.
    }
  };
  const timeoutMs = 180_000;
  try {
    const removed = waitTxRemoved(hash, { timeoutMs }).catch(error => {
      if (/removed watcher not available/i.test(String(error?.message ?? error))) return new Promise(() => {});
      throw error;
    });
    const event = await waitForTxExecution(waitTxExecuted(hash, { timeoutMs }), removed, value =>
      emit({ type: "DUSK_TX_REMOVED", reason: executionEventError(value) || "removed" })
    );
    const ok = executionEventOk(event);
    await emit({
      type: "DUSK_TX_EXECUTED", ok, error: ok ? "" : executionEventError(event),
      blockHeight: executionBlockHeight(event),
    });
    return true;
  } catch (error) {
    await emit({
      type: "DUSK_TX_UNKNOWN",
      reason: /timed out/i.test(String(error?.message ?? error)) ? "watcher_timeout" : "watcher_unavailable",
    });
    return false;
  }
}
