import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { hashFiles, MANIFEST, readWebManifest } from "../scripts/build-web.js";
import { WEB_PUBLIC_ROUTES } from "../src/web/routes.js";
import deployments from "./deployments.json" with { type: "json" };
import { HEADERS } from "./worker.js";

export function stage(build, site, network) {
  const expected = Object.values(deployments).find(settings => settings.DUSK_WEB_DEFAULT_NETWORK === network);
  if (!expected || expected.DUSK_WEB_BASE !== "/wallet/") throw new Error("Unknown wallet deployment");
  const { files } = readWebManifest(readFileSync(join(build, MANIFEST)), expected);
  if (!isDeepStrictEqual(files, hashFiles(build)) ||
      WEB_PUBLIC_ROUTES.some(({ path }) => files[path + "/index.html"] !== files["index.html"])) {
    throw new Error("Web build incomplete or different from its manifest");
  }

  const headers = { ...HEADERS };
  if (network !== "mainnet") headers["X-Robots-Tag"] = "noindex";
  const template = readFileSync(new URL("./headers", import.meta.url), "utf8");
  if (!template.includes("/*\n  SECURITY_HEADERS\n")) throw new Error("Missing global security header rule");
  const rules = template.replace("  SECURITY_HEADERS",
    Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`).join("\n"));

  rmSync(site, { recursive: true, force: true });
  cpSync(build, join(site, "wallet"), { recursive: true });
  writeFileSync(join(site, "_headers"), rules);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  stage(fileURLToPath(new URL("../dist-web", import.meta.url)),
    fileURLToPath(new URL("./site", import.meta.url)), process.env.NETWORK);
}
