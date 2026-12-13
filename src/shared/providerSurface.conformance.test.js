import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DAPP_DISCOVERY_EVENTS,
  DAPP_DISCOVERY_INFO_FIELDS,
  DAPP_RPC_METHODS,
  DAPP_TOMBSTONED_METHODS,
} from "./providerSurface.js";

function uniqSorted(arr) {
  return [...new Set(arr)].sort();
}

function extractDocMethods(markdown) {
  const out = [];
  for (const line of String(markdown).split(/\r?\n/)) {
    const m = line.match(/^###\s+`(dusk_[^`]+)`\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

function extractSdkReadmeMethods(markdown) {
  const out = [];
  for (const line of String(markdown).split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+`(dusk_[^`]+)`\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

function extractMarkdownTableMethods(markdown) {
  const out = [];
  for (const line of String(markdown).split(/\r?\n/)) {
    const m = line.match(/^\|\s*`(dusk_[^`]+)`\s*\|/);
    if (m) out.push(m[1]);
  }
  return out;
}

function extractSectionBacktickedBullets(markdown, sectionTitle) {
  const lines = String(markdown).split(/\r?\n/);
  const out = [];
  let inSection = false;

  for (const line of lines) {
    if (line === `## ${sectionTitle}`) {
      inSection = true;
      continue;
    }

    if (inSection && /^##\s+/.test(line)) break;
    if (!inSection) continue;

    const m = line.match(/^\s*-\s+`([^`]+)`\s*$/);
    if (m) out.push(m[1]);
  }

  return out;
}

function extractRpcSwitchCases(jsSource) {
  const out = [];
  const re = /\bcase\s+"([^"]+)"\s*:/g;
  const s = String(jsSource);
  for (;;) {
    const m = re.exec(s);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

function extractStringConstantAssignments(jsSource) {
  const out = [];
  const re = /\bconst\s+[A-Z0-9_]+\s*=\s*"([^"]+)"/g;
  const s = String(jsSource);
  for (;;) {
    const m = re.exec(s);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

function extractQuotedObjectKeys(jsSource, objectName) {
  const out = [];
  const block = String(jsSource).match(new RegExp(`${objectName}\\s*=\\s*Object\\.freeze\\s*\\(\\s*\\{([\\s\\S]*?)\\}\\s*\\)`));
  if (!block) return out;
  const re = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/gm;
  for (;;) {
    const m = re.exec(block[1]);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

describe("Provider Surface Conformance", () => {
  it("docs/provider-api.md matches src/shared/providerSurface.js", async () => {
    const docPath = path.resolve(process.cwd(), "docs", "provider-api.md");
    const md = await readFile(docPath, "utf8");
    const docMethods = uniqSorted(extractDocMethods(md));
    const canonical = uniqSorted(DAPP_RPC_METHODS);
    expect(docMethods).toEqual(canonical);
  });

  it("docs/provider-api.md discovery section matches canonical discovery events and metadata fields", async () => {
    const docPath = path.resolve(process.cwd(), "docs", "provider-api.md");
    const md = await readFile(docPath, "utf8");

    expect(uniqSorted(extractSectionBacktickedBullets(md, "Discovery").filter((v) => v.startsWith("dusk:")))).toEqual(
      uniqSorted(DAPP_DISCOVERY_EVENTS)
    );
    expect(
      uniqSorted(
        extractSectionBacktickedBullets(md, "Discovery").filter((v) => !v.startsWith("dusk:"))
      )
    ).toEqual(uniqSorted(DAPP_DISCOVERY_INFO_FIELDS));
  });

  it("src/shared/dappRpc.js (behind background/rpc.js) implements all canonical dApp RPC methods", async () => {
    const rpcPath = path.resolve(process.cwd(), "src", "shared", "dappRpc.js");
    const js = await readFile(rpcPath, "utf8");
    const impl = new Set(extractRpcSwitchCases(js));
    for (const m of DAPP_RPC_METHODS) {
      expect(impl.has(m)).toBe(true);
    }
  });

  it("does not advertise raw BLS digest signing on the public provider surface", async () => {
    // dusk_signBlsDigest is a raw-digest signing oracle: it must never be
    // reachable from a dApp, whether via the canonical method list or as a
    // live switch case in the RPC handler. See "Close the raw-digest
    // signing oracle" hardening work.
    const rpcPath = path.resolve(process.cwd(), "src", "shared", "dappRpc.js");
    const js = await readFile(rpcPath, "utf8");
    const impl = new Set(extractRpcSwitchCases(js));

    expect(DAPP_RPC_METHODS).not.toContain("dusk_signBlsDigest");
    expect(impl.has("dusk_signBlsDigest")).toBe(false);
  });

  it("handleRpc gates on the canonical method list before dispatching", async () => {
    // Behavioural tests cannot distinguish the allowlist from the switch's
    // `default:` case, since today both answer METHOD_NOT_FOUND — the allowlist
    // earns its keep on cases added *later*, which `default:` would not catch
    // because they would match a case. Assert it structurally instead.
    const rpcPath = path.resolve(process.cwd(), "src", "shared", "dappRpc.js");
    const js = await readFile(rpcPath, "utf8");

    const guardAt = js.indexOf("DAPP_RPC_METHODS.includes(method)");
    const switchAt = js.indexOf("switch (method)");

    expect(guardAt).toBeGreaterThan(-1);
    expect(switchAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(switchAt);
  });

  it("every dusk_ switch case in rpc.js is either canonical or explicitly tombstoned", async () => {
    // The RPC handler rejects any method that is on neither list before it reaches
    // the switch, so a case that is on neither is dead code — and, before the
    // allowlist existed, was silently public. Keep the two views in agreement.
    const rpcPath = path.resolve(process.cwd(), "src", "shared", "dappRpc.js");
    const js = await readFile(rpcPath, "utf8");
    const reachable = new Set([...DAPP_RPC_METHODS, ...DAPP_TOMBSTONED_METHODS]);
    const orphans = extractRpcSwitchCases(js)
      .filter((c) => c.startsWith("dusk_"))
      .filter((c) => !reachable.has(c));

    expect(orphans).toEqual([]);
  });

  it("tombstoned methods are refused, not advertised, and still have a handler", async () => {
    const rpcPath = path.resolve(process.cwd(), "src", "shared", "dappRpc.js");
    const js = await readFile(rpcPath, "utf8");
    const impl = new Set(extractRpcSwitchCases(js));

    for (const method of DAPP_TOMBSTONED_METHODS) {
      // Absent from the supported surface, so it never reaches docs or capabilities.
      expect(DAPP_RPC_METHODS).not.toContain(method);
      // Present as a case, so the caller gets the specific reason for the refusal
      // rather than a misleading "Unknown method".
      expect(impl.has(method)).toBe(true);
    }
  });

  it("src/inpage.js implements the canonical discovery events and provider metadata fields", async () => {
    const inpagePath = path.resolve(process.cwd(), "src", "inpage.js");
    const js = await readFile(inpagePath, "utf8");

    const assignedConstants = new Set(extractStringConstantAssignments(js));
    for (const eventName of DAPP_DISCOVERY_EVENTS) {
      expect(assignedConstants.has(eventName)).toBe(true);
    }

    const metadataFields = uniqSorted(extractQuotedObjectKeys(js, "walletInfo"));
    expect(metadataFields).toEqual(uniqSorted(DAPP_DISCOVERY_INFO_FIELDS));
  });

  it("SDK discovery spec matches the canonical discovery events and metadata fields (when available)", async () => {
    const specPath = path.resolve(process.cwd(), "..", "dusk-wallet-sdk", "docs", "wallet-discovery.md");
    let md;
    try {
      md = await readFile(specPath, "utf8");
    } catch {
      return;
    }

    expect(uniqSorted(extractSectionBacktickedBullets(md, "Events"))).toEqual(
      uniqSorted(DAPP_DISCOVERY_EVENTS)
    );
    expect(uniqSorted(extractSectionBacktickedBullets(md, "Wallet Metadata"))).toEqual(
      uniqSorted(DAPP_DISCOVERY_INFO_FIELDS)
    );
  });

  it("SDK README method list matches canonical provider surface (when available)", async () => {
    const sdkReadmePath = path.resolve(process.cwd(), "..", "dusk-wallet-sdk", "README.md");
    let md;
    try {
      md = await readFile(sdkReadmePath, "utf8");
    } catch {
      // Allow running tests without the SDK repo checked out.
      return;
    }
    const sdkMethods = uniqSorted(extractSdkReadmeMethods(md));
    const canonical = uniqSorted(DAPP_RPC_METHODS);
    expect(sdkMethods).toEqual(canonical);
  });

  it("wallet README uses the current profile API in public dApp examples", async () => {
    const readmePath = path.resolve(process.cwd(), "README.md");
    const md = await readFile(readmePath, "utf8");

    expect(md).toContain("dusk_requestProfiles");
    expect(md).toContain("profilesChanged");
    expect(md).toContain('import { createDuskWallet } from "@dusk/connect"');
    expect(md).not.toContain("providers[0]");
    expect(md).not.toContain("dusk_requestAccounts");
    expect(md).not.toContain("accountsChanged");
  });

  it("docs/ARCHITECTURE.md RPC table covers the canonical dApp RPC methods", async () => {
    // This table drifted once already: a method was added to the surface, to
    // provider-api.md and to SECURITY.md (both enforced below) but not here,
    // because nothing checked it. Enforce it rather than remember it.
    const docPath = path.resolve(process.cwd(), "docs", "ARCHITECTURE.md");
    const md = await readFile(docPath, "utf8");
    const tableMethods = uniqSorted(extractMarkdownTableMethods(md));

    expect(tableMethods).toEqual(uniqSorted(DAPP_RPC_METHODS));
  });

  it("docs/SECURITY.md permission table covers the canonical dApp RPC methods", async () => {
    const docPath = path.resolve(process.cwd(), "docs", "SECURITY.md");
    const md = await readFile(docPath, "utf8");
    const tableMethods = uniqSorted(extractMarkdownTableMethods(md));

    expect(tableMethods).toEqual(uniqSorted(DAPP_RPC_METHODS));
  });

  it("docs/SECURITY.md has non-placeholder private vulnerability reporting instructions", async () => {
    const docPath = path.resolve(process.cwd(), "docs", "SECURITY.md");
    const md = await readFile(docPath, "utf8");

    expect(md).toContain("https://github.com/dusk-network/wallet/security/advisories/new");
    expect(md).not.toContain("[maintainer email]");
  });
});
