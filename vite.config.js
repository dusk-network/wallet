import { extensionConfig } from "./vite.extension.js";

export default extensionConfig({
  target: "chrome",
  engineHost: "offscreen",
  outDir: "dist",
  define: process.env.DUSK_ENGINE_DEBUG === "1" ? { "globalThis.__DUSK_ENGINE_DEBUG__": "true" } : {},
});
