import { defineConfig } from "vitest/config";
import { localW3sperAlias } from "./vite.local-w3sper.js";

export default defineConfig({
  // DUSK_W3SPER_LOCAL=<w3sper.js checkout> runs the tests against that W3sper,
  // as the builds do (vite.local-w3sper.js).
  resolve: {
    alias: localW3sperAlias(),
  },
  test: {
    // Run tests in node environment (no browser DOM needed for these utils)
    environment: "node",
    // In English unless a test says otherwise, whatever the machine's language.
    env: { LC_ALL: "en_US.UTF-8", LANG: "en_US.UTF-8", LANGUAGE: "en" },
    setupFiles: ["./src/shared/fixtures/language.js"],
    // Include test files
    include: ["src/**/*.test.js", "scripts/**/*.test.js"],
    // Enable globals like describe, it, expect without imports (optional)
    globals: false,
  },
});
