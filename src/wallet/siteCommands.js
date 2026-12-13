import { ERROR_CODES, rpcError } from "../shared/errors.js";
import { approveOrigin, clearPermissions, revokeOrigin, setConnectionLasts } from "../shared/permissions.js";
import { getSettings, normalizeSiteLasts, setSettings } from "../shared/settings.js";
import { forgetSiteRecord, noteSiteLasts } from "../shared/siteRecords.js";
import { assertScreenWallet } from "./uiCommands.js";

export const SITE_COMMANDS = new Set([
  "DUSK_UI_DISCONNECT_ORIGIN", "DUSK_UI_CLEAR_PERMISSIONS", "DUSK_UI_SET_ORIGIN_ACCOUNT",
  "DUSK_UI_FORGET_SITE_RECORD", "DUSK_UI_SET_SITE_LASTS", "DUSK_UI_SET_NEW_SITE_LASTS",
]);

// Changing a grant requires the open wallet. Disconnecting an existing
// grant is also allowed while locked, for the wallets shown in Settings.
export async function handleSiteCommand(message, host) {
  const { type } = message;
  const origin = String(message.origin ?? "").trim();
  const siteWallet = String(message.siteWallet ?? "");
  if (type === "DUSK_UI_FORGET_SITE_RECORD") {
    await forgetSiteRecord(siteWallet, origin);
    return { ok: true };
  }
  if (type === "DUSK_UI_SET_NEW_SITE_LASTS") {
    await host.ownerWrite(() => setSettings({ newSiteLastsMs: normalizeSiteLasts(message.lastsMs) }));
  } else if (type === "DUSK_UI_SET_SITE_LASTS") {
    const owner = siteWallet || await host.siteWalletId();
    const lastsMs = normalizeSiteLasts(message.lastsMs);
    const kept = await host.lifecycle(() => setConnectionLasts(origin, owner, lastsMs));
    if (!kept) throw new Error("That site isn't connected any more.");
    await noteSiteLasts(owner, origin, lastsMs);
  } else if (type === "DUSK_UI_SET_ORIGIN_ACCOUNT") {
    if (!origin) throw rpcError(ERROR_CODES.INVALID_PARAMS, "origin is required");
    const index = Number(message.accountIndex);
    if (!Number.isFinite(index) || index < 0) throw rpcError(ERROR_CODES.INVALID_PARAMS, "accountIndex must be a non-negative number");
    const settings = await getSettings();
    const accountIndex = Math.min(Math.floor(index), Math.max(0, Number(settings?.accountCount ?? 1) - 1));
    await host.ownerWrite(async () => {
      const status = await host.getEngineStatusStrict();
      if (!status.isUnlocked) throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");
      assertScreenWallet(message, status);
      const account = Array.isArray(status.accounts) ? status.accounts[accountIndex] : "";
      if (!account) throw rpcError(ERROR_CODES.INVALID_PARAMS, "Account is not available");
      const approve = host.approve ?? approveOrigin;
      await approve(origin, {
        profileId: `account:${accountIndex}:${account}`, accountIndex,
        grants: { publicAccount: true, shieldedReceiveAddress: false },
      }, String(status.accounts[0] ?? ""));
    });
  } else if (type === "DUSK_UI_CLEAR_PERMISSIONS" || type === "DUSK_UI_DISCONNECT_ORIGIN") {
    if (type === "DUSK_UI_DISCONNECT_ORIGIN" && !origin) throw rpcError(ERROR_CODES.INVALID_PARAMS, "origin is required");
    await host.lifecycle(async () => {
      const status = await host.getEngineStatus();
      assertScreenWallet(message, status);
      const open = await host.siteWalletId(status);
      if (type === "DUSK_UI_CLEAR_PERMISSIONS") {
        const listed = Array.isArray(message.siteWallets) ? message.siteWallets.map(String).filter(Boolean) : [];
        const wallets = listed.length ? listed : [open];
        host.beforeClear?.({ wallets, open });
        for (const owner of wallets) await clearPermissions(owner);
      } else if (host.disconnect) {
        await host.disconnect(origin, open);
      } else {
        await revokeOrigin(origin, siteWallet || open);
      }
    });
  } else {
    throw rpcError(ERROR_CODES.METHOD_NOT_FOUND, "Unknown site command");
  }
  host.changed?.();
  return { ok: true };
}
