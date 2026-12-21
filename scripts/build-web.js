import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import pkg from "../package.json" with { type: "json" };

export const MANIFEST = "build-manifest.json";

// Hash the final bytes, including route copies and minified public styles.
export function hashFiles(root) {
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => {
      if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in web build: ${entry.name}`);
      return entry.isFile();
    })
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter(path => path !== MANIFEST)
    .sort();
  return Object.fromEntries(paths.map(path => [
    path, createHash("sha256").update(readFileSync(join(root, path))).digest("hex"),
  ]));
}

export function writeWebManifest(root, mode, settings) {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const manifest = {
    version: pkg.version,
    commit,
    source: `${pkg.homepage}/tree/${commit}`,
    mode,
    node: process.version,
    npm: process.env.npm_config_user_agent?.match(/^npm\/(\S+)/)?.[1] ?? execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
    settings,
    files: hashFiles(root),
  };
  writeFileSync(join(root, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
}

// A deployed manifest is untrusted. Only these two settings may enter the
// rebuild environment, and no path may leave the site's base.
export function readWebManifest(bytes, expected) {
  const manifest = JSON.parse(bytes.toString());
  const { commit, version, mode, source, node, npm, settings, files } = manifest;
  const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
  if (!matches(commit, /^[a-f0-9]{40}$/) || source !== `${pkg.homepage}/tree/${commit}` ||
      !matches(version, /^\d+\.\d+\.\d+([-+][\w.-]+)?$/) || mode !== "production" ||
      !matches(node, /^v\d+\.\d+\.\d+$/) || !matches(npm, /^\d+\.\d+\.\d+$/)) {
    throw new Error("Invalid production build metadata");
  }
  if (!settings || Object.keys(settings).length !== 2 ||
      !matches(settings.DUSK_WEB_BASE, /^\/(?:(?!\.{1,2}\/)[\w.~-]+\/)*$/) ||
      !["mainnet", "testnet", "devnet"].includes(settings.DUSK_WEB_DEFAULT_NETWORK) ||
      (expected && Object.entries(expected).some(([key, value]) => settings[key] !== value))) {
    throw new Error("Invalid or mismatched web deployment settings");
  }
  if (!files || !["index.html", "connect.html", "index.js", "connect.js", "service-worker.js"].every(path => files[path]) ||
      Object.entries(files).some(([path, hash]) => path === MANIFEST ||
        !path.split("/").every(part => /^[\w~-][\w.~+-]*$/.test(part)) || !matches(hash, /^[a-f0-9]{64}$/))) {
    throw new Error("Invalid web build files");
  }
  return manifest;
}
