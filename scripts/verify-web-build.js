// node scripts/verify-web-build.js https://apps.dusk.network/wallet/ [--attested] [--keep]
// Rebuild only commits reachable from this clone's branches or tags. Never
// download code by a site-supplied SHA or follow a redirect to another build.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import deployments from "../deploy/deployments.json" with { type: "json" };
import pkg from "../package.json" with { type: "json" };
import { hashFiles, MANIFEST, readWebManifest } from "./build-web.js";
import { npmCommand } from "./verify-release.js";

const repo = new URL(pkg.homepage).pathname.slice(1);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

export function sourceRefs(site, tags) {
  const network = deployments[site]?.DUSK_WEB_DEFAULT_NETWORK;
  if (!network) return [];
  if (network !== "mainnet") return ["refs/heads/main"];
  return tags.filter(tag => /^wallet-web-v[^/]*$/.test(tag)).map(tag => "refs/tags/" + tag);
}

// Reproducibility compares the built artifacts and settings, not the verifier's
// local Node or npm patch version.
export function manifestsMatch(served, rebuilt) {
  return (
    served.commit === rebuilt.commit &&
    served.version === rebuilt.version &&
    served.source === rebuilt.source &&
    served.mode === rebuilt.mode &&
    isDeepStrictEqual(served.settings, rebuilt.settings) &&
    isDeepStrictEqual(served.files, rebuilt.files)
  );
}

export const attestationArgs = (file, commit, ref) => [
  "attestation", "verify", file, "--repo", repo,
  "--signer-workflow", repo + "/.github/workflows/deploy-web.yml",
  "--source-digest", commit, "--source-ref", ref, "--deny-self-hosted-runners",
];

function verifyAttestation(site, commit, bytes) {
  const refs = sourceRefs(site, git("tag", "--points-at", commit).split("\n"));
  if (!refs.length) throw new Error("No eligible deployment ref for this site and commit");
  const dir = mkdtempSync(join(tmpdir(), "wallet-attestation-"));
  try {
    const file = join(dir, MANIFEST);
    writeFileSync(file, bytes);
    for (const ref of refs) {
      try {
        execFileSync("gh", attestationArgs(file, commit, ref), { stdio: "pipe" });
        console.log(`Verified GitHub attestation for ${commit} on ${ref}`);
        return;
      } catch (error) {
        if (ref === refs.at(-1)) throw error;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function fetchFrom(address, get = fetch) {
  const response = await get(address, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200 || !response.body) throw new Error(`${address} returned ${response.status}`);
  const limit = address.endsWith("/" + MANIFEST) ? 2 ** 21 : 2 ** 26;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`${address} is too large`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The Worker exposes index copies only at their public routes, with or
// without a slash. The browser keeps Send's query string on that first 200.
export async function compareSite(site, files, get = fetch) {
  const addresses = [];
  for (const [path, digest] of Object.entries(files)) {
    const file = new URL(path, site).href;
    if (/(^|\/)index\.html$/.test(path)) {
      const page = file.slice(0, -"index.html".length);
      addresses.push([page, digest], [page.slice(0, -1), digest]);
      if (path === "dashboard/send/index.html") addresses.push([page.slice(0, -1) + "?to=alice.dusk", digest]);
    } else {
      addresses.push([file, digest]);
    }
  }
  for (let start = 0; start < addresses.length; start += 8) {
    await Promise.all(addresses.slice(start, start + 8).map(async ([address, digest]) => {
      const bytes = await fetchFrom(address, get);
      if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`${address} differs from rebuild`);
    }));
  }
  return addresses.length;
}

async function verify(args) {
  const [address, ...rest] = args.filter(arg => arg !== "--keep" && arg !== "--attested");
  const url = URL.parse(address);
  if (!["http:", "https:"].includes(url?.protocol) || url.username || url.password || url.search || url.hash || rest.length) {
    throw new Error("Usage: node scripts/verify-web-build.js <site> [--attested] [--keep]");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const site = url.href;
  const bytes = await fetchFrom(site + MANIFEST);
  const manifest = readWebManifest(bytes, deployments[site]);
  const { commit, settings } = manifest;
  if (settings.DUSK_WEB_BASE !== url.pathname) throw new Error("Site path differs from build base");

  const known = () => git("for-each-ref", "--format=%(refname)", "--contains", commit, "refs/heads", "refs/remotes/origin", "refs/tags");
  let refs = "";
  try { refs = known(); } catch { /* Ref may be newer than this clone. */ }
  if (!refs || args.includes("--attested")) {
    git("fetch", "--quiet", "--tags", "origin");
    refs = known();
  }
  if (!refs) throw new Error(`${commit} is on no known branch or tag`);
  if (args.includes("--attested")) verifyAttestation(site, commit, bytes);

  const dir = mkdtempSync(join(tmpdir(), "wallet-web-verify-"));
  git("-c", "core.autocrlf=false", "worktree", "add", "--quiet", "--detach", dir, commit);
  try {
    const { engines } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const floor = engines?.npm?.match(/^>=\s*(\d+\.\d+\.\d+)$/)?.[1];
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(DUSK_|VITE_|NODE_ENV$|NODE_OPTIONS$)/.test(key)));
    const npm = (...npmArgs) => execFileSync(...npmCommand(floor, npmArgs), {
      cwd: dir, env: { ...env, ...settings }, stdio: "inherit",
    });
    if (manifest.node !== process.version) {
      console.warn(`The site was built with Node ${manifest.node}, not ${process.version}.`);
    }
    console.log(`Rebuilding ${commit} (${manifest.version}) in ${dir}`);
    npm("ci", "--ignore-scripts", "--no-audit", "--no-fund");
    npm("run", "build:web");
    const build = join(dir, "dist-web");
    const rebuilt = readWebManifest(readFileSync(join(build, MANIFEST)), settings);
    if (manifest.npm !== rebuilt.npm) {
      console.warn(`The site was built with npm ${manifest.npm}, rebuilt with npm ${rebuilt.npm}.`);
    }
    const files = hashFiles(build);
    if (!manifestsMatch(manifest, rebuilt) || !isDeepStrictEqual(files, manifest.files)) {
      throw new Error("Served manifest differs from clean build");
    }
    const count = await compareSite(site, files);
    const containing = refs.split("\n").filter(Boolean).join(", ");
    console.log(`All ${count} addresses match the build of ${commit} (${containing}).`);
    if (!args.includes("--attested")) {
      console.log("Pass --attested to also verify GitHub build provenance for this manifest.");
    }
  } finally {
    if (args.includes("--keep")) console.log(`Kept rebuild in ${dir}`);
    else git("worktree", "remove", "--force", dir);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  verify(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
