import { defineConfig } from "vite";
import { localW3sperAlias, w3sperStreamCompat } from "./vite.local-w3sper.js";
import { exuSandboxWorkerPlugin, w3sperOwnedWorkerPlugin } from "./vite.extension-workers.js";

/**
 * The extension's build, for one browser: what Chrome's and Firefox's share.
 * @param {{ target: "chrome" | "firefox", engineHost: "offscreen" | "enginePage", outDir: string, plugins?: object[], define?: object }} opts
 */
export const extensionConfig = ({ target, engineHost, outDir, plugins = [], define = {} }) =>
  defineConfig({
    plugins: [w3sperStreamCompat(), w3sperOwnedWorkerPlugin(), exuSandboxWorkerPlugin(), ...plugins],
    resolve: {
      alias: localW3sperAlias(),
    },
    define: {
      // Build-time constant used by src/wallet/bus.js to avoid bundling the
      // local (Tauri/web) backend into the extension bundle.
      __DUSK_BACKEND__: JSON.stringify("extension"),
      __DUSK_TARGET__: JSON.stringify(target),
      __DUSK_ENGINE_HOST__: JSON.stringify(engineHost),
      ...define,
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: true,
      // We use multiple JS entrypoints so the output file names are stable.
      rollupOptions: {
        input: {
          background: "src/background.js",
          contentScript: "src/contentScript.js",
          requestLinkOffer: "src/requestLinkOffer.js",
          inpage: "src/inpage.js",
          offscreen: "src/offscreen.js",
          engine: "src/engine.js",
          popup: "src/popup.js",
          notification: "src/notification.js",
        },
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name].js",
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
  });
