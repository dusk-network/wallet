import { readFile } from "node:fs/promises";
import path from "node:path";
import { networks } from "@dusk-network/networks";
import { describe, expect, it } from "vitest";
import { exuSandboxWorkerPlugin, w3sperOwnedWorkerPlugin } from "../vite.extension-workers.js";
import chromeConfig from "../vite.config.js";
import firefoxConfig from "../vite.firefox.config.js";
import webConfig from "../vite.web.config.js";

const EXU_SANDBOX = path.resolve(process.cwd(), "node_modules/@jsr/dusk__exu/src/sandbox/mod.js");

describe("the offer on the web wallet", () => {
  it("runs on each network's web wallet, in both builds, and nowhere else", async () => {
    const send = Object.values(networks).flatMap((n) => (n.apps.wallet ? [`${n.apps.wallet}/*`] : []));
    expect(send.length).toBeGreaterThan(0);
    for (const file of [["public", "manifest.json"], ["config", "manifest.firefox.json"]]) {
      const { content_scripts: scripts } = JSON.parse(await readFile(path.resolve(process.cwd(), ...file), "utf8"));
      expect(scripts.find((s) => s.js.includes("requestLinkOffer.js")).matches.sort()).toEqual([...send].sort());
    }
    for (const config of [chromeConfig, firefoxConfig]) expect(config.build.rollupOptions.input.requestLinkOffer).toBe("src/requestLinkOffer.js");
    // A classic script: no static imports in what's bundled, and nothing declared
    // at its top, which the extension's other content script shares.
    const script = await readFile(path.resolve(process.cwd(), "src", "requestLinkOffer.js"), "utf8");
    expect(script).not.toMatch(/^\s*import\s/m);
    expect(script).not.toMatch(/^(const|let|var|class|function)\s/m);
  });
});

describe("the Android app and the web wallet's request links", () => {
  // Lena's, Chen's and Sofía's: a request link shared from the app, or opened from a chat, opened the web wallet in a
  // browser, whose page led with "Open in Firefox", though the Dusk app was installed.
  it("claims testnet's, verified against the web wallet's own assetlinks.json, and keeps dusk: links", async () => {
    const config = JSON.parse(await readFile(path.resolve(process.cwd(), "apps", "tauri", "src-tauri", "tauri.conf.json"), "utf8"));
    const wallet = new URL(networks.testnet.apps.wallet);
    expect(config.identifier).toBe("network.dusk.wallet");
    expect(config.plugins["deep-link"].mobile).toEqual([
      { scheme: ["dusk"], appLink: false },
      { scheme: ["https"], host: wallet.host, pathPrefix: [`${wallet.pathname}/dashboard/send`], appLink: true },
    ]);
  });
});

describe("what a site can load of the extension's own files", () => {
  it("is nothing in Chrome, and in Firefox the provider script its content script injects, so no site can tell the build by its files", async () => {
    // Marek's: a page that never connected fetched chunks/strings.js and loaded chunks/core.js; a hash of them names the build.
    const manifest = async (...file) => JSON.parse(await readFile(path.resolve(process.cwd(), ...file), "utf8"));
    const chrome = await manifest("public", "manifest.json");
    const firefox = await manifest("config", "manifest.firefox.json");
    expect(chrome.web_accessible_resources ?? []).toEqual([]);
    expect(firefox.web_accessible_resources.flatMap((entry) => entry.resources)).toEqual(["inpage.js"]);
    // The one it injects, into a page as a script of the page's: in Chrome, the provider runs in the page's world from the manifest.
    const content = await readFile(path.resolve(process.cwd(), "src", "contentScript.js"), "utf8");
    expect([...content.matchAll(/runtimeGetURL\("([^"]+)"\)/g)].map(([, file]) => file)).toEqual(["inpage.js"]);
    expect(chrome.content_scripts.find((entry) => entry.js.includes("inpage.js"))?.world).toBe("MAIN");
  });
});

describe("Firefox for Android", () => {
  // Marek's: Firefox let no add-on page empty the clipboard without clipboardWrite, so a pasted recovery phrase
  // stayed there for any page to read. Firefox's build asks for it; Chrome's, which lets the paste's own gesture
  // write, doesn't.
  it("asks Firefox alone for clipboardWrite, to take a pasted recovery phrase off the clipboard", async () => {
    const firefox = JSON.parse(await readFile(path.resolve(process.cwd(), "config", "manifest.firefox.json"), "utf8"));
    const chrome = JSON.parse(await readFile(path.resolve(process.cwd(), "public", "manifest.json"), "utf8"));
    expect(firefox.permissions).toContain("clipboardWrite");
    expect(chrome.permissions).not.toContain("clipboardWrite");
  });

  it("is declared, from the version that reads what data the add-on collects, so it can be listed for phones", async () => {
    const firefox = JSON.parse(await readFile(path.resolve(process.cwd(), "config", "manifest.firefox.json"), "utf8"));
    expect(firefox.browser_specific_settings.gecko_android).toEqual({ strict_min_version: "142.0" });
    expect(firefox.browser_specific_settings.gecko.data_collection_permissions).toBeTruthy();
  });
});

describe("extension worker build config", () => {
  it("configures extension-hosted workers for Chrome and Firefox builds", async () => {
    const plugin = await readFile(
      path.resolve(process.cwd(), "vite.extension-workers.js"),
      "utf8"
    );
    const walletEngine = await readFile(
      path.resolve(process.cwd(), "src", "shared", "walletEngine.js"),
      "utf8"
    );
    const chromeManifest = JSON.parse(
      await readFile(path.resolve(process.cwd(), "public", "manifest.json"), "utf8")
    );
    const firefoxManifest = JSON.parse(
      await readFile(path.resolve(process.cwd(), "config", "manifest.firefox.json"), "utf8")
    );

    expect(plugin).toContain("@dusk/w3sper/src/network/syncer/address.js");
    expect(plugin).toContain("owned-note workers are disabled");
    expect(plugin).toContain("streamCanceled");
    expect(plugin).toContain("cancelSource(reason)");
    expect(plugin).toContain("dusk__exu/src/sandbox/mod.js");
    expect(plugin).toContain("exu-sandbox-worker.js");
    const named = (config) => config.plugins.map((p) => p.name);
    const workers = [w3sperOwnedWorkerPlugin().name, exuSandboxWorkerPlugin().name];
    expect(named(chromeConfig)).toEqual(expect.arrayContaining(workers));
    expect(named(firefoxConfig)).toEqual(expect.arrayContaining([...workers, "dusk-firefox-manifest"]));
    // Each browser's own place for the engine, and its own folder.
    const built = ({ build, define }) => [build.outDir, define.__DUSK_BACKEND__, define.__DUSK_TARGET__, define.__DUSK_ENGINE_HOST__].join(" ");
    expect(built(chromeConfig)).toBe('dist "extension" "chrome" "offscreen"');
    expect(built(firefoxConfig)).toBe('dist-firefox "extension" "firefox" "enginePage"');
    expect(walletEngine).toContain("ownershipWorkers: 1");
    expect(walletEngine).toContain("createAddressSyncer(network)");
    expect(chromeManifest.content_security_policy.extension_pages).toContain("worker-src 'self'");
    expect(firefoxManifest.content_security_policy.extension_pages).toContain("worker-src 'self'");
  });

  it("starts exu's worker from the extension's own file, and on the web from one named by its content", async () => {
    const source = await readFile(EXU_SANDBOX, "utf8");
    const emitted = [];
    const context = { emitFile: (file) => emitted.push(file) && "ref1" };
    const urlOf = (plugin) => plugin.transform.call(context, source, EXU_SANDBOX).code.match(/const workerUrl = (.*);/)[1];
    expect(urlOf(exuSandboxWorkerPlugin())).toBe('(globalThis.browser ?? globalThis.chrome).runtime.getURL("exu-sandbox-worker.js")');
    expect(emitted).toEqual([]);
    expect(urlOf(webConfig().plugins.find((p) => p.name === exuSandboxWorkerPlugin().name))).toBe("import.meta.ROLLUP_FILE_URL_ref1");
    expect(emitted).toEqual([{ type: "asset", name: "exu-sandbox-worker.js", source: await readFile("public/exu-sandbox-worker.js") }]);
    expect(webConfig().build.rollupOptions.output.assetFileNames).toBe("assets/[name]-[hash][extname]");
  });

  it("rewrites the installed W3sper address syncer stream for extension cancellation", async () => {
    const sourcePath = path.resolve(
      process.cwd(),
      "node_modules",
      "@dusk",
      "w3sper",
      "src",
      "network",
      "syncer",
      "address.js"
    );
    const source = await readFile(sourcePath, "utf8");
    const result = w3sperOwnedWorkerPlugin().transform(source, sourcePath);

    expect(result).toBeTruthy();
    expect(result.code).toContain("owned-note workers are disabled in extension builds");
    expect(result.code).not.toContain("./owned_worker.js?worker&url");
    expect(result.code).not.toContain('new URL("./owned_worker.js", import.meta.url)');
    expect(result.code).toContain("let streamCanceled = false");
    expect(result.code).toContain("const cancelSource = async (reason)");
    expect(result.code).toContain("await reader.cancel(reason)");
    expect(result.code).toContain("if (streamCanceled)");
    expect(result.code).toContain("return cancelSource(reason)");
    expect(result.code).not.toContain("closed readable stream");
  });
});
