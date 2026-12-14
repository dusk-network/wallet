import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { handleHostCommand } from "../wallet/hostKernel.js";

const hostKernel = await readFile("src/wallet/hostKernel.js", "utf8");

describe("background lock lifecycle conformance", () => {
  it("explicit lock and auto-lock both clear dApp-visible profiles", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/background/index.js"), "utf8");

    expect(source).toMatch(
      /async function lockWallet[\s\S]*?engineCall\("engine_lock"\)[\s\S]*?broadcastProfilesChangedAll/
    );
    const reasons = [];
    await handleHostCommand({ type: "DUSK_UI_LOCK" }, {
      lifecycle: { lifecycle: run => run(), lockWallet: reason => reasons.push(reason) },
    });
    expect(reasons).toEqual(["manual_lock"]);
    expect(source).toContain("unlockEngine, lockWallet, clearVault, resetNetwork");
    expect(source).toMatch(
      /if \(elapsed >= timeoutMs\) \{[\s\S]*?lockWallet\("auto_lock"\)/
    );
  });

  it("unlock publishes fresh dApp profile visibility only after engine unlock succeeds", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/background/index.js"), "utf8");

    expect(hostKernel).toMatch(/await unlockVault\(message.password\)[\s\S]*?await host.unlockEngine\([\s\S]*?await host.opened\(result, "unlock"\)/);
    expect(source).toMatch(/async opened\(result, reason\)[\s\S]*?broadcastProfilesChangedAll/);
  });

  it("keeps contacts to their wallet: a new one starts with none, unlock moves plain ones in, approvals read them unlocked", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/background/index.js"), "utf8");

    const kernel = await readFile(path.resolve(process.cwd(), "src/wallet/walletCommands.js"), "utf8");
    // Both hosts must enter the same creation and restore path under their lifecycle lock.
    for (const [file, lock] of [["src/background/index.js", "lifecycleLock"], ["src/wallet/localBus.js", "withLifecycleLock"]]) {
      const code = await readFile(path.resolve(process.cwd(), file), "utf8");
      expect(code).toContain("await handleHostCommand(message,");
      expect(code).toMatch(new RegExp(`lifecycle: \\{\\s+lifecycle: ${lock}`));
    }
    for (const type of ["DUSK_UI_CREATE_WALLET", "DUSK_UI_RESTORE_WALLET"]) {
      const locked = {};
      const lifecycle = { lifecycle: () => locked, install: () => { throw Error("outside lock"); } };
      expect(handleHostCommand({ type }, { lifecycle })).toBe(locked);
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
    expect(hostKernel).toMatch(/await host.unlockEngine\([\s\S]*?moveLegacyContacts\(engineContactsVault\(host.engineCall\)\)/);
    expect(source).toMatch(
      /entry\.kind === "send_tx" && status\.isUnlocked[\s\S]*?contactsStore\(engineContactsVault\(engineCall\)\)\.list\(\)/
    );
    // Nothing reads them in plain text any more.
    expect(source).not.toContain("listAddressBook");
  });
});
