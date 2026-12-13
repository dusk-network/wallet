import fs from "node:fs";
import path from "node:path";
import { extensionConfig } from "./vite.extension.js";

const MANIFEST_PATH = path.resolve("config/manifest.firefox.json");

function manifestPlugin() {
  let outDir = "dist-firefox";
  return {
    name: "dusk-firefox-manifest",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      fs.copyFileSync(MANIFEST_PATH, path.join(outDir, "manifest.json"));
    },
  };
}

export default extensionConfig({
  target: "firefox",
  engineHost: "enginePage",
  outDir: "dist-firefox",
  plugins: [manifestPlugin()],
});
