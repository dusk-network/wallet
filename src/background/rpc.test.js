import { describe, expect, it, vi, beforeEach } from "vitest";

import { sha256Hex } from "../shared/bytes.js";
import { ERROR_CODES } from "../shared/errors.js";
import { DAPP_RPC_METHODS } from "../shared/providerSurface.js";
import { hashTypedDataHex } from "@dusk/typed-data";

const PUBLIC_ACCOUNT =
  "M8vMuVUZZrHCW3LBFKEctWFJerYmT2HghQNuGHKrgV6BQqgkYK1A4FZLX3Nm9Rri63RZwL4gQCMhLyJRJQE5MQouqqu77Dr1rQnHqk1W7zAf4WKZqr6MgdxzkxFwFjo8ZM";
const SHIELDED_ADDRESS =
  "2Ana1pUpv2ZbMVkwF5FXapYeBEjdxDatLn7nvJkhgTSXbs59SyZSx866bXirPgj8QQVB57uxHJBG1YFvkRbFj4T";

// The wallet a prompt is for, as rpc.js binds it (pending.js): the one
// unlocked as the site asks.
const SHOWN = { walletId: "acct0" };
// What a site's send must pass as its window approves it: the password, above the amount chosen.
const SENDS = expect.objectContaining({ beforeApprove: expect.any(Function) });
// A prompt's window that showed the wallet unlocked now, as one asked while
// locked binds it (bindPendingWallet).
const showsWallet = (shown) => {
  if (shown && !shown.walletId) shown.walletId = String(engineStatus.accounts?.[0] ?? "");
};

// ---------------------------------------------------------------------------
// Shared mutable state for mocks
// ---------------------------------------------------------------------------

let vaultValue = null;
let perms = {};
let settings = {
  nodeUrl: "https://testnet.nodes.dusk.network",
  proverUrl: "https://testnet.provers.dusk.network",
  archiverUrl: "https://testnet.nodes.dusk.network",
};
let engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };
// The node's gas price stats (dusk_getCachedGasPrice).
let gasPriceStats = { average: "1", max: "1", median: "1", min: "1" };
// The .dusk name checks kept in verifiedNames.js.
let verifiedNames = {};

const loadVault = vi.fn(async () => vaultValue);

const approveOrigin = vi.fn(async (origin, grant = {}) => {
  const accountIndex = Number(grant.accountIndex) || 0;
  const profileId = grant.profileId || `account:${accountIndex}:acct${accountIndex}`;
  const prev = perms[origin] ?? null;
  const sameProfile = prev?.profileId === profileId;
  const requestedShielded = Boolean(grant.grants?.shieldedReceiveAddress);
  const previousShielded = Boolean(prev?.grants?.shieldedReceiveAddress);
  perms[origin] = {
    profileId,
    accountIndex,
    grants: {
      publicAccount: true,
      shieldedReceiveAddress: sameProfile ? previousShielded || requestedShielded : requestedShielded,
    },
    connectedAt: prev?.connectedAt ?? 123,
    updatedAt: 456,
  };
  return perms[origin];
});

const getPermissionForOrigin = vi.fn(async (origin) => {
  const permission = perms[origin];
  if (!permission) return null;
  const accountIndex = Number(permission.accountIndex) || 0;
  return {
    profileId: `account:${accountIndex}:acct${accountIndex}`,
    updatedAt: 1,
    ...permission,
  };
});
const revokeOriginEverywhere = vi.fn(async (origin) => {
  delete perms[origin];
});

const getSettings = vi.fn(async () => settings);
const setSettings = vi.fn(async (patch) => {
  settings = { ...settings, ...(patch ?? {}) };
  return settings;
});

const engineCall = vi.fn(async (method, params) => {
  if (method === "dusk_getCachedGasPrice") {
    return gasPriceStats;
  }
  if (method === "dusk_getPublicBalance") {
    return { nonce: "0", value: "0", __params: params };
  }
  if (method === "dusk_sendTransaction") {
    const nullifiers = params?.privacy === "shielded" ? ["aa"] : undefined;
    return { hash: "0xhash", nonce: "5", nullifiers, __params: params };
  }
  if (method === "dusk_signMessage") {
    return { ok: true, __params: params };
  }
  if (method === "dusk_signAuth") {
    return { ok: true, __params: params };
  }
  if (method === "engine_checkNames") {
    return true;
  }
  if (method === "dusk_signTypedData") {
    return {
      account: PUBLIC_ACCOUNT,
      publicKeyHex: `0X${"AB".repeat(96)}`,
      signature: `0X${"CD".repeat(48)}`,
      __params: params,
    };
  }
  throw new Error(`Unexpected engineCall(${method}) in test`);
});

const ensureEngineConfigured = vi.fn(async () => true);
const getEngineStatus = vi.fn(async () => engineStatus);
const getEngineStatusStrict = vi.fn(async () => engineStatus);
const invalidateEngineConfig = vi.fn(() => {});

const requestUserApproval = vi.fn(async () => null);
const notifyTxSubmitted = vi.fn(async () => true);
const putTxMeta = vi.fn(async () => {});
const broadcastChainChangedAll = vi.fn(async () => {});
const watchToken = vi.fn(async () => true);
const watchNft = vi.fn(async () => true);
const normalizeContractId = vi.fn((value) => {
  const s = String(value ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(s)) throw new Error("invalid contractId");
  return s.toLowerCase();
});

const tabsCreate = vi.fn(async () => ({ id: 1 }));
const runtimeGetURL = vi.fn((path) => `chrome-extension://test/${String(path ?? "")}`);
const getExtensionApi = vi.fn(() => ({
  runtime: {
    getManifest: () => ({ version: "9.9.9" }),
  },
}));

vi.mock("../shared/vault.js", () => ({ loadVault }));
vi.mock("../shared/permissions.js", async (importOriginal) => ({
  ...(await importOriginal()),
  approveOrigin,
  getPermissionForOrigin,
  revokeOriginEverywhere,
}));
vi.mock("../shared/settings.js", () => ({ getSettings, setSettings }));
// A custom node's chain ID, as networkStatus.js reads it: Testnet's here, and nothing asked of the network.
const readChainId = vi.fn(async () => 2);
vi.mock("../shared/networkStatus.js", async (importOriginal) => ({ ...(await importOriginal()), readChainId }));
vi.mock("./engineHost.js", () => ({
  engineCall,
  ensureEngineConfigured,
  getEngineStatus,
  getEngineStatusStrict,
  invalidateEngineConfig,
}));
// What came of each approved send's hand-over, for its approval kept open in a tab.
const sendOutcome = vi.hoisted(() => vi.fn());
vi.mock("./pending.js", () => ({
  cancelPendingApprovals: vi.fn(),
  requestUserApproval,
  sendOutcome,
}));
vi.mock("./txNotify.js", () => ({ notifyTxSubmitted }));
// The transaction store's reset count when a send begins.
vi.mock("../shared/txStore.js", () => ({ putTxMeta, getTxEpoch: async () => 7 }));
vi.mock("../shared/assetsStore.js", () => ({
  normalizeContractId,
  watchToken,
  watchNft,
}));
vi.mock("./dappEvents.js", () => ({ broadcastChainChangedAll }));
vi.mock("../shared/verifiedNames.js", async (importOriginal) => ({
  ...(await importOriginal()),
  readVerifiedNames: vi.fn(async () => verifiedNames),
}));
vi.mock("../platform/extensionApi.js", () => ({
  getExtensionApi,
  runtimeGetURL,
  tabsCreate,
  // No wallet tab open: a request link opens one.
  tabsQuery: async () => [],
  tabsUpdate: async () => ({}),
}));

describe("background rpc handler", () => {
  beforeEach(() => {
    perms = {};
    vaultValue = null;
    settings = {
      nodeUrl: "https://testnet.nodes.dusk.network",
      proverUrl: "https://testnet.provers.dusk.network",
      archiverUrl: "https://testnet.nodes.dusk.network",
    };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };
    gasPriceStats = { average: "1", max: "1", median: "1", min: "1" };
    verifiedNames = {};

    vi.clearAllMocks();
  });

  it("dusk_getCapabilities is public, and says the wallet's version and network only to a connected site", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const ask = (method) => handleRpc("https://dapp.example", { method });

    // Before it connects: what the wallet can do, and nothing of it or its network (E09).
    const before = await ask("dusk_getCapabilities");
    expect(before.provider).toBe("dusk-wallet");
    expect(Array.isArray(before.methods)).toBe(true);
    expect(before.features).toMatchObject({ shieldedRead: false, signMessage: true, signAuth: true });
    expect(["walletVersion", "chainId", "nodeUrl", "networkName"].filter((key) => key in before)).toEqual([]);
    await expect(ask("dusk_chainId")).resolves.toBeNull();

    perms["https://dapp.example"] = { accountIndex: 0, grants: { publicAccount: true } };
    const after = await ask("dusk_getCapabilities");
    expect([after.walletVersion, after.chainId, after.nodeUrl, after.networkName]).toEqual(["9.9.9", "dusk:2", "https://testnet.nodes.dusk.network", "Testnet"]);
    await expect(ask("dusk_chainId")).resolves.toBe("dusk:2");
  });

  it("dusk_openPaymentLink opens Send with a web wallet's own request link, needing no connection, on a press", async () => {
    // N21: Sofia's "Open in the Dusk extension" on the web wallet's page.
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    vaultValue = { v: 1 };
    const link = "https://apps.testnet.dusk.network/wallet/dashboard/send?to=26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927&amount=1&network=testnet";
    const handOver = (context) => handleRpc("https://apps.testnet.dusk.network", { method: "dusk_openPaymentLink", params: { link } }, context);

    await expect(handOver({ pressed: true })).resolves.toBe(true);
    expect(tabsCreate).toHaveBeenLastCalledWith({ url: expect.stringContaining(`full.html?route=send&link=${encodeURIComponent(link)}`) });
    expect(getPermissionForOrigin).not.toHaveBeenCalledWith("https://apps.testnet.dusk.network", expect.anything());
    await expect(handOver({ pressed: false })).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
    // Listed for a page to find before it offers it.
    expect((await handleRpc("https://apps.testnet.dusk.network", { method: "dusk_getCapabilities" })).methods).toContain("dusk_openPaymentLink");
  });

  it.each([
    ["HTTPS", "https://dapp.example"],
    ["localhost HTTP", "http://localhost:5173"],
    ["127.0.0.1 HTTP", "http://127.0.0.1:5173"],
    ["IPv6 localhost HTTP", "http://[::1]:5173"],
  ])("accepts dApp RPC from %s origins", async (_label, origin) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    await expect(
      handleRpc(origin, { method: "dusk_getCapabilities" })
    ).resolves.toMatchObject({ provider: "dusk-wallet" });
  });

  it.each([
    ["non-local HTTP", "http://dapp.example"],
    ["private LAN HTTP", "http://192.168.1.10:5173"],
    ["extension origin", "chrome-extension://abc/page.html"],
    ["missing origin", ""],
  ])("rejects dApp RPC from %s before permission lookup", async (_label, origin) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    await expect(
      handleRpc(origin, { method: "dusk_requestProfiles" })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(getPermissionForOrigin).not.toHaveBeenCalled();
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it("rejects dusk_signBlsDigest with METHOD_NOT_FOUND even from a connected origin", async () => {
    // dusk_signBlsDigest is a raw-digest signing oracle: it must never be
    // reachable, whether or not the dApp is connected/permitted.
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signBlsDigest", params: {} })
    ).rejects.toMatchObject({ code: ERROR_CODES.METHOD_NOT_FOUND });
  });

  it("rejects an invented method name with METHOD_NOT_FOUND", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_notARealMethod", params: {} })
    ).rejects.toMatchObject({ code: ERROR_CODES.METHOD_NOT_FOUND });
  });

  it("rejects unknown methods before any permission lookup or user approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signBlsDigest", params: {} })
    ).rejects.toMatchObject({ code: ERROR_CODES.METHOD_NOT_FOUND });

    // An unknown method must cost nothing: no permission lookup, no approval prompt.
    expect(getPermissionForOrigin).not.toHaveBeenCalled();
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it("keeps tombstoned methods explaining themselves instead of reporting METHOD_NOT_FOUND", async () => {
    // dusk_getAddresses is deliberately refused so dApps cannot enumerate shielded
    // addresses. The allowlist must not flatten that into "Unknown method": the
    // method is known, it is declined, and the caller should be told which.
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_getAddresses", params: {} })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNSUPPORTED });
  });

  it("never rejects a canonical DAPP_RPC_METHODS entry with METHOD_NOT_FOUND", async () => {
    // Guards against a typo in the allowlist silently disabling a real method.
    // Other failures (missing permission, locked wallet, invalid params, ...)
    // are expected and fine here -- only METHOD_NOT_FOUND is disallowed.
    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = {
      isUnlocked: true,
      accounts: ["acct0", "acct1"],
      addresses: ["addr0", "addr1"],
      selectedAccountIndex: 0,
    };

    for (const method of DAPP_RPC_METHODS) {
      vi.resetModules();
      const { handleRpc } = await import("./rpc.js");
      try {
        await handleRpc("https://dapp.example", { method, params: {} });
      } catch (err) {
        expect(err?.code).not.toBe(ERROR_CODES.METHOD_NOT_FOUND);
      }
    }
  });

  it("dusk_requestProfiles rejects when no vault exists (opens onboarding)", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = null;

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_requestProfiles" })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(tabsCreate).toHaveBeenCalled();
    expect(runtimeGetURL).toHaveBeenCalledWith("full.html");
  });

  it("dusk_requestProfiles does not grant permission if wallet stays locked", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 0 });
    engineStatus = { isUnlocked: false, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_requestProfiles" })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(approveOrigin).not.toHaveBeenCalled();
  });

  it("does not commit a connection grant during a wallet lifecycle mutation", async () => {
    vi.resetModules();
    const [{ handleRpc }, { WALLET_LIFECYCLE_LOCK, withStorageLock }] = await Promise.all([
      import("./rpc.js"),
      import("../shared/storageLock.js"),
    ]);

    vaultValue = { v: 1 };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 0 });
    let releaseLifecycle;
    let lifecycleStarted;
    const started = new Promise((resolve) => { lifecycleStarted = resolve; });
    const lifecycle = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
      lifecycleStarted();
      await new Promise((resolve) => { releaseLifecycle = resolve; });
    });
    await started;

    const request = handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(approveOrigin).not.toHaveBeenCalled();

    engineStatus = { isUnlocked: false, accounts: [], addresses: [], selectedAccountIndex: 0 };
    releaseLifecycle();
    await lifecycle;
    await expect(request).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
    expect(approveOrigin).not.toHaveBeenCalled();
  });

  it("connected-but-locked dApps can request profiles to trigger unlock and reconnect UX", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = {
      profileId: "account:0:acct0",
      accountIndex: 0,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    engineStatus = {
      isUnlocked: false,
      accounts: ["acct0"],
      addresses: ["addr0"],
      selectedAccountIndex: 0,
    };
    requestUserApproval.mockImplementationOnce(async (_kind, _origin, _params, shown) => {
      engineStatus = {
        isUnlocked: true,
        accounts: ["acct0"],
        addresses: ["addr0"],
        selectedAccountIndex: 0,
      };
      showsWallet(shown);
      return { accountIndex: 0 };
    });

    const profiles = await handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "connect",
      "https://dapp.example",
      expect.objectContaining({
        requestedProfiles: true,
        currentProfileId: "account:0:acct0",
        currentAccountIndex: 0,
      }),
      SHOWN
    );
    expect(profiles).toEqual([{ profileId: "account:0:acct0", account: "acct0" }]);
  });

  it("dusk_requestProfiles stores a profile-scoped public-account grant", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 });
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };

    const profiles = await handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });
    expect(profiles).toEqual([{ profileId: "account:1:acct1", account: "acct1" }]);
    expect(perms["https://dapp.example"]).toMatchObject({
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
    });
  });

  it("dusk_requestProfiles can grant a shielded receive address in one prompt", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 });
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };

    const profiles = await handleRpc("https://dapp.example", {
      method: "dusk_requestProfiles",
      params: { shieldedReceiveAddress: true, reason: "payment_request" },
    });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "connect",
      "https://dapp.example",
      expect.objectContaining({
        requestedProfiles: true,
        shieldedReceiveAddress: true,
        effectiveShieldedReceiveAddress: true,
        reason: "payment_request",
      }),
      SHOWN
    );
    expect(profiles).toEqual([{ profileId: "account:1:acct1", account: "acct1", shieldedAddress: "addr1" }]);
  });

  it("dusk_profiles returns [] when not connected or locked", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    expect(await handleRpc("https://dapp.example", { method: "dusk_profiles" })).toEqual([]);

    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: true },
      connectedAt: 1,
      updatedAt: 1,
    };
    engineStatus = { isUnlocked: false, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };
    expect(await handleRpc("https://dapp.example", { method: "dusk_profiles" })).toEqual([]);
  });

  it("dusk_profiles returns only approved fields", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };
    expect(await handleRpc("https://dapp.example", { method: "dusk_profiles" })).toEqual([
      { profileId: "account:1:acct1", account: "acct1" },
    ]);

    perms["https://dapp.example"].grants.shieldedReceiveAddress = true;
    expect(await handleRpc("https://dapp.example", { method: "dusk_profiles" })).toEqual([
      { profileId: "account:1:acct1", account: "acct1", shieldedAddress: "addr1" },
    ]);
  });

  it("dusk_profiles gives the profile its .dusk name checked lately on the wallet's network", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    const at = Date.now();
    verifiedNames = {
      testnet: { acct0: { name: "zero.dusk", at }, acct1: { name: "one.dusk", at } },
      mainnet: { acct1: { name: "main.dusk", at } },
    };
    const profiles = () => handleRpc("https://dapp.example", { method: "dusk_profiles" });

    expect(await profiles()).toEqual([{ profileId: "account:1:acct1", account: "acct1", name: "one.dusk" }]);
    settings = { ...settings, nodeUrl: "https://nodes.dusk.network" };
    expect(await profiles()).toEqual([{ profileId: "account:1:acct1", account: "acct1", name: "main.dusk" }]);
    settings = { ...settings, nodeUrl: "https://devnet.nodes.dusk.network" };
    expect(await profiles()).toEqual([{ profileId: "account:1:acct1", account: "acct1" }]);
    // Names checked under a minute ago aren't checked again.
    expect(engineCall).not.toHaveBeenCalledWith("engine_checkNames", expect.anything());

    // An unconnected site gets no profile and starts no check.
    verifiedNames = {};
    settings = { ...settings, nodeUrl: "https://testnet.nodes.dusk.network" };
    expect(await handleRpc("https://other.example", { method: "dusk_profiles" })).toEqual([]);
    expect(engineCall).not.toHaveBeenCalledWith("engine_checkNames", expect.anything());
  });

  it("dusk_profiles leaves out a name checked ten minutes ago and has it checked again without waiting", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: true },
      connectedAt: 1,
      updatedAt: 1,
    };
    verifiedNames = { testnet: { acct1: { name: "one.dusk", at: Date.now() - 10 * 60_000 } } };
    // The check never answers; the site's request doesn't wait for it.
    const answer = engineCall.getMockImplementation();
    engineCall.mockImplementation((method, p) =>
      method === "engine_checkNames" ? new Promise(() => {}) : answer(method, p)
    );
    try {
      await expect(handleRpc("https://dapp.example", { method: "dusk_profiles" })).resolves.toEqual([
        { profileId: "account:1:acct1", account: "acct1", shieldedAddress: "addr1" },
      ]);
    } finally {
      engineCall.mockImplementation(answer);
    }
    // Only the connected profile's name is checked.
    expect(engineCall).toHaveBeenCalledWith("engine_checkNames", {
      nodeUrl: "https://testnet.nodes.dusk.network",
      accounts: ["acct1"],
    });
  });

  it.each([
    [
      "the wallet moves network",
      () => (settings = { ...settings, nodeUrl: "https://nodes.dusk.network" }),
      [{ profileId: "account:1:acct1", account: "acct1", name: "main.dusk" }],
    ],
    ["the wallet locks", () => (engineStatus = { ...engineStatus, isUnlocked: false }), []],
    ["the site's grant is revoked", () => delete perms["https://dapp.example"], []],
  ])("dusk_profiles reads the profile again when %s meanwhile", async (_, change, expected) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const { profileVisibilityChanged } = await import("./siteNames.js");
    const { readVerifiedNames } = await import("../shared/verifiedNames.js");

    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    const at = Date.now();
    verifiedNames = { testnet: { acct1: { name: "one.dusk", at } }, mainnet: { acct1: { name: "main.dusk", at } } };

    // The wallet changes while the Testnet names are read, and sites hear of
    // it (dappEvents.js).
    const held = {};
    readVerifiedNames.mockImplementationOnce(
      () => new Promise((resolve) => (held.release = () => resolve(verifiedNames)))
    );
    const profiles = handleRpc("https://dapp.example", { method: "dusk_profiles" });
    await vi.waitFor(() => expect(held.release).toBeTypeOf("function"));
    change();
    profileVisibilityChanged();
    held.release();

    await expect(profiles).resolves.toEqual(expected);
  });

  it("dusk_requestProfiles answers with no profile when the wallet locks after the approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const { profileVisibilityChanged } = await import("./siteNames.js");
    const { readVerifiedNames } = await import("../shared/verifiedNames.js");

    vaultValue = { v: 1 };
    verifiedNames = { testnet: { acct1: { name: "one.dusk", at: Date.now() } } };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 });
    const held = {};
    readVerifiedNames.mockImplementationOnce(
      () => new Promise((resolve) => (held.release = () => resolve(verifiedNames)))
    );
    const profiles = handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });
    await vi.waitFor(() => expect(held.release).toBeTypeOf("function"));
    engineStatus = { ...engineStatus, isUnlocked: false };
    profileVisibilityChanged();
    held.release();

    await expect(profiles).resolves.toEqual([]);
    expect(perms["https://dapp.example"]).toMatchObject({ profileId: "account:1:acct1" });
  });

  it.each(["dusk_profiles", "dusk_requestProfiles"])(
    "%s answers without a name removed while it read the names",
    async (method) => {
      vi.resetModules();
      const { handleRpc } = await import("./rpc.js");
      const { readVerifiedNames } = await import("../shared/verifiedNames.js");
      // The background, which hears of each name check (dappEvents.js).
      const { handleVerifiedNamesDiff } = await vi.importActual("./dappEvents.js");

      vaultValue = { v: 1 };
      if (method === "dusk_requestProfiles") requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 });
      perms["https://dapp.example"] = {
        profileId: "account:1:acct1",
        accountIndex: 1,
        grants: { publicAccount: true, shieldedReceiveAddress: false },
        connectedAt: 1,
        updatedAt: 1,
      };
      const named = { testnet: { acct1: { name: "one.dusk", at: Date.now() } } };
      verifiedNames = named;

      // The answer has read the name when a check removes it.
      const held = {};
      readVerifiedNames.mockImplementationOnce(
        () => new Promise((resolve) => (held.release = () => resolve(named)))
      );
      const profiles = handleRpc("https://dapp.example", { method });
      await vi.waitFor(() => expect(held.release).toBeTypeOf("function"));
      verifiedNames = { testnet: { acct1: { name: null, at: Date.now() } } };
      await handleVerifiedNamesDiff(named, verifiedNames);
      held.release();

      await expect(profiles).resolves.toEqual([{ profileId: "account:1:acct1", account: "acct1" }]);
    }
  );

  it("dusk_requestProfiles gives the profile picked in the approval its name, dusk_requestShieldedAddress none", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    const at = Date.now();
    verifiedNames = { testnet: { acct0: { name: "zero.dusk", at }, acct1: { name: "one.dusk", at } } };
    // The user picks profile 2 in both approvals.
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 }).mockResolvedValueOnce({ accountIndex: 1 });
    const profiles = await handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });
    const shielded = await handleRpc("https://dapp.example", { method: "dusk_requestShieldedAddress" });

    expect(profiles).toEqual([{ profileId: "account:1:acct1", account: "acct1", name: "one.dusk" }]);
    expect(shielded).toEqual({
      address: "addr1",
      account: "acct1",
      profileId: "account:1:acct1",
      chainId: "dusk:2",
    });
  });

  it("keeps permissions and disconnect scoped to the requesting origin", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://a.example"] = {
      profileId: "account:0:acct0",
      accountIndex: 0,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    perms["https://b.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: true },
      connectedAt: 1,
      updatedAt: 1,
    };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };

    expect(await handleRpc("https://a.example", { method: "dusk_profiles" })).toEqual([
      { profileId: "account:0:acct0", account: "acct0" },
    ]);
    expect(await handleRpc("https://b.example", { method: "dusk_profiles" })).toEqual([
      { profileId: "account:1:acct1", account: "acct1", shieldedAddress: "addr1" },
    ]);
    expect(await handleRpc("https://untrusted.example", { method: "dusk_profiles" })).toEqual([]);

    await expect(handleRpc("https://a.example", { method: "dusk_disconnect" })).resolves.toBe(true);

    expect(perms["https://a.example"]).toBeUndefined();
    expect(perms["https://b.example"]).toBeTruthy();
    expect(await handleRpc("https://b.example", { method: "dusk_profiles" })).toEqual([
      { profileId: "account:1:acct1", account: "acct1", shieldedAddress: "addr1" },
    ]);
  });

  it("dusk_requestShieldedAddress upgrades and returns the connected profile address", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 });
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_requestShieldedAddress" })
    ).resolves.toEqual({
      address: "addr1",
      account: "acct1",
      profileId: "account:1:acct1",
      chainId: "dusk:2",
    });
    expect(perms["https://dapp.example"].grants.shieldedReceiveAddress).toBe(true);
  });

  it("reconnecting the same profile preserves shielded grant and prompts with effective disclosure", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: true },
      connectedAt: 1,
      updatedAt: 1,
    };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 1 });
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 1 };

    const profiles = await handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "connect",
      "https://dapp.example",
      expect.objectContaining({
        shieldedReceiveAddress: false,
        effectiveShieldedReceiveAddress: true,
      }),
      SHOWN
    );
    expect(profiles).toEqual([{ profileId: "account:1:acct1", account: "acct1", shieldedAddress: "addr1" }]);
  });

  it("reconnecting a different profile does not carry shielded grant unless requested", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: true },
      connectedAt: 1,
      updatedAt: 1,
    };
    requestUserApproval.mockResolvedValueOnce({ accountIndex: 0 });
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"], addresses: ["addr0", "addr1"], selectedAccountIndex: 0 };

    const profiles = await handleRpc("https://dapp.example", { method: "dusk_requestProfiles" });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "connect",
      "https://dapp.example",
      expect.objectContaining({
        shieldedReceiveAddress: false,
        effectiveShieldedReceiveAddress: false,
      }),
      SHOWN
    );
    expect(profiles).toEqual([{ profileId: "account:0:acct0", account: "acct0" }]);
    expect(perms["https://dapp.example"].grants.shieldedReceiveAddress).toBe(false);
  });

  it("does not expose profiles through a stale permission", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    perms["https://dapp.example"] = {
      profileId: "account:0:another-wallet",
      accountIndex: 0,
      updatedAt: 1,
    };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_profiles" })
    ).resolves.toEqual([]);
  });

  it("dusk_getPublicBalance passes the permitted profileIndex to the engine", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 1, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };

    const res = await handleRpc("https://dapp.example", { method: "dusk_getPublicBalance" });
    expect(res.__params).toMatchObject({
      profileIndex: 1,
      _approvalContext: { account: "acct1", walletId: "acct0" },
    });
  });

  // Marek's: asked for Profile 2's account, the site got Profile 1's balance, to label as Profile 2's.
  it("dusk_getPublicBalance answers for the connected profile alone, and refuses any other account or profile", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
    const ask = (params) => handleRpc("https://dapp.example", { method: "dusk_getPublicBalance", params });

    for (const params of [{ account: "acct1" }, ["acct1"], "acct1", { profileId: "account:1:acct1" }, { account: "acct0", profileId: "account:1:acct1" }]) {
      engineCall.mockClear();
      await expect(ask(params), JSON.stringify(params)).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
      expect(engineCall).not.toHaveBeenCalledWith("dusk_getPublicBalance", expect.anything());
    }
    for (const params of [undefined, {}, [], { account: "acct0" }, ["acct0"], { profileId: "account:0:acct0" }]) {
      await expect(ask(params), JSON.stringify(params)).resolves.toMatchObject({ __params: { profileIndex: 0, _approvalContext: { account: "acct0" } } });
    }
  });

  // Marek's: {address: <Profile 2>}, {accountId: …}, {to: …} and six more forms got the connected profile's balance,
  // as only `account` and `profileId` were read.
  it("dusk_getPublicBalance refuses what it doesn't take, under any key, whatever it holds", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
    const ask = (params) => handleRpc("https://dapp.example", { method: "dusk_getPublicBalance", params });
    const forms = [
      { address: "acct1" },
      { address: "nonsense" },
      { accountId: "acct1" },
      { to: "acct1" },
      { publicKey: "acct1" },
      { Account: "acct1" },
      { profileId: "account:0:acct0", address: "acct1" },
      { account: "acct0", extra: true },
      JSON.parse('{"__proto__": "acct1"}'),
      { account: ["acct1"] },
      { account: { value: "acct1" } },
      ["acct0", "acct1"],
      [["acct1"]],
      [{ address: "acct1" }],
      42,
      true,
    ];
    for (const params of forms) {
      engineCall.mockClear();
      await expect(ask(params), JSON.stringify(params)).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
      expect(engineCall).not.toHaveBeenCalledWith("dusk_getPublicBalance", expect.anything());
    }
  });

  // Marek's, on Firefox for Android: JSON.parse('[{"__proto__":{"account":…}}]') still got the connected profile's
  // balance, where every other shape it doesn't take is refused: the object came with the account on its prototype.
  it("dusk_getPublicBalance reads only what a request holds itself, and refuses one with anything on a prototype", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
    const ask = (params) => handleRpc("https://dapp.example", { method: "dusk_getPublicBalance", params });
    const onProto = (fields) => Object.create(fields);
    for (const params of [
      [onProto({ account: "acct0" })],
      [onProto({ account: "acct1" })],
      onProto({ account: "acct0" }),
      onProto({ profileId: "account:0:acct0" }),
      JSON.parse('[{"__proto__":{"account":"acct0"}}]'),
      JSON.parse('{"__proto__":{"account":"acct1"}}'),
      Object.setPrototypeOf(["acct0"], Object.create(Array.prototype)),
      [Object.assign(onProto({ account: "acct1" }), { profileId: "account:0:acct0" })],
    ]) {
      engineCall.mockClear();
      await expect(ask(params)).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
      expect(engineCall).not.toHaveBeenCalledWith("dusk_getPublicBalance", expect.anything());
    }
    // Its own, as ever.
    await expect(ask([{ account: "acct0" }])).resolves.toMatchObject({ __params: { profileIndex: 0 } });
    await expect(ask(Object.assign(Object.create(null), { account: "acct0" }))).resolves.toMatchObject({ __params: { profileIndex: 0 } });
  });

  // Whatever the method: nothing in a site's request is read from a prototype.
  it("refuses a request whose parameters hold anything on a prototype, before anything is asked or shown", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
    for (const [method, params] of [
      ["dusk_sendTransaction", Object.create({ kind: "transfer", privacy: "public", to: "acct1", amount: "1" })],
      ["dusk_sendTransaction", { kind: "transfer", privacy: "public", to: "acct1", amount: "1", gas: Object.create({ limit: "1", price: "1" }) }],
      ["dusk_requestProfiles", [JSON.parse('{"__proto__": {"x": 1}}')]],
    ]) {
      engineCall.mockClear();
      await expect(handleRpc("https://dapp.example", { method, params })).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
      expect(engineCall).not.toHaveBeenCalled();
    }
  });

  it("does not read a replacement wallet balance after context capture", async () => {
    vi.resetModules();
    const [{ handleRpc }, { WALLET_LIFECYCLE_LOCK, withStorageLock }] = await Promise.all([
      import("./rpc.js"),
      import("../shared/storageLock.js"),
    ]);
    perms["https://dapp.example"] = {
      profileId: "account:0:acct0",
      accountIndex: 0,
      updatedAt: 1,
    };
    let releaseLifecycle;
    let lifecycleStarted;
    const started = new Promise((resolve) => { lifecycleStarted = resolve; });
    const lifecycle = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
      lifecycleStarted();
      await new Promise((resolve) => { releaseLifecycle = resolve; });
    });
    await started;

    const request = handleRpc("https://dapp.example", { method: "dusk_getPublicBalance" });
    await vi.waitFor(() => expect(getEngineStatusStrict).toHaveBeenCalled());
    engineStatus = { isUnlocked: true, accounts: ["wallet-b"] };
    perms = {};
    releaseLifecycle();
    await lifecycle;

    await expect(request).rejects.toMatchObject({
      code: ERROR_CODES.UNAUTHORIZED,
      message: "Wallet changed while awaiting approval",
    });
    expect(engineCall).not.toHaveBeenCalledWith("dusk_getPublicBalance", expect.anything());
  });

  it("dusk_sendTransaction overwrites any dApp-supplied profileIndex and records tx meta", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };

    const tx = await handleRpc("https://dapp.example", {
      method: "dusk_sendTransaction",
      params: {
        kind: "transfer",
        privacy: "public",
        to: PUBLIC_ACCOUNT,
        amount: "1",
        memo: "hi",
        profileIndex: 999,
      },
    });

    expect(tx).toMatchObject({ hash: "0xhash", nonce: "5" });
    expect(requestUserApproval).toHaveBeenCalledWith(
      "send_tx",
      "https://dapp.example",
      expect.objectContaining({
        kind: "transfer",
        privacy: "public",
        to: PUBLIC_ACCOUNT,
        amount: "1",
        chainId: "dusk:2",
        networkName: "Testnet",
        nodeUrl: "https://testnet.nodes.dusk.network",
        gas: { limit: "2500000", price: "1" },
      }),
      SHOWN,
      SENDS
    );

    const call = engineCall.mock.calls.find(([m]) => m === "dusk_sendTransaction");
    expect(call).toBeTruthy();
    expect(call[1].profileIndex).toBe(0);
    // Its watcher's events carry the store's reset count back.
    expect(call[1].txEpoch).toBe(7);

    expect(putTxMeta).toHaveBeenCalledWith(
      "0xhash",
      expect.objectContaining({
        origin: "https://dapp.example",
        kind: "transfer",
        to: PUBLIC_ACCOUNT,
        privacy: "public",
      }),
      { epoch: 7 }
    );
  });

  it("dusk_sendTransaction tells its approval which of the gas the site chose, and a site can't say otherwise", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    const send = (extra) =>
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", ...extra },
      });
    const asked = () => requestUserApproval.mock.lastCall[2].feeFromSite;

    await send({ gas: { limit: "10000000", price: "50" } });
    expect(asked()).toEqual({ limit: true, price: true });
    await send({ gas: { limit: "10000000" } });
    expect(asked()).toEqual({ limit: true, price: false });
    await send({ feeFromSite: { limit: false, price: false }, gas: { limit: "10000000", price: "50" } });
    expect(asked()).toEqual({ limit: true, price: true });
    await send({});
    expect(asked()).toEqual({ limit: false, price: false });
  });

  it("dusk_sendTransaction applies the higher Phoenix transfer gas default", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    const result = await handleRpc("https://dapp.example", {
      method: "dusk_sendTransaction",
      params: {
        kind: "transfer",
        privacy: "shielded",
        to: SHIELDED_ADDRESS,
        amount: "1",
      },
    });

    expect(result).toEqual({ hash: "0xhash", nonce: "5" });
    expect(requestUserApproval).toHaveBeenCalledWith(
      "send_tx",
      "https://dapp.example",
      expect.objectContaining({
        kind: "transfer",
        privacy: "shielded",
        to: SHIELDED_ADDRESS,
        gas: { limit: "50000000", price: "1" },
      }),
      SHOWN,
      SENDS
    );
    expect(putTxMeta).toHaveBeenCalledWith(
      "0xhash",
      expect.objectContaining({
        privacy: "shielded",
        pendingNullifiers: ["aa"],
        reservationStatus: "pending",
      }),
      { epoch: 7 }
    );
  });

  it("dusk_sendTransaction rejects under-floor Phoenix transfer gas before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "transfer",
          privacy: "shielded",
          to: SHIELDED_ADDRESS,
          amount: "1",
          gas: { limit: "10000000", price: "1" },
        },
      })
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_PARAMS,
      message: expect.stringMatching(/at least 30000000/),
    });

    expect(requestUserApproval).not.toHaveBeenCalledWith("send_tx", expect.anything(), expect.anything());
    expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
  });

  it("dusk_sendTransaction rejects approval override that lowers Phoenix transfer gas", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };
    requestUserApproval.mockResolvedValueOnce({ gas: { limit: "10000000", price: "1" } });

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "transfer",
          privacy: "shielded",
          to: SHIELDED_ADDRESS,
          amount: "1",
        },
      })
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_PARAMS,
      message: expect.stringMatching(/at least 30000000/),
    });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "send_tx",
      "https://dapp.example",
      expect.objectContaining({ gas: { limit: "50000000", price: "1" } }),
      SHOWN,
      SENDS
    );
    expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
  });

  it.each([
    ["a public transfer", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: { limit: "3000000" } }, "3000000"],
    [
      "a contract call",
      { kind: "contract_call", privacy: "public", contractId: `0x${"02".repeat(32)}`, fnName: "deposit", fnArgs: "0x00", deposit: "5", gas: { limit: "5000000", price: "" } },
      "5000000",
    ],
  ])("dusk_sendTransaction takes a gas limit without a price for %s and pays the node's price", async (_label, params, limit) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };
    gasPriceStats = { average: "4", max: "9", median: "3", min: "1" };

    await expect(handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params })).resolves.toEqual({
      hash: "0xhash",
      nonce: "5",
    });

    const gas = { limit, price: "3" };
    expect(requestUserApproval).toHaveBeenCalledWith("send_tx", "https://dapp.example", expect.objectContaining({ gas }), SHOWN, SENDS);
    expect(engineCall).toHaveBeenCalledWith("dusk_sendTransaction", expect.objectContaining({ gas }));
  });

  // Lena's, three rounds: the default followed the mempool's median, which one transaction waiting alone at 2, as
  // Sozu's activation after a stake, made everyone's price. What waits fits in a block: a site's send pays the minimum.
  it.each([
    ["a public transfer", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: { limit: "3000000" } }],
    ["a contract call", { kind: "contract_call", privacy: "public", contractId: `0x${"02".repeat(32)}`, fnName: "deposit", fnArgs: "0x00", deposit: "5", gas: { limit: "5000000" } }],
  ])("dusk_sendTransaction pays the minimum for %s while what waits fits in a block, and the capped median once it doesn't", async (_label, params) => {
    const priced = async (stats) => {
      vi.resetModules();
      requestUserApproval.mockClear();
      const { handleRpc } = await import("./rpc.js");
      perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
      vaultValue = { v: 1 };
      engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };
      gasPriceStats = stats;
      await handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params });
      return requestUserApproval.mock.calls.at(-1)?.[2]?.gas?.price;
    };
    expect(await priced({ mempool: [{ gasPrice: "2", gasLimit: "6000000" }] })).toBe("1");
    expect(await priced({ mempool: Array.from({ length: 1000 }, () => ({ gasPrice: "900", gasLimit: "2500000" })) })).toBe("5");
  });

  it("dusk_sendTransaction can unlock in the approval window", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: false, accounts: [] };
    requestUserApproval.mockImplementationOnce(async (_kind, _origin, _params, shown) => {
      engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
      showsWallet(shown);
      return null;
    });

    await expect(handleRpc("https://dapp.example", {
      method: "dusk_sendTransaction",
      params: { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1" },
    })).resolves.toMatchObject({ hash: "0xhash" });
  });

  it("dusk_sendTransaction rejects if the wallet locks after approval and before send", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
    requestUserApproval.mockImplementationOnce(async () => {
      engineStatus = { isUnlocked: false, accounts: ["acct0", "acct1"] };
      return null;
    });

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "transfer",
          privacy: "public",
          to: PUBLIC_ACCOUNT,
          amount: "1",
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
    expect(putTxMeta).not.toHaveBeenCalled();
  });

  it.each(["account", "network", "permission"]) (
    "dusk_sendTransaction rejects when %s changes during approval",
    async (changed) => {
      vi.resetModules();
      const { handleRpc } = await import("./rpc.js");
      perms["https://dapp.example"] = {
        profileId: "account:0:acct0",
        accountIndex: 0,
        updatedAt: 1,
      };
      engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };
      requestUserApproval.mockImplementationOnce(async () => {
        if (changed === "account") engineStatus.accounts[0] = "other-wallet";
        if (changed === "network") settings.nodeUrl = "https://nodes.dusk.network";
        if (changed === "permission") perms["https://dapp.example"].updatedAt = 2;
        return null;
      });

      await expect(handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "transfer",
          privacy: "public",
          to: PUBLIC_ACCOUNT,
          amount: "1",
        },
      })).rejects.toMatchObject({
        code: ERROR_CODES.UNAUTHORIZED,
        message: "Wallet changed while awaiting approval",
      });
      expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
    }
  );

  it("rejects a resolved approval if reset wins the lifecycle lock", async () => {
    vi.resetModules();
    const [{ handleRpc }, { WALLET_LIFECYCLE_LOCK, withStorageLock }] = await Promise.all([
      import("./rpc.js"),
      import("../shared/storageLock.js"),
    ]);
    perms["https://dapp.example"] = {
      profileId: "account:0:acct0",
      accountIndex: 0,
      updatedAt: 1,
    };
    let releaseLifecycle;
    let lifecycleStarted;
    const started = new Promise((resolve) => { lifecycleStarted = resolve; });
    const lifecycle = withStorageLock(WALLET_LIFECYCLE_LOCK, async () => {
      lifecycleStarted();
      await new Promise((resolve) => { releaseLifecycle = resolve; });
    });
    await started;

    const request = handleRpc("https://dapp.example", {
      method: "dusk_sendTransaction",
      params: { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    engineStatus = { isUnlocked: true, accounts: ["wallet-b"] };
    perms = {};
    releaseLifecycle();
    await lifecycle;

    await expect(request).rejects.toMatchObject({
      code: ERROR_CODES.UNAUTHORIZED,
      message: "Wallet changed while awaiting approval",
    });
    expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
  });

  it("dusk_sendTransaction preserves user rejection error codes", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    requestUserApproval.mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request"), {
        code: ERROR_CODES.USER_REJECTED,
      })
    );

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "transfer",
          privacy: "public",
          to: PUBLIC_ACCOUNT,
          amount: "1",
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.USER_REJECTED });

    expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
  });

  it("dusk_signMessage overwrites dApp-supplied profile/account indexes before engine calls", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = {
      profileId: "account:1:acct1",
      accountIndex: 1,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    engineStatus = { isUnlocked: true, accounts: ["acct0", "acct1"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: {
          message: "0x1234",
          profileIndex: 999,
          accountIndex: 999,
        },
      })
    ).resolves.toMatchObject({ ok: true });

    const call = engineCall.mock.calls.find(([m]) => m === "dusk_signMessage");
    expect(call).toBeTruthy();
    expect(call[1]).toMatchObject({
      origin: "https://dapp.example",
      profileIndex: 1,
    });
    expect(call[1]).not.toHaveProperty("accountIndex");
  });

  it("dusk_signMessage sends canonical readable preview metadata for approval without changing engine input", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    const message = new TextEncoder().encode("Sign in to Dusk Wallet");

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: {
          message,
          display: { messageHash: "fake", messagePreview: { text: "fake" } },
        },
      })
    ).resolves.toMatchObject({ ok: true });

    const expectedHash = await sha256Hex(message);
    expect(requestUserApproval).toHaveBeenCalledWith(
      "sign_message",
      "https://dapp.example",
      expect.objectContaining({
        chainId: "dusk:2",
        messageHash: `0x${expectedHash}`,
        messageLen: message.length,
        messagePreview: expect.objectContaining({
          kind: "text",
          text: "Sign in to Dusk Wallet",
          byteLength: message.length,
          truncated: false,
        }),
      }),
      SHOWN
    );

    const approvalPayload = requestUserApproval.mock.calls.find(([kind]) => kind === "sign_message")?.[2];
    expect(approvalPayload).not.toHaveProperty("display");

    const enginePayload = engineCall.mock.calls.find(([m]) => m === "dusk_signMessage")?.[1];
    expect(enginePayload).toMatchObject({
      origin: "https://dapp.example",
      chainId: "dusk:2",
      message,
      profileIndex: 0,
    });
    expect(enginePayload).not.toHaveProperty("messagePreview");
    expect(enginePayload).not.toHaveProperty("messageHash");
    expect(enginePayload).not.toHaveProperty("messageLen");
  });

  it("dusk_signMessage labels binary approval payloads as opaque bytes", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: { message: Uint8Array.from([0xff, 0xfe, 0xfd]) },
      })
    ).resolves.toMatchObject({ ok: true });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "sign_message",
      "https://dapp.example",
      expect.objectContaining({
        messageLen: 3,
        messagePreview: expect.objectContaining({
          kind: "opaque",
          reason: "invalid_utf8",
          label: "Opaque bytes",
        }),
      }),
      SHOWN
    );
  });

  it("custody-sensitive methods reject while locked and do not call the engine", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = {
      profileId: "account:0:acct0",
      accountIndex: 0,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
    engineStatus = { isUnlocked: false, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: { message: "0x1234" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
    expect(engineCall).not.toHaveBeenCalledWith("dusk_signMessage", expect.anything());
  });

  it("dusk_signMessage rejects if the wallet locks after approval and before signing", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    requestUserApproval.mockImplementationOnce(async () => {
      engineStatus = { isUnlocked: false, accounts: ["acct0"] };
      return null;
    });

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: { message: "0x1234" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(engineCall).not.toHaveBeenCalledWith("dusk_signMessage", expect.anything());
  });

  it("dusk_signAuth rejects if the wallet locks after approval and before signing", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    requestUserApproval.mockImplementationOnce(async () => {
      engineStatus = { isUnlocked: false, accounts: ["acct0"] };
      return null;
    });

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signAuth",
        params: { nonce: "nonce-1", statement: "Sign in" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(engineCall).not.toHaveBeenCalledWith("dusk_signAuth", expect.anything());
  });

  it("dusk_watchAsset rejects if the wallet locks after approval and before asset writes", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    requestUserApproval.mockImplementationOnce(async () => {
      engineStatus = { isUnlocked: false, accounts: ["acct0"] };
      return null;
    });

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_watchAsset",
        params: {
          type: "DRC20",
          options: { contractId: `0x${"02".repeat(32)}` },
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(engineCall).not.toHaveBeenCalledWith("dusk_getDrc20Metadata", expect.anything());
    expect(watchToken).not.toHaveBeenCalled();
    expect(watchNft).not.toHaveBeenCalled();
  });

  it("dusk_sendTransaction rejects unsupported tx kinds for dApps", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params: { kind: "shield" } })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNSUPPORTED });
  });

  it.each([
    ["missing privacy", { kind: "transfer", to: PUBLIC_ACCOUNT, amount: "1" }],
    ["blank privacy", { kind: "transfer", privacy: "  ", to: PUBLIC_ACCOUNT, amount: "1" }],
    ["invalid privacy", { kind: "transfer", privacy: "private", to: PUBLIC_ACCOUNT, amount: "1" }],
    ["public to shielded address", { kind: "transfer", privacy: "public", to: SHIELDED_ADDRESS, amount: "1" }],
    ["shielded to public account", { kind: "transfer", privacy: "shielded", to: PUBLIC_ACCOUNT, amount: "1" }],
    ["missing amount", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT }],
    ["zero amount", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "0" }],
    ["decimal amount", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1.5" }],
    ["negative amount", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "-1" }],
    ["amount larger than u64", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "18446744073709551616" }],
    ["non-string memo", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", memo: { text: "hi" } }],
    ["oversized memo", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", memo: "x".repeat(513) }],
    ["a gas price without a limit", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: { price: "1" } }],
    ["a gas limit under the floor", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: { limit: "1" } }],
    ["non-object gas", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: "auto" }],
    ["zero gas", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: { limit: "0", price: "1" } }],
    ["decimal gas", { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1", gas: { limit: "1.5", price: "1" } }],
  ])("dusk_sendTransaction rejects transfer with %s", async (_label, params) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("send_tx", expect.anything(), expect.anything());
  });

  it("dusk_sendTransaction validates contract_call privacy", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "contract_call",
          privacy: "nope",
          contractId: "0x" + "02".padEnd(64, "0"),
          fnName: "x",
          fnArgs: "0x",
          amount: "0",
          deposit: "0",
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
  });

  it.each([
    ["invalid contractId", { contractId: "0x1234", fnName: "stake", fnArgs: "0x", amount: "0", deposit: "0", display: { label: "safe" } }],
    ["missing fnName", { contractId: `0x${"02".repeat(32)}`, fnArgs: "0x", amount: "0", deposit: "0" }],
    ["oversized fnName", { contractId: `0x${"02".repeat(32)}`, fnName: "x".repeat(65), fnArgs: "0x", amount: "0", deposit: "0" }],
    ["malformed fnArgs", { contractId: `0x${"02".repeat(32)}`, fnName: "stake", fnArgs: { bytes: "0x" }, amount: "0", deposit: "0" }],
    ["oversized fnArgs", { contractId: `0x${"02".repeat(32)}`, fnName: "stake", fnArgs: `0x${"00".repeat(65537)}`, amount: "0", deposit: "0" }],
    ["negative deposit", { contractId: `0x${"02".repeat(32)}`, fnName: "stake", fnArgs: "0x", amount: "0", deposit: "-1" }],
    ["partial gas", { contractId: `0x${"02".repeat(32)}`, fnName: "stake", fnArgs: "0x", amount: "0", deposit: "0", gas: { price: "1" } }],
    ["memo", { contractId: `0x${"02".repeat(32)}`, fnName: "stake", fnArgs: "0x", amount: "0", deposit: "0", memo: "not allowed" }],
  ])("dusk_sendTransaction rejects contract_call with %s before approval", async (_label, tx) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "contract_call",
          privacy: "public",
          ...tx,
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("send_tx", expect.anything(), expect.anything());
  });

  it("dusk_sendTransaction approval shows canonical contract call context", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    requestUserApproval.mockImplementationOnce(async () => {
      engineStatus = { isUnlocked: false, accounts: ["acct0"] };
      return null;
    });

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "contract_call",
          privacy: "shielded",
          contractId: `0x${"AB".repeat(32)}`,
          fnName: "transfer",
          fnArgs: "0x1234",
          amount: "0",
          deposit: "5",
          display: { spender: "untrusted-display-only" },
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "send_tx",
      "https://dapp.example",
      expect.objectContaining({
        kind: "contract_call",
        privacy: "shielded",
        contractId: `0x${"ab".repeat(32)}`,
        fnName: "transfer",
        fnArgs: "0x1234",
        amount: "0",
        deposit: "5",
        chainId: "dusk:2",
        networkName: "Testnet",
        nodeUrl: "https://testnet.nodes.dusk.network",
      }),
      SHOWN,
      SENDS
    );
  });

  it("dusk_sendTransaction rejects under-floor shielded contract-call gas before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: {
          kind: "contract_call",
          privacy: "shielded",
          contractId: `0x${"ab".repeat(32)}`,
          fnName: "transfer",
          fnArgs: "0x1234",
          amount: "0",
          deposit: "5",
          gas: { limit: "50000000", price: "1" },
        },
      })
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_PARAMS,
      message: expect.stringMatching(/at least 100000000/),
    });

    expect(requestUserApproval).not.toHaveBeenCalledWith("send_tx", expect.anything(), expect.anything());
    expect(engineCall).not.toHaveBeenCalledWith("dusk_sendTransaction", expect.anything());
  });

  it("dusk_sendTransaction passes on and records the kind it checked, however the site spelled it", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    const call = { privacy: "public", contractId: `0x${"ab".repeat(32)}`, fnName: "transfer", fnArgs: "0x1234", amount: "0", deposit: "0" };
    await handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params: { ...call, kind: "CONTRACT_CALL" } });
    await handleRpc("https://dapp.example", {
      method: "dusk_sendTransaction",
      params: { kind: "Transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1" },
    });

    const sent = engineCall.mock.calls.filter(([m]) => m === "dusk_sendTransaction").map(([, p]) => p.kind);
    const asked = requestUserApproval.mock.calls.filter(([type]) => type === "send_tx").map(([, , p]) => p.kind);
    const kept = putTxMeta.mock.calls.map(([, meta]) => meta);
    expect([sent, asked, kept.map((m) => m.kind)]).toEqual([
      ["contract_call", "transfer"],
      ["contract_call", "transfer"],
      ["contract_call", "transfer"],
    ]);
    // What Activity shows of the call.
    expect(kept[0]).toMatchObject({ contractId: expect.stringMatching(/ab/), fnName: "transfer" });
  });

  it("dusk_sendTransaction strips shielded contract-call nullifiers from provider response", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    const result = await handleRpc("https://dapp.example", {
      method: "dusk_sendTransaction",
      params: {
        kind: "contract_call",
        privacy: "shielded",
        contractId: `0x${"ab".repeat(32)}`,
        fnName: "transfer",
        fnArgs: "0x1234",
        amount: "0",
        deposit: "5",
      },
    });

    expect(result).toEqual({ hash: "0xhash", nonce: "5" });
    expect(putTxMeta).toHaveBeenCalledWith(
      "0xhash",
      expect.objectContaining({
        kind: "contract_call",
        privacy: "shielded",
        pendingNullifiers: ["aa"],
        reservationStatus: "pending",
      }),
      { epoch: 7 }
    );
  });

  it("dusk_sendTransaction keeps where a deposit to DuskEVM pays on its record, read from its call", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const { duskEvmContracts } = await import("@dusk-network/networks/duskevm");
    const { default: fixtures } = await import("../shared/fixtures/duskevm-bridge-calls.json");
    const deposit = fixtures.calls.find((c) => c.name === "deposit-shoot");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    const call = {
      kind: "contract_call",
      privacy: "public",
      contractId: `0x${duskEvmContracts(2).bridge}`,
      fnName: deposit.fnName,
      fnArgs: deposit.args,
      amount: "0",
      deposit: deposit.expected.amountLux,
    };
    await handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params: call });
    expect(putTxMeta).toHaveBeenLastCalledWith("0xhash", expect.objectContaining({ bridgeTo: deposit.expected.to }), { epoch: 7 });

    // One that sends other DUSK than it bridges keeps none.
    await handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params: { ...call, deposit: "1" } });
    expect(putTxMeta.mock.lastCall[1].bridgeTo).toBeUndefined();
  });

  it("dusk_sendTransaction keeps the .dusk name a registration registers on its record, read from its call", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const { calls } = (await import("../shared/fixtures/dusk-domains-registrations.json")).default;
    const [alice] = calls;

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };

    const call = { kind: "contract_call", privacy: "public", contractId: `0x${alice.contractId}`, fnName: "register", fnArgs: alice.data, amount: "0", deposit: "10000000000" };
    await handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params: call });
    expect(putTxMeta).toHaveBeenLastCalledWith("0xhash", expect.objectContaining({ registeredName: "alice.dusk" }), { epoch: 7 });

    // Arguments that don't read keep none.
    await handleRpc("https://dapp.example", { method: "dusk_sendTransaction", params: { ...call, fnArgs: "0x00ff" } });
    expect(putTxMeta.mock.lastCall[1].registeredName).toBeUndefined();
  });

  it("dusk_sendTransaction keeps a .dusk name's reservation on the records of its reservation and its registration", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const { calls, reservations } = (await import("../shared/fixtures/dusk-domains-registrations.json")).default;
    const [account] = Object.keys((await import("../shared/fixtures/activity-testnet.json")).default.accounts);
    const reserve = reservations.find((c) => c.name === "shpongle.dusk");
    const register = calls.find((c) => c.name === "shpongle.dusk");

    // The account that reserved shpongle.dusk on Testnet, then registered it.
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1, profileId: `account:0:${account}` };
    vaultValue = { v: 1 };
    engineStatus = { isUnlocked: true, accounts: [account], addresses: ["addr0"] };

    const send = (c, over = {}) =>
      handleRpc("https://dapp.example", {
        method: "dusk_sendTransaction",
        params: { kind: "contract_call", privacy: "public", contractId: `0x${c.contractId}`, fnName: c.fnName, fnArgs: c.data, amount: "0", ...over },
      });
    await send(reserve);
    expect(putTxMeta).toHaveBeenLastCalledWith("0xhash", expect.objectContaining({ reservation: reserve.data }), { epoch: 7 });
    await send(register, { deposit: "10000000000" });
    expect(putTxMeta).toHaveBeenLastCalledWith(
      "0xhash",
      expect.objectContaining({ registeredName: "shpongle.dusk", reservation: reserve.data }),
      { epoch: 7 }
    );

    // From another account, the registration doesn't check out: no reservation kept.
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"] };
    await send(register, { deposit: "10000000000" });
    expect(putTxMeta.mock.lastCall[1].reservation).toBeUndefined();
  });

  it.each([
    ["non-object params", null],
    ["unsupported type", { type: "ERC20", options: { contractId: `0x${"02".repeat(32)}` } }],
    ["missing options", { type: "DRC20" }],
    ["invalid DRC20 contractId", { type: "DRC20", options: { contractId: "0x1234", symbol: "FAKE" } }],
    ["missing DRC721 tokenId", { type: "DRC721", options: { contractId: `0x${"02".repeat(32)}` } }],
    ["negative DRC721 tokenId", { type: "DRC721", options: { contractId: `0x${"02".repeat(32)}`, tokenId: "-1" } }],
    ["oversized DRC721 tokenId", { type: "DRC721", options: { contractId: `0x${"02".repeat(32)}`, tokenId: "18446744073709551616" } }],
  ])("dusk_watchAsset rejects %s before approval", async (_label, params) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_watchAsset",
        params,
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("watch_asset", expect.anything(), expect.anything());
  });

  it.each([
    ["non-object params", null],
    ["unknown chain", { chainId: "dusk:999" }],
    ["invalid node URL", { nodeUrl: "not a url" }],
    ["unsupported node URL protocol", { nodeUrl: "ftp://node.example" }],
    ["non-local HTTP node URL", { nodeUrl: "http://node.example:8080" }],
    ["private LAN HTTP node URL", { nodeUrl: "http://192.168.1.20:8080" }],
  ])("dusk_switchNetwork rejects %s before approval", async (_label, params) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_switchNetwork",
        params,
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("switch_network", expect.anything(), expect.anything());
  });

  it.each([
    ["HTTPS custom node", "https://node.example"],
    ["localhost custom node", "http://localhost:8080"],
    ["127.0.0.1 custom node", "http://127.0.0.1:8080"],
    ["IPv6 localhost custom node", "http://[::1]:8080"],
  ])("dusk_switchNetwork accepts %s", async (_label, nodeUrl) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_switchNetwork",
        params: { nodeUrl },
      })
    ).resolves.toBeNull();

    expect(requestUserApproval).toHaveBeenCalledWith(
      "switch_network",
      "https://dapp.example",
      expect.objectContaining({
        to: expect.objectContaining({ nodeUrl }),
      }),
      SHOWN
    );
    // Saved with the chain ID the node gave, asked only once the user agreed.
    expect(setSettings).toHaveBeenCalledWith({ nodeUrl, chainId: 2 });
    expect(readChainId).toHaveBeenCalledWith(nodeUrl);
    expect(readChainId.mock.invocationCallOrder.at(-1)).toBeGreaterThan(requestUserApproval.mock.invocationCallOrder.at(-1));
  });

  it("dusk_switchNetwork names a custom node Custom with its host, whatever its name looks like or it was known as", async () => {
    vi.resetModules();
    const { noteChainId } = await import("../shared/nodeNetwork.js");
    const { handleRpc } = await import("./rpc.js");
    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    noteChainId("https://hostile-node.example", 1);

    for (const nodeUrl of ["https://hostile-node.example", "https://nodes.dusk.network.evil.example", "https://testnet.evil.example"]) {
      await handleRpc("https://dapp.example", { method: "dusk_switchNetwork", params: { nodeUrl } });
      const [, , { to }] = requestUserApproval.mock.lastCall;
      expect(to).toMatchObject({ nodeUrl, host: new URL(nodeUrl).host, networkName: "Custom" });
      expect(to.chainId).not.toMatch(/^dusk:[0-3]$/);
    }
    noteChainId("https://hostile-node.example", null);
  });

  it("dusk_switchNetwork keeps the chain ID a node was added with: it's asked nothing, and a site can't change it", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    settings = { ...settings, nodeChains: { "https://node.example": 3 } };
    readChainId.mockClear();

    await handleRpc("https://dapp.example", { method: "dusk_switchNetwork", params: { nodeUrl: "https://node.example" } });
    expect(readChainId).not.toHaveBeenCalled();
    expect(setSettings).toHaveBeenCalledWith({ nodeUrl: "https://node.example", chainId: 3 });
  });

  it("dusk_switchNetwork asks a site's node nothing when the user declines the switch", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    requestUserApproval.mockRejectedValueOnce(Object.assign(new Error("User rejected"), { code: 4001 }));

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_switchNetwork", params: { nodeUrl: "https://node.example" } })
    ).rejects.toThrow("User rejected");
    expect(readChainId).not.toHaveBeenCalled();
    expect(setSettings).not.toHaveBeenCalled();
  });

  it("dusk_switchNetwork returns null without approval when target preset URL matches current settings", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    settings = {
      ...settings,
      nodeUrl: "https://testnet.nodes.dusk.network",
    };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_switchNetwork",
        params: { chainId: "dusk:2" },
      })
    ).resolves.toBeNull();

    expect(requestUserApproval).not.toHaveBeenCalledWith("switch_network", expect.anything(), expect.anything());
    expect(setSettings).not.toHaveBeenCalled();
  });

  it("dusk_switchNetwork treats a trailing slash as the current node", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    vaultValue = { v: 1 };
    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    settings = {
      ...settings,
      nodeUrl: "http://127.0.0.1:18181",
    };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_switchNetwork",
        params: { nodeUrl: "http://127.0.0.1:18181/" },
      })
    ).resolves.toBeNull();

    expect(requestUserApproval).not.toHaveBeenCalledWith("switch_network", expect.anything(), expect.anything());
    expect(setSettings).not.toHaveBeenCalled();
  });

  it("dusk_signMessage rejects malformed message params before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: { message: { not: "bytes" } },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("sign_message", expect.anything(), expect.anything());
  });

  it.each([
    ["plain text", "I agree to the shop terms"],
    ["base64 without its prefix", "SGVsbG8sIER1c2sh"],
    ["an empty string", ""],
    ["byte values out of range", [72, 256]],
    ["a fractional byte value", [72.5]],
    ["an object with a gap in its keys", { 0: 72, 2: 105 }],
    ["an object with an extra key", { 0: 72, 1: 105, length: 2 }],
    ["an object with a value out of range", { 0: 72, 1: 300 }],
    ["an empty object, as an ArrayBuffer arrives from Chrome", {}],
  ])("dusk_signMessage refuses %s before approval instead of guessing its bytes", async (_label, message) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signMessage", params: { message } })
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_PARAMS,
      message: expect.stringContaining("To sign text, send its UTF-8 bytes as 0x-hex."),
    });
    expect(requestUserApproval).not.toHaveBeenCalledWith("sign_message", expect.anything(), expect.anything());
    expect(engineCall).not.toHaveBeenCalledWith("dusk_signMessage", expect.anything());
  });

  it.each([
    ["0x-hex", "0x48656c6c6f2c204475736b21"],
    ["bare hex, as Dusk Connect writes bytes", "48656C6C6F2C204475736B21"],
    ["base64: prefixed base64", "base64:SGVsbG8sIER1c2sh"],
    ["an array of byte values", [...new TextEncoder().encode("Hello, Dusk!")]],
    ["a Uint8Array as Chrome's extension messaging delivers it", JSON.parse(JSON.stringify(new TextEncoder().encode("Hello, Dusk!")))],
  ])("dusk_signMessage reads %s as the bytes it encodes", async (_label, message) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signMessage", params: { message } })
    ).resolves.toMatchObject({ ok: true });

    const bytes = new TextEncoder().encode("Hello, Dusk!");
    expect(requestUserApproval).toHaveBeenCalledWith(
      "sign_message",
      "https://dapp.example",
      expect.objectContaining({
        messageHash: `0x${await sha256Hex(bytes)}`,
        messageLen: 12,
        messagePreview: expect.objectContaining({ kind: "text", text: "Hello, Dusk!" }),
      }),
      SHOWN
    );
  });

  it("dusk_signMessage rejects missing message before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signMessage",
        params: {},
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("sign_message", expect.anything(), expect.anything());
  });

  it("dusk_signAuth rejects missing nonce before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signAuth",
        params: { statement: "Sign in" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("sign_auth", expect.anything(), expect.anything());
  });

  it.each([
    ["oversized nonce", { nonce: "n".repeat(129) }],
    ["oversized statement", { nonce: "n", statement: "s".repeat(281) }],
    ["invalid expiresAt", { nonce: "n", expiresAt: "not a date" }],
  ])("dusk_signAuth rejects %s before approval", async (_label, params) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signAuth",
        params,
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalledWith("sign_auth", expect.anything(), expect.anything());
  });

  it("dusk_signAuth includes nonce and normalized expiry in approval and engine payload", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    perms["https://dapp.example"] = { accountIndex: 0, connectedAt: 1 };
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", {
        method: "dusk_signAuth",
        params: {
          nonce: "nonce-1",
          statement: "Sign in",
          expiresAt: "2026-05-11T12:00:00Z",
        },
      })
    ).resolves.toMatchObject({ ok: true });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "sign_auth",
      "https://dapp.example",
      expect.objectContaining({
        chainId: "dusk:2",
        nonce: "nonce-1",
        statement: "Sign in",
        expiresAt: "2026-05-11T12:00:00.000Z",
      }),
      SHOWN
    );
    expect(engineCall).toHaveBeenCalledWith(
      "dusk_signAuth",
      expect.objectContaining({
        origin: "https://dapp.example",
        chainId: "dusk:2",
        nonce: "nonce-1",
        statement: "Sign in",
        expiresAt: "2026-05-11T12:00:00.000Z",
        profileIndex: 0,
      })
    );
  });

  // ---------------------------------------------------------------------------
  // dusk_signTypedData
  // ---------------------------------------------------------------------------

  const TYPED_DATA_DOMAIN_FIELDS = [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "string" },
    { name: "verifyingContract", type: "bytes32" },
  ];

  const TYPED_DATA_DOMAIN = { name: "Example dApp", version: "1", chainId: "dusk:2" };
  const TYPED_DATA_TYPES = {
    DuskTypedDataDomain: TYPED_DATA_DOMAIN_FIELDS,
    Mail: [
      { name: "to", type: "string" },
      { name: "contents", type: "string" },
    ],
  };
  const TYPED_DATA_PRIMARY_TYPE = "Mail";
  const TYPED_DATA_MESSAGE = { to: "alice", contents: "hello" };

  function typedDataParams({ domain, types, ...rest } = {}) {
    return {
      domain: { ...TYPED_DATA_DOMAIN, ...domain },
      types: { ...TYPED_DATA_TYPES, ...types },
      primaryType: TYPED_DATA_PRIMARY_TYPE,
      message: TYPED_DATA_MESSAGE,
      // No `origin` by default: the wallet injects it (spec 8) and the docs tell
      // dApps not to send one, so this is the shape a conforming caller uses.
      // Defaulting it here would mean no test ever exercised the documented
      // request, and a validator that demanded a caller-supplied origin would
      // pass every test while rejecting every real dApp. Origin injection has
      // its own test that passes one explicitly.
      ...rest,
    };
  }

  function connectDapp(accountIndex = 0) {
    perms["https://dapp.example"] = {
      profileId: `account:${accountIndex}:acct${accountIndex}`,
      accountIndex,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1,
      updatedAt: 1,
    };
  }

  it("dusk_signTypedData returns the exact spec section 13 result shape", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    const params = typedDataParams();
    const result = await handleRpc("https://dapp.example", {
      method: "dusk_signTypedData",
      params,
    });

    const expectedDigest = hashTypedDataHex({
      domain: TYPED_DATA_DOMAIN,
      types: TYPED_DATA_TYPES,
      primaryType: TYPED_DATA_PRIMARY_TYPE,
      message: TYPED_DATA_MESSAGE,
      origin: "https://dapp.example",
    });

    expect(Object.keys(result).sort()).toEqual(
      ["account", "chainId", "digestHex", "origin", "primaryType", "publicKeyHex", "signature"].sort()
    );
    expect(result).toEqual({
      account: PUBLIC_ACCOUNT,
      publicKeyHex: `0x${"ab".repeat(96)}`,
      origin: "https://dapp.example",
      chainId: "dusk:2",
      primaryType: "Mail",
      digestHex: expectedDigest,
      signature: `0x${"cd".repeat(48)}`,
    });

    expect(requestUserApproval).toHaveBeenCalledWith(
      "sign_typed_data",
      "https://dapp.example",
      expect.objectContaining({
        domain: TYPED_DATA_DOMAIN,
        types: TYPED_DATA_TYPES,
        primaryType: TYPED_DATA_PRIMARY_TYPE,
        message: TYPED_DATA_MESSAGE,
        chainId: "dusk:2",
        digestHex: expectedDigest,
      }),
      SHOWN
    );
  });

  it("dusk_signTypedData accepts a request that omits origin, as the docs instruct", async () => {
    // docs/provider-api.md tells dApps the wallet injects origin and they must
    // not supply it. Validating the caller's raw params instead of the input the
    // wallet assembles made a caller-supplied origin mandatory, so every
    // conforming dApp got INVALID_PARAMS while the suite stayed green. Pin the
    // documented shape so the contract and the code cannot drift apart again.
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    const params = typedDataParams();
    expect(params).not.toHaveProperty("origin");

    const result = await handleRpc("https://dapp.example", {
      method: "dusk_signTypedData",
      params,
    });

    expect(result.origin).toBe("https://dapp.example");
    expect(result.digestHex).toBe(
      hashTypedDataHex({
        domain: TYPED_DATA_DOMAIN,
        types: TYPED_DATA_TYPES,
        primaryType: TYPED_DATA_PRIMARY_TYPE,
        message: TYPED_DATA_MESSAGE,
        origin: "https://dapp.example",
      })
    );
  });

  it("dusk_signTypedData ignores a dApp-supplied params.origin when computing the digest", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    const params = typedDataParams({ origin: "https://attacker.example" });
    const result = await handleRpc("https://dapp.example", {
      method: "dusk_signTypedData",
      params,
    });

    const digestWithHandlerOrigin = hashTypedDataHex({
      domain: TYPED_DATA_DOMAIN,
      types: TYPED_DATA_TYPES,
      primaryType: TYPED_DATA_PRIMARY_TYPE,
      message: TYPED_DATA_MESSAGE,
      origin: "https://dapp.example",
    });
    const digestWithAttackerOrigin = hashTypedDataHex({
      domain: TYPED_DATA_DOMAIN,
      types: TYPED_DATA_TYPES,
      primaryType: TYPED_DATA_PRIMARY_TYPE,
      message: TYPED_DATA_MESSAGE,
      origin: "https://attacker.example",
    });

    // Sanity: the two origins really do produce different digests, so the
    // assertions below are meaningful.
    expect(digestWithHandlerOrigin).not.toBe(digestWithAttackerOrigin);

    expect(result.digestHex).toBe(digestWithHandlerOrigin);
    expect(result.origin).toBe("https://dapp.example");
  });

  it.each(["dusk:999", " dusk:2 "])("dusk_signTypedData rejects non-matching domain.chainId %s before approval", async (chainId) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    const params = typedDataParams({ domain: { chainId } });

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it("dusk_signTypedData rejects an unknown params.version before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    const params = typedDataParams({ version: 2 });

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it.each([
    [
      "missing primaryType",
      typedDataParams({ primaryType: undefined }),
    ],
    [
      "malformed types (unknown struct reference)",
      typedDataParams({
        types: { Mail: [{ name: "to", type: "string" }, { name: "contents", type: "Bogus" }] },
      }),
    ],
    [
      "non-identifier field name",
      typedDataParams({
        types: { Mail: [{ name: "to,string contents", type: "string" }] },
        message: { "to,string contents": "hello" },
      }),
    ],
    [
      "unpaired surrogate",
      typedDataParams({ message: { to: "alice", contents: "\ud800" } }),
    ],
  ])("dusk_signTypedData rejects %s with INVALID_PARAMS before approval", async (_label, params) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it.each([
    ["uint8", 256, "E_UINT_RANGE"],
    ["bool", "false", "E_VALUE_TYPE"],
    ["uint8[3]", [0, 1], "E_ARRAY_LENGTH"],
    ["bytes32", "0x11", "E_BYTES32_LENGTH"],
    ["uint8[64][64][64]", Array(64).fill(Array(64).fill(Array(64).fill(0))), "E_COMPLEXITY"],
  ])("dusk_signTypedData maps %s validation/resource errors before approval", async (type, value, code) => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    const params = typedDataParams({
      types: { Mail: [{ name: "value", type }] },
      message: { value },
    });

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS, data: { code } });
    expect(requestUserApproval).not.toHaveBeenCalled();
    expect(engineCall).not.toHaveBeenCalledWith("dusk_signTypedData", expect.anything());
  });

  it("dusk_signTypedData rejects a payload exceeding the policy floor before approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };

    const params = typedDataParams({
      message: { to: "alice", contents: "a".repeat(70_000) },
    });

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS, data: { code: "E_POLICY_LIMIT" } });
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it("dusk_signTypedData rejects if the network changes while approval is pending", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    requestUserApproval.mockImplementationOnce(async () => {
      // Simulate the user switching networks while the approval popup is open.
      // The context captured before approval recorded the old nodeUrl, so
      // assertApprovalContext sees the mismatch when it re-reads afterwards.
      settings = { ...settings, nodeUrl: "https://devnet.nodes.dusk.network" };
      return null;
    });

    const params = typedDataParams();

    // UNAUTHORIZED rather than INVALID_PARAMS: nothing is wrong with the
    // request, the wallet moved out from under an approval it had already
    // granted. Same classification the sibling sign_* methods use.
    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
    expect(engineCall).not.toHaveBeenCalledWith("dusk_signTypedData", expect.anything());
  });

  it("dusk_signTypedData rejects an unconnected origin with UNAUTHORIZED", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    engineStatus = { isUnlocked: true, accounts: ["acct0"] };
    const params = typedDataParams();

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
    expect(requestUserApproval).not.toHaveBeenCalled();
  });

  it("dusk_signTypedData rejects a locked wallet", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: false, accounts: ["acct0"] };
    const params = typedDataParams();

    await expect(
      handleRpc("https://dapp.example", { method: "dusk_signTypedData", params })
    ).rejects.toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
    expect(engineCall).not.toHaveBeenCalledWith("dusk_signTypedData", expect.anything());
  });

  it("dusk_requestProfiles rejects and does not restore a shielded grant revoked while locked", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");

    // Pre-existing vault & permission with shieldedReceiveAddress granted, wallet currently locked.
    vaultValue = { version: 2 };
    perms["https://dapp.example"] = {
      profileId: "account:0:acct0",
      accountIndex: 0,
      grants: { publicAccount: true, shieldedReceiveAddress: true },
      connectedAt: 1_000,
      updatedAt: 1_000,
    };
    engineStatus = { isUnlocked: false, accounts: [] };

    requestUserApproval.mockImplementationOnce(async (_kind, _origin, _params, shown) => {
      // Settings revokes the site while the popup is locked, then the user unlocks and approves.
      delete perms["https://dapp.example"];
      engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["shielded0"] };
      showsWallet(shown);
      return { accountIndex: 0 };
    });

    await expect(handleRpc("https://dapp.example", { method: "dusk_requestProfiles" })).rejects.toMatchObject({
      code: ERROR_CODES.UNAUTHORIZED,
      message: "Wallet changed while awaiting approval",
    });
    expect(requestUserApproval).toHaveBeenCalledTimes(1);
    expect(approveOrigin).not.toHaveBeenCalled();
    expect(perms["https://dapp.example"]).toBeUndefined();
  });

  it("dusk_sendTransaction persists unclear tx metadata with connectRequestId and invokes onExecuteError on ambiguous send failure", async () => {
    vi.resetModules();
    const { createDappRpc } = await import("../shared/dappRpc.js");

    connectDapp(0);
    engineStatus = { isUnlocked: true, accounts: ["acct0"], walletKey: "wk" };
    const putTxMeta = vi.fn(async () => true);
    const onExecuteError = vi.fn(async () => {});
    const sendErr = Object.assign(new Error("Connection reset after broadcast"), {
      data: { sent: "unknown", hash: "aa".repeat(32) },
    });
    const customRpc = createDappRpc({
      engineCall: vi.fn(async (method) => {
        if (method === "dusk_getCachedGasPrice") return null;
        if (method === "dusk_sendTransaction") throw sendErr;
        return null;
      }),
      ensureEngineConfigured: vi.fn(async () => {}),
      getEngineStatus: async () => engineStatus,
      getEngineStatusStrict: async () => engineStatus,
      invalidateEngineConfig: vi.fn(),
      requestUserApproval: vi.fn(async () => null),
      cancelPendingApprovals: vi.fn(),
      sendOutcome: vi.fn(),
      siteWalletId: async () => "acct0",
      notifyTxSubmitted: vi.fn(async () => {}),
      readCurrent: (fn) => fn(),
      siteNames: async () => new Map(),
      handOverRequestLink: vi.fn(),
      broadcastChainChangedAll: vi.fn(async () => {}),
      putTxMeta,
      handedOverTx: vi.fn(() => ({ hex: "deadbeef", nonce: "7", account: "acct0", profileIndex: 0 })),
      walletVersion: () => "1.0.0",
    });

    await expect(
      customRpc(
        "https://dapp.example",
        {
          method: "dusk_sendTransaction",
          params: {
            kind: "transfer",
            privacy: "public",
            to: "26FCH745YG5eTfL1CF7ExhifgcANFUvDTXtVPRz1MwNya7Lu23RnDZBYFLZUY6BRXnZhrhtb48Ax2Lsz3dQUX62mXaU4XRAoKm7qB9nFWpNNfhUDUVFo4teoosnwwJTck927",
            amount: "1000000000",
          },
        },
        {
          onExecuteError,
          txMetaExtras: { connectRequestId: "req-ambiguous-1", siteOrigin: "https://dapp.example" },
        }
      )
    ).rejects.toThrow("Connection reset after broadcast");

    expect(onExecuteError).toHaveBeenCalledTimes(1);
    expect(putTxMeta).toHaveBeenCalledWith(
      "aa".repeat(32),
      expect.objectContaining({
        status: "unknown",
        recoveryReason: "handover_unclear",
        connectRequestId: "req-ambiguous-1",
        siteOrigin: "https://dapp.example",
        signedTx: "deadbeef",
        nonce: "7",
      }),
      expect.any(Object)
    );
  });

  it("pins request.expected (chainId and account) on signing and sending RPCs before and after approval", async () => {
    vi.resetModules();
    const { handleRpc } = await import("./rpc.js");
    const origin = "https://dapp.example";
    perms[origin] = { accountIndex: 0, grants: { publicAccount: true } };
    // Simulate a pinned integer settings.chainId to ensure CAIP-2 comparison uses chainIdFromNodeUrl.
    settings = {
      nodeUrl: "https://testnet.nodes.dusk.network",
      proverUrl: "https://testnet.provers.dusk.network",
      archiverUrl: "https://testnet.nodes.dusk.network",
      chainId: 2,
    };

    // Invalid expected shape / unknown field -> -32602
    await expect(
      handleRpc(origin, {
        method: "dusk_signMessage",
        params: { message: "0x68656c6c6f" },
        expected: { chainId: "dusk:2", extra: "nope" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });

    // Chain mismatch fails fast BEFORE opening an approval window.
    await expect(
      handleRpc(origin, {
        method: "dusk_signMessage",
        params: { message: "0x68656c6c6f" },
        expected: { chainId: "dusk:1", account: "acct0" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.DISCONNECTED, data: { reason: "context_changed" } });
    expect(requestUserApproval).not.toHaveBeenCalled();

    // Account mismatch fails fast BEFORE opening an approval window.
    await expect(
      handleRpc(origin, {
        method: "dusk_signMessage",
        params: { message: "0x68656c6c6f" },
        expected: { chainId: "dusk:2", account: "acct1" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.DISCONNECTED, data: { reason: "context_changed" } });
    expect(requestUserApproval).not.toHaveBeenCalled();

    // Matching expected context succeeds normally.
    requestUserApproval.mockImplementationOnce(async (_kind, _origin, _params, shown) => {
      showsWallet(shown);
      return true;
    });
    await expect(
      handleRpc(origin, {
        method: "dusk_signMessage",
        params: { message: "0x68656c6c6f" },
        expected: { chainId: "dusk:2", account: "acct0" },
      })
    ).resolves.toMatchObject({ ok: true });
    expect(requestUserApproval).toHaveBeenCalledTimes(1);

    // Locked wallet unlocks into a different account -> fails inside assertApprovalContext with context_changed.
    requestUserApproval.mockClear();
    engineCall.mockClear();
    engineStatus = { isUnlocked: false, accounts: [], addresses: [], selectedAccountIndex: 0 };
    perms[origin] = {
      profileId: "account:0:otherAcct",
      accountIndex: 0,
      grants: { publicAccount: true },
      updatedAt: 1,
    };
    requestUserApproval.mockImplementationOnce(async (_kind, _origin, _params, shown) => {
      engineStatus = {
        isUnlocked: true,
        accounts: ["otherAcct"],
        addresses: ["addrOther"],
        selectedAccountIndex: 0,
      };
      showsWallet(shown);
      return true;
    });
    await expect(
      handleRpc(origin, {
        method: "dusk_signMessage",
        params: { message: "0x68656c6c6f" },
        expected: { chainId: "dusk:2", account: "acct0" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.DISCONNECTED, data: { reason: "context_changed" } });
    expect(engineCall).not.toHaveBeenCalled();

    // Every pinnable RPC method (sendTransaction, signTypedData, signAuth) must enforce request.expected.
    requestUserApproval.mockClear();
    engineCall.mockClear();
    engineStatus = { isUnlocked: true, accounts: ["acct0"], addresses: ["addr0"], selectedAccountIndex: 0 };
    perms[origin] = { accountIndex: 0, grants: { publicAccount: true } };

    for (const req of [
      {
        method: "dusk_sendTransaction",
        params: { kind: "transfer", privacy: "public", to: PUBLIC_ACCOUNT, amount: "1" },
        expected: { chainId: "dusk:1", account: "acct0" },
      },
      {
        method: "dusk_signTypedData",
        params: {
          version: 1,
          domain: { name: "Demo", version: "1", chainId: "dusk:2", verifyingContract: "0x" + "11".repeat(32) },
          types: {
            DuskTypedDataDomain: [
              { name: "name", type: "string" },
              { name: "version", type: "string" },
              { name: "chainId", type: "string" },
              { name: "verifyingContract", type: "bytes32" },
            ],
            Mail: [{ name: "body", type: "string" }],
          },
          primaryType: "Mail",
          message: { body: "hi" },
        },
        expected: { chainId: "dusk:1", account: "acct0" },
      },
      {
        method: "dusk_signAuth",
        params: { nonce: "nonce-123" },
        expected: { chainId: "dusk:2", account: "acct1" },
      },
    ]) {
      await expect(handleRpc(origin, req)).rejects.toMatchObject({
        code: ERROR_CODES.DISCONNECTED,
        data: { reason: "context_changed" },
      });
    }
    expect(requestUserApproval).not.toHaveBeenCalled();
    for (const m of ["dusk_sendTransaction", "dusk_signMessage", "dusk_signTypedData", "dusk_signAuth"]) {
      expect(engineCall).not.toHaveBeenCalledWith(m, expect.anything());
    }
  });
});
