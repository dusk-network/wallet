import fs from "node:fs";
import path from "node:path";
import { defineConfig, transformWithEsbuild } from "vite";
import { walletChunks } from "./vite.chunks.js";
import { localW3sperAlias, w3sperStreamCompat } from "./vite.local-w3sper.js";
import { exuSandboxWorkerPlugin, w3sperOwnedWorkerPlugin } from "./vite.extension-workers.js";

export function packagedPublicAssetsPlugin(files = ["ui.css", "notification.css"]) {
  let outDir = "dist";
  return {
    name: "dusk-packaged-public-assets",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    async closeBundle() {
      // Only the standalone site needs to retire the former site's registration.
      fs.rmSync(path.resolve(outDir, "service-worker.js"), { force: true });
      for (const rel of files) {
        const file = path.resolve(outDir, rel);
        if (!fs.existsSync(file)) continue;
        const { code } = await transformWithEsbuild(fs.readFileSync(file, "utf8"), rel, { loader: "css", minify: true });
        fs.writeFileSync(file, code);
      }
    },
  };
}

/**
 * The extension's build, for one browser: what Chrome's and Firefox's share.
 * @param {{ target: "chrome" | "firefox", engineHost: "offscreen" | "enginePage", outDir: string, plugins?: object[], define?: object }} opts
 */
export const extensionConfig = ({ target, engineHost, outDir, plugins = [], define = {} }) =>
  defineConfig({
    plugins: [w3sperStreamCompat(), w3sperOwnedWorkerPlugin(), exuSandboxWorkerPlugin(), packagedPublicAssetsPlugin(), ...plugins],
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
          ...walletChunks,
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name].js",
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
  });
