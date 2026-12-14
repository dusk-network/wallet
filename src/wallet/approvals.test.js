import { afterEach, expect, it, vi } from "vitest";
import { memoryStorage } from "../shared/fixtures/memoryStorage.js";
import { answerApproval, approvalQueue, approvalRecord } from "./approvals.js";

afterEach(() => vi.unstubAllGlobals());

it("does not approve twice or answer a replacement while a password check is in flight", async () => {
  const queue = approvalQueue();
  const gate = Promise.withResolvers();
  const beforeApprove = vi.fn(() => gate.promise);
  const first = queue.wait("id", { beforeApprove }, () => {});
  const entry = queue.current();
  const approve = () => queue.approve(entry, { decision: "approve" }, answerApproval);
  const checking = approve();
  const unknown = { ok: false, error: "Unknown request" };
  await expect(approve()).resolves.toEqual(unknown);
  expect(beforeApprove).toHaveBeenCalledOnce();
  expect(queue.take(entry)).toBe(true);
  answerApproval(entry, { decision: "reject" });
  await expect(first).rejects.toMatchObject({ code: 4001 });
  const next = queue.wait("id", {}, () => {});
  gate.resolve();
  await expect(checking).resolves.toEqual(unknown);
  const replacement = queue.current();
  await queue.approve(replacement, { decision: "approve", approvedParams: false }, answerApproval);
  await expect(next).resolves.toBe(false);
});

it.each([true, false])("only returns a web approval still current after balance lookup (current: %s)", async current => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("fetch", async () => new Response('{"chain_id":2}'));
  const readBalance = vi.fn(async () => ({ value: 9n }));
  const result = await approvalRecord(
    { rid: "id", kind: "send_tx", params: { privacy: "shielded" } },
    { nodeUrl: "https://testnet.nodes.dusk.network" }, { isUnlocked: true }, null,
    { optional: true, current: () => current, readBalance },
  );
  expect(readBalance).toHaveBeenCalledWith(true, 0);
  if (!current) expect(result).toBeNull();
  else expect(result).toMatchObject({ rid: "id", payBalance: "9", selectedAccountIndex: 0, sendPassword: null });
});
