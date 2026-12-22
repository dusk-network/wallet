import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stage } from "../deploy/stage.js";
import { WEB_PUBLIC_ROUTES } from "../src/web/routes.js";
import { MANIFEST, readWebManifest, writeWebManifest } from "./build-web.js";
import { attestationArgs, compareSite, fetchFrom, manifestsMatch, sourceRefs } from "./verify-web-build.js";

const site = "https://apps.testnet.dusk.network/wallet/";
const main = "https://apps.dusk.network/wallet/";
const entries = ["index.html", "connect.html", "index.js", "connect.js", "theme-init.js", "service-worker.js",
  "ui.css", "notification.css", ...WEB_PUBLIC_ROUTES.map(({ path }) => path + "/index.html")];
const hashed = ["chunks/app-B7W9s4i1.js", "assets/logo-V38N.png", "assets/exu-sandbox-worker-CZ0dWZKn.js", "wallet_core-1.7.1.wasm"];
let root;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

function fixture(network = "testnet") {
  root = mkdtempSync(join(tmpdir(), "web-stage-"));
  const build = join(root, "dist-web");
  const dest = join(root, "site");
  for (const path of [...entries, ...hashed]) {
    const file = join(build, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, path.endsWith("index.html") ? "page" : path);
  }
  writeWebManifest(build, "production", { DUSK_WEB_BASE: "/wallet/", DUSK_WEB_DEFAULT_NETWORK: network });
  const manifest = readWebManifest(readFileSync(join(build, MANIFEST)));
  return { build, dest, manifest };
}

it.each(["testnet", "devnet", "mainnet"])("stages only the verified %s build without duplicate _headers", network => {
  const { build, dest, manifest } = fixture(network);
  expect(manifest.files[MANIFEST]).toBeUndefined();
  expect(manifest.files["index.html"]).toBe(createHash("sha256").update("page").digest("hex"));
  stage(build, dest, network);
  expect(readFileSync(join(dest, "wallet", MANIFEST))).toEqual(readFileSync(join(build, MANIFEST)));
  expect(existsSync(join(dest, "_headers"))).toBe(false);
});

it("refuses a missing, mismatched or stale manifest before replacing the site", () => {
  const { build, dest, manifest } = fixture();
  const run = (network = "testnet") => stage(build, dest, network);
  run();
  expect(() => run("mainnet")).toThrow(/settings/);
  expect(() => run("unknown")).toThrow(/deployment/);
  writeFileSync(join(build, "index.js"), "changed");
  expect(() => run()).toThrow(/different/);
  expect(readFileSync(join(dest, "wallet/index.js"), "utf8")).toBe("index.js");
  writeFileSync(join(build, MANIFEST), JSON.stringify({ ...manifest, settings: { ...manifest.settings, DUSK_WEB_BASE: "/" } }));
  expect(() => run()).toThrow(/settings/);
  rmSync(join(build, MANIFEST));
  expect(() => run()).toThrow(/build-manifest/);
});

it("rejects untrusted environment overrides, file paths, hashes and source metadata", () => {
  const { manifest } = fixture();
  for (const patch of [
    { commit: "main" }, { source: "https://other.example" }, { mode: "dev" }, { version: null },
    { settings: { ...manifest.settings, NODE_OPTIONS: "--version" } },
    { settings: { ...manifest.settings, DUSK_WEB_BASE: "/../" } },
    { settings: { ...manifest.settings, DUSK_WEB_DEFAULT_NETWORK: "local" } },
    { files: {} }, { files: { ...manifest.files, "../extra": "a".repeat(64) } },
    { files: { ...manifest.files, "index.js": "bad" } },
  ]) expect(() => readWebManifest(JSON.stringify({ ...manifest, ...patch }))).toThrow();
});

it("allows clean rebuilds across different Node/npm patch versions while rejecting file or metadata drift", () => {
  const { manifest } = fixture();
  expect(manifestsMatch(manifest, { ...manifest, node: "v24.99.0", npm: "11.99.0" })).toBe(true);
  expect(manifestsMatch(manifest, { ...manifest, version: "9.9.9" })).toBe(false);
  expect(manifestsMatch(manifest, { ...manifest, commit: "a".repeat(40) })).toBe(false);
  expect(manifestsMatch(manifest, { ...manifest, settings: { ...manifest.settings, DUSK_WEB_DEFAULT_NETWORK: "mainnet" } })).toBe(false);
  expect(manifestsMatch(manifest, { ...manifest, files: { ...manifest.files, "index.js": "b".repeat(64) } })).toBe(false);
});

it("checks both route spellings, query-bearing Send and exact assets without following redirects", async () => {
  const digest = createHash("sha256").update("page").digest("hex");
  const files = { "dashboard/send/index.html": digest, "connect.html": digest };
  const get = vi.fn(async () => new Response("page"));
  expect(await compareSite(site, files, get)).toBe(4);
  expect(get.mock.calls.map(([url]) => url)).toEqual([
    site + "dashboard/send/", site + "dashboard/send", site + "dashboard/send?to=alice.dusk", site + "connect.html",
  ]);
  expect(get.mock.calls.every(([, options]) => options.redirect === "error")).toBe(true);
  await expect(fetchFrom(site, async () => Response.redirect(main))).rejects.toThrow(/302/);
  await expect(compareSite(site, files, async () => new Response("wrong"))).rejects.toThrow(/differs/);
});

it("binds attestations to the gated deployment workflow, source commit and wallet-web-v* tags only", () => {
  const tags = ["v1", "wallet-web-v2", "web-wallet-v1", "wallet-web-v2/other"];
  expect(sourceRefs(site, tags)).toEqual(["refs/heads/main"]);
  expect(sourceRefs(main, tags)).toEqual(["refs/tags/wallet-web-v2"]);
  expect(sourceRefs("https://preview.example/", tags)).toEqual([]);
  expect(attestationArgs("file", "commit", "ref")).toEqual([
    "attestation", "verify", "file", "--repo", "dusk-network/wallet", "--signer-workflow",
    "dusk-network/wallet/.github/workflows/deploy-web.yml", "--source-digest", "commit",
    "--source-ref", "ref", "--deny-self-hosted-runners",
  ]);
  const workflow = readFileSync(new URL("../.github/workflows/deploy-web.yml", import.meta.url), "utf8");
  const gate = workflow.split("    if: >-")[1].split("    strategy:")[0].trim().replace(/\s+/g, " ");
  expect(gate).toBe("(github.ref == 'refs/heads/main' && vars.DEPLOY_WEB_TESTNET == 'true') || " +
    "(github.ref_type == 'tag' && startsWith(github.ref_name, 'wallet-web-v') && vars.DEPLOY_WEB_MAINNET == 'true')");
  expect(workflow).toContain(`github.ref_type == 'tag' && '["mainnet"]' || '["testnet", "devnet"]'`);
  expect(workflow).toContain("subject-path: dist-web/build-manifest.json");
});
