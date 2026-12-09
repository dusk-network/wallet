import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("background RPC imports", () => {
  it("does not import w3sper into the service worker", () => {
    for (const file of ["rpc.js", "../shared/dappRpc.js"]) {
      const source = readFileSync(resolve(__dirname, file), "utf8");
      expect(source, file).not.toContain("@dusk/w3sper");
      expect(source, file).not.toContain("ProfileGenerator");
      expect(source, file).not.toContain("walletEngine");
    }
  });
});
