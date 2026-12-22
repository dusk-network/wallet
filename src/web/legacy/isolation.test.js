import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// Run after the production builds. A source-only checkout has no bundles.
for (const dir of ["dist", "dist-firefox", "dist-tauri"]) {
  it.skipIf(!existsSync(dir))(`keeps legacy recovery out of ${dir}`, () => {
    const files = readdirSync(dir, { recursive: true }).filter(file => /\.m?js(?:\.map)?$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = readFileSync(join(dir, file), "utf8");
      expect(code.match(/web-wallet-|@dusk-network\/kept-sends|dusk_web_legacy_migration|WEB_LEGACY_MIGRATION|legacyPendingSends|legacyLandedSends|DUSK_UI_IMPORT_REMAINING|wallet_add_remaining|Bridge \/ Migrate/), file).toBeNull();
    }
  });
}
