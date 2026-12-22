import { defineConfig } from "vite";
import { packagedPublicAssetsPlugin } from "./vite.extension.js";
import { walletChunks } from "./vite.chunks.js";
import { localW3sperAlias, w3sperStreamCompat } from "./vite.local-w3sper.js";

// Frontend build for Tauri desktop/mobile.
//
// Key differences vs the extension build:
// - Only one entrypoint is required (the wallet UI)
// - No background/contentScript/inpage/offscreen bundles

export default defineConfig({
  plugins: [w3sperStreamCompat(), packagedPublicAssetsPlugin()],
  resolve: {
    alias: localW3sperAlias(),
  },
  define: {
    __DUSK_BACKEND__: JSON.stringify("local"),
    __DUSK_TARGET__: JSON.stringify("tauri"),
  },
  build: {
    outDir: "dist-tauri",
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: {
        popup: "src/popup.js",
      },
      output: {
        ...walletChunks,
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
