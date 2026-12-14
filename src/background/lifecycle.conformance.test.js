import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("background lock lifecycle conformance", () => {
  it("explicit lock and auto-lock both clear dApp-visible profiles", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/background/index.js"), "utf8");

    expect(source).toMatch(
      /async function lockWallet[\s\S]*?engineCall\("engine_lock"\)[\s\S]*?broadcastProfilesChangedAll/
    );
    expect(source).toMatch(
      /message\?\.type === "DUSK_UI_LOCK"[\s\S]*?lockWallet\("manual_lock"\)/
    );
    expect(source).toMatch(
      /if \(elapsed >= timeoutMs\) \{[\s\S]*?lockWallet\("auto_lock"\)/
    );
  });

  it("unlock publishes fresh dApp profile visibility only after engine unlock succeeds", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/background/index.js"), "utf8");

    expect(source).toMatch(
      /message\?\.type === "DUSK_UI_UNLOCK"[\s\S]*?unlockVault\(password\)[\s\S]*?unlockEngine\(wallets, [\s\S]*?broadcastProfilesChangedAll/
    );
  });

  it("keeps contacts to their wallet: a new one starts with none, unlock moves plain ones in, approvals read them unlocked", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/background/index.js"), "utf8");

    const kernel = await readFile(path.resolve(process.cwd(), "src/wallet/walletCommands.js"), "utf8");
    // Both hosts must enter the same creation and restore path under their lifecycle lock.
    for (const [file, lock] of [["src/background/index.js", "withStorageLock(WALLET_LIFECYCLE_LOCK"], ["src/wallet/localBus.js", "withLifecycleLock("]]) {
      const code = await readFile(path.resolve(process.cwd(), file), "utf8");
      const branch = code.slice(code.indexOf('message?.type === "DUSK_UI_CREATE_WALLET"'), code.indexOf('message?.type === "DUSK_UI_SET_NODE_URL"'));
      expect(branch, file).toContain('message?.type === "DUSK_UI_RESTORE_WALLET"');
      expect(branch.indexOf(lock), file).toBeGreaterThan(-1);
      expect(branch.indexOf("await installWallet(message,"), file).toBeGreaterThan(branch.indexOf(lock));
    }
    expect(kernel).toMatch(
      /const reset = await finishPendingReset\(\);\s*pending = reset.pending;\s*if \(reset.keepContactsOf\) await keepOnlyContactsOf\(await host.walletIdOf\(phrase\)\);\s*else await clearContacts\(\);/
    );
    // A restore keeps its marker and the same contact owner until the new vault is committed.
    expect(kernel).toMatch(
      /let pending = restore;\s*if \(restore\) \{\s*const keepContactsOf = await host.walletIdOf\(phrase\);[\s\S]*?await beginReset\(\{ keepContactsOf \}\);\s*await clearAllPermissions\(\);\s*await clearWalletData\(\{ keepContactsOf \}\);\s*await host.clearVault\(\);/
    );
    expect(kernel).toMatch(/const wallet = await createVault\(mnemonic, password\);\s*if \(pending\) await endReset\(\)/);
    expect(kernel.indexOf("await endReset()")).toBeGreaterThan(kernel.indexOf("await createVault(mnemonic, password)"));
    expect(source).toMatch(
      /message\?\.type === "DUSK_UI_UNLOCK"[\s\S]*?unlockEngine\(wallets, [\s\S]*?moveLegacyContacts\(engineContactsVault\(engineCall\)\)/
    );
    expect(source).toMatch(
      /entry\.kind === "send_tx" && status\.isUnlocked[\s\S]*?contactsStore\(engineContactsVault\(engineCall\)\)\.list\(\)/
    );
    // Nothing reads them in plain text any more.
    expect(source).not.toContain("listAddressBook");
  });
});
