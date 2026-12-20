// Keep large data tables and UI libraries separate. Let Rollup place their
// dependencies by usage so the popup and background stay free of engine code.
export const walletChunks = {
  onlyExplicitManualChunks: true,
  manualChunks(id) {
    if (id.includes("/node_modules/@scure/bip39/") && id.includes("/wordlists/")) return "bip39-english";
    if (id.endsWith("/@dusk-network/primitives/dist/confusables.js")) return "confusables";
    if (/\/node_modules\/tldts(?:-core)?\//.test(id)) return "tldts";
    if (/\/@dusk-network\/protocols\/dist\/(activity|export|bridge\/evm)\.js$/.test(id)) return "activity";
    if (id.includes("/node_modules/qrcode-generator/")) return "qr-encoder";
  },
};
