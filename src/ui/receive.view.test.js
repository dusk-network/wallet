import { coingecko } from "./test-helpers/prices.js";
import { ACCOUNT, SECOND as SENDER } from "./test-helpers/wallet.js";
import { click, exactly, freezeDate, restoreDom } from "./test-helpers/dom.js";
import { createLensReader } from "@duskdomains/sdk/lens-reader";
import { readPaymentLink, requestMessage } from "@dusk-network/protocols/payment-links";
import { inCurrency } from "@dusk-network/protocols/prices";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lookupPrimaryName, lookupShieldedName } from "../shared/duskNames.js";
import { qrSvgString } from "./components/QrCode.js";
import { HIDDEN_CHARACTERS_TEXT, numbersText } from "./components/SafeText.js";
import { installFakeDom, isShown, settle, typeInto, visibleText } from "./testing/fakeDom.js";
import { receiveView, requestCaption } from "./popup/views/receive.js";
import { paidAlreadyText } from "./popup/views/requests.js";
import { txDetailsView } from "./popup/views/txDetails.js";
import { activityKey } from "./popup/activity.js";
import { whenAtText } from "./popup/views/txRow.js";
import { entryOf } from "../shared/fixtures/rows.js";

// Times as the literals below write them: in UTC, whatever the machine's zone.
process.env.TZ = "UTC";

vi.mock("../shared/duskNames.js", async (importOriginal) => ({
  ...(await importOriginal()),
  lookupPrimaryName: vi.fn(),
  lookupShieldedName: vi.fn(),
}));
// chrome.storage, as a map: where the requests made here are kept.
const items = vi.hoisted(() => ({}));
vi.mock("../shared/storage.js", async (importOriginal) => ({
  ...(await importOriginal()),
  storage: {
    get: async (key) => ({ [key]: structuredClone(items[key]) }),
    set: async (patch) => Object.assign(items, structuredClone(patch)),
    remove: async (keys) => [keys].flat().forEach((key) => delete items[key]),
  },
}));
vi.mock("@duskdomains/sdk/lens-reader", async (importOriginal) => ({
  ...(await importOriginal()),
  createLensReader: vi.fn(),
}));

// A key: a request to one that isn't is refused.
const ADDRESS = "62b5giMnKSpczFSdeLAouS76DZRB6Ny755WTUbJ7sp9dXMJptfe3gknP3XRubWkT1apSZ4YPanSVFjBJBP2SV6wU";

const overview = {
  nodeUrl: "https://testnet.nodes.dusk.network",
  accounts: [ACCOUNT],
  addresses: [ADDRESS],
  selectedAccountIndex: 0,
};

let dom;

beforeEach(() => {
  dom = installFakeDom();
  vi.stubGlobal("fetch", coingecko);
  lookupPrimaryName.mockReset();
  lookupShieldedName.mockReset();
  lookupPrimaryName.mockResolvedValue(null);
  lookupShieldedName.mockResolvedValue(null);
});

afterEach(restoreDom);

// Renders Receive as the popup does, and finds the parts the tests read.
async function receive(tab, { state = { receive: { tab } }, ov = overview } = {}) {
  const actions = { render: vi.fn(async () => {}), showToast: vi.fn() };
  dom.document.body.replaceChildren(...receiveView(ov, { state, actions }));
  await settle();
  const [nameField, addressField] = dom.document.body.querySelectorAll(".receive-fields > .receive-field");
  const note = dom.document.body.querySelector(".receive-name-note");
  return {
    name: () => (isShown(nameField) ? visibleText(nameField.querySelector(".receive-field__name")) : ""),
    address: addressField.querySelector(".receive-field__address"),
    shownNote: () => (isShown(note) ? note.textContent : ""),
    // The name's copy, in its field, and the address's.
    nameCopy: nameField.querySelector("button"),
    addressCopy: dom.document.body.querySelector(".receive-copy-address"),
  };
}

// Presses a copy button: what it put on the clipboard, if anything.
async function copiedBy(button) {
  dom.clipboard.writeText.mockClear();
  await click(button);
  return dom.clipboard.writeText.mock.calls.at(-1)?.[0];
}

// The buttons by what they do, not their words: Request payment's copy, the one copy in its form; by the
// address, Share in the app (its first button that isn't a copy), and the QR's download, last.
const requestCopy = () => dom.document.body.querySelector(".receive-request button[data-label]");
const requestLinkCopy = () => dom.document.body.querySelectorAll(".receive-request button[data-label]")[1];
const addressShare = () => dom.document.body.querySelectorAll(".receive-address-actions button").find((b) => !b.hasAttribute("data-label"));
const qrDownload = () => dom.document.body.querySelectorAll(".receive-address-actions button").at(-1);

// What Copy and Share give for a request, each value written here: the line a person reads, first, led by who asks,
// holding the amount asked, exactly (none where any amount will do), the test network and the memo; then the exact
// link Send reads, last. As an extra check, the whole is in app-core's words (requestMessage).
function expectRequest(text, { amount = "", lux = null, name = null, network = "", memo = "", link }) {
  const [line = ""] = String(text).split("\n");
  expect(/(\S+)$/.exec(String(text))?.[1]).toBe(link);
  // The ask, in its own part of the line (before the memo): that amount alone, exactly; never 10.02 for 0.02.
  if (amount) expect(line.split(" · ")[0].match(/(?:[−+-]\s*)?\d[\d.,]*\s*DUSK/g) ?? []).toEqual([amount]);
  else expect(line).not.toMatch(/\d\s*DUSK/);
  if (name) expect(line.slice(0, name.length + 1)).toBe(`${name} `);
  for (const value of [network, memo].filter(Boolean)) expect(line).toMatch(exactly(value));
  expect(text).toBe(requestMessage({ lux, memo, link, name, network }));
}

function androidApp() {
  dom.document.body.dataset.runtime = "tauri";
  dom.window.matchMedia = () => ({ matches: true });
  const invoke = vi.fn(async () => null);
  dom.window.__TAURI_INTERNALS__ = { invoke };
  vi.stubGlobal("navigator", { ...globalThis.navigator, userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 6; wv) Chrome/156.0 Mobile Safari/537.36" });
  return invoke;
}

describe("receive", () => {
  it("shows the name and the whole account, and copies each", async () => {
    lookupPrimaryName.mockResolvedValue("alice.dusk");
    const view = await receive("public");
    expect(view.name()).toBe("alice.dusk");
    // All of it, to read and compare.
    expect(visibleText(view.address)).toBe(ACCOUNT);
    expect(await copiedBy(view.nameCopy)).toBe("alice.dusk");
    expect(await copiedBy(view.addressCopy)).toBe(ACCOUNT);
  });

  it("names the shielded address only when the name's record is that address", async () => {
    // The account has a name, but its phoenix_payment_endpoint is not this address.
    lookupPrimaryName.mockResolvedValue("alice.dusk");
    let view = await receive("shielded", { state: { receive: { tab: "shielded" } } });
    expect(lookupShieldedName).toHaveBeenCalledWith(ACCOUNT, ADDRESS, { nodeUrl: overview.nodeUrl });
    expect([view.name(), view.shownNote()]).toEqual(["", ""]);
    expect(visibleText(view.address)).toBe(ADDRESS);
    expect(await copiedBy(view.addressCopy)).toBe(ADDRESS);

    lookupShieldedName.mockResolvedValue("alice.dusk");
    view = await receive("shielded");
    expect(view.name()).toBe("alice.dusk");
    // Said under it: anyone can see the name, that one whole, pays this address.
    expect(view.shownNote()).toMatch(/(?<![\w.-])alice\.dusk(?![\w-])/);
    expect(await copiedBy(view.addressCopy)).toBe(ADDRESS);
  });

  it("shows and copies no name once a lookup a minute on finds it cleared", async () => {
    // The real lookups, with the lens reader standing in for the node.
    const real = await vi.importActual("../shared/duskNames.js");
    lookupPrimaryName.mockImplementation(real.lookupPrimaryName);
    const verifyPrimary = vi.fn(async () => ({ primary: { spelling: "alice.dusk" } }));
    createLensReader.mockResolvedValue({ verifyPrimary });
    vi.useFakeTimers({ toFake: ["Date"] });

    let view = await receive("public");
    await vi.waitFor(() => expect(view.name()).toBe("alice.dusk"));

    // A minute on, the account has no primary name any more.
    vi.advanceTimersByTime(61_000);
    verifyPrimary.mockResolvedValue(null);
    view = await receive("public");
    await vi.waitFor(() => expect(verifyPrimary).toHaveBeenCalledTimes(2));
    await settle();
    expect([view.name(), view.shownNote()]).toEqual(["", ""]);
    expect(await copiedBy(view.nameCopy)).toBeUndefined();
  });

  it("copies the request link from Request payment once the QR holds a request", async () => {
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "", memo: "" } };
    await receive("public", { state });
    expect(requestCopy().disabled).toBe(true);

    state.receive.amountDusk = "1.5";
    await receive("public", { state });
    expect(requestCopy().disabled).toBe(false);
    await click(requestCopy());
    // A line a person reads, then the web wallet's Send on the network it's for, which survives email and chat.
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
      amount: "1.5 DUSK",
      lux: 1_500_000_000n,
      link: `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=1.5&network=testnet`,
    });
    // The QR holds the same request, for a wallet to read.
    expect(dom.document.body.querySelector(".qr-inner").innerHTML).toBe(qrSvgString(`dusk:public-${ACCOUNT}@dusk:2?amount=1.5`));
  });

  it("copies a shielded request with its memo, and the dusk: link where the network has no web wallet", async () => {
    const state = { receive: { tab: "shielded", requestOpen: true, amountDusk: "", memo: "Factura 33" } };
    await receive("shielded", { state });
    await click(requestCopy());
    // Its memo, and no amount: any will do.
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
      memo: "Factura 33",
      link: `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ADDRESS}&memo=Factura+33&network=testnet`,
    });

    // A chain there's no file for: nothing to open, so the link a wallet reads.
    state.receive.tab = "public";
    await receive("public", { state, ov: { ...overview, nodeUrl: "https://node.example", chainId: 42 } });
    await click(requestCopy());
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], { memo: "Factura 33", link: `dusk:public-${ACCOUNT}@dusk:42?memo=Factura+33` });
  });

  it("copies a bare canonical payment link on the form that Send accepts directly, for public and shielded requests", async () => {
    const publicState = { receive: { tab: "public", requestOpen: true, amountDusk: "1.5", memo: "Factura 33" } };
    await receive("public", { state: publicState });
    expect(requestLinkCopy().disabled).toBe(false);
    const copiedPublic = await copiedBy(requestLinkCopy());
    expect(copiedPublic).toBe(`https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=1.5&memo=Factura+33&network=testnet`);
    expect(readPaymentLink(copiedPublic, { network: "dusk:2" })).toMatchObject({
      link: { to: ACCOUNT, lux: 1_500_000_000n, memo: "Factura 33", chainId: "dusk:2" },
    });

    const shieldedState = { receive: { tab: "shielded", requestOpen: true, amountDusk: "0.25", memo: "Private note" } };
    await receive("shielded", { state: shieldedState });
    const copiedShielded = await copiedBy(requestLinkCopy());
    expect(copiedShielded).toBe(`https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ADDRESS}&amount=0.25&memo=Private+note&network=testnet`);
    expect(readPaymentLink(copiedShielded, { network: "dusk:2" })).toMatchObject({
      link: { to: ADDRESS, lux: 250_000_000n, memo: "Private note", chainId: "dusk:2" },
    });
  });

  // Chen's: the request says who asks by the name given the profile here, where it has no .dusk name.
  it("copies a request with the name given the profile here, where it has no .dusk name", async () => {
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "0.02", memo: "chicken rice" } };
    await receive("public", { state, ov: { ...overview, networkName: "Testnet", accountNames: { 0: "Chen" } } });
    await click(requestCopy());
    // Who asks, for what, on which test network, and its memo.
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
      amount: "0.02 DUSK",
      lux: 20_000_000n,
      name: "Chen",
      network: "Testnet",
      memo: "chicken rice",
      link: `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=0.02&memo=chicken+rice&network=testnet`,
    });
  });

  it("asks for a network by the chain a custom node signs for", async () => {
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "1", memo: "" } };
    await receive("public", { state, ov: { ...overview, nodeUrl: "https://node.example", chainId: 1 } });
    await click(requestCopy());
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
      amount: "1 DUSK",
      lux: 1_000_000_000n,
      link: `https://apps.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=1&network=mainnet`,
    });
  });

  // Sofía's first wish for three rounds: her clients to see what they pay in their own money, euros.
  it("says what a request asks comes to in your currency on mainnet, with the price's time, the link still in DUSK, and nothing on testnet", async () => {
    vi.stubGlobal("navigator", { ...globalThis.navigator, language: "es-ES" });
    // DUSK's price as the stub above gives it, read now: its time is this.
    freezeDate(new Date("2026-11-10T09:30:00Z"));
    const quote = { at: Date.now(), currency: "EUR", price: 0.060722 };
    const shown = (selector) => {
      const el = dom.document.body.querySelector(selector);
      return el && isShown(el) ? el.textContent : "";
    };
    // 30 DUSK at 0.060722 € each, written here: ≈ 1,82 €, an estimate, with the price's time, 09:30. As an extra check,
    // app-core's words (inCurrency).
    const inEuros = (line) => {
      expect(line).toMatch(/^≈ 1,82\s€ /);
      expect(line).toMatch(exactly("09:30"));
      expect(line).toBe(inCurrency(30_000_000_000n, quote, { language: "es-ES" }).text);
    };
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "30", memo: "Factura 2026-133" } };
    await receive("public", { state, ov: { ...overview, nodeUrl: "https://nodes.dusk.network" } });
    await vi.waitFor(() => expect(shown(".receive-in-currency")).not.toBe(""));
    inEuros(shown(".receive-in-currency"));
    await click(requestCopy());
    // What's asked stays in DUSK.
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
      amount: "30 DUSK",
      lux: 30_000_000_000n,
      memo: "Factura 2026-133",
      link: `https://apps.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=30&memo=Factura+2026-133&network=mainnet`,
    });
    // The request kept in the list says it too.
    await vi.waitFor(() => expect(shown(".request-row__in-currency")).not.toBe(""));
    inEuros(shown(".request-row__in-currency"));

    // Test DUSK has no value: nothing said, nothing asked.
    coingecko.mockClear();
    await receive("public", { state });
    expect([shown(".receive-in-currency"), coingecko.mock.calls]).toEqual(["", []]);
  });

  it("asks for the amount a decimal comma writes", async () => {
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "1,5", memo: "" } };
    await receive("public", { state });
    await click(requestCopy());
    expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
      amount: "1.5 DUSK",
      lux: 1_500_000_000n,
      link: `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=1.5&network=testnet`,
    });
  });

  describe("Request payment's checks, the ones Send has", () => {
    const open = (over) => ({ receive: { tab: "public", requestOpen: true, amountDusk: "", memo: "", ...over } });
    const shown = (selector) => {
      const el = dom.document.body.querySelector(selector);
      return el && isShown(el) ? el.textContent : "";
    };
    const amountError = () => shown(".receive-amount-error");
    const meta = () => dom.document.body.querySelector(".receive-request__meta").textContent;
    const inLanguage = (language) => vi.stubGlobal("navigator", { ...globalThis.navigator, language });

    // Why, by the value the words hold: an amount of nothing (0), one that can't be read, more decimals than DUSK's 9.
    it.each([
      ["0", exactly("0")],
      ["0.000", exactly("0")],
      ["abc", /\S/],
      ["0.1234567891", exactly("9")],
    ])("won't make a link for %s, and says why, with nothing claimed above it", async (amountDusk, why) => {
      inLanguage("en-US");
      await receive("public", { state: open({ amountDusk, memo: "Lunch" }) });
      expect(amountError()).toMatch(why);
      expect(requestCopy().disabled).toBe(true);
      expect(meta()).toBe("");
    });

    // Nandini's and Chen's: the question had no buttons, and asked to retype.
    it("says an amount that could be two amounts is that, in the language's own way, with a button for each", async () => {
      // The readings it offers, a button each.
      const readings = () => dom.document.body.querySelectorAll(".receive-amount-error button");
      inLanguage("nl-NL");
      await receive("public", { state: open({ amountDusk: "1.234" }) });
      expect(readings().map(visibleText)).toEqual(["1,2340 DUSK", "1234 DUSK"]);
      expect(requestCopy().disabled).toBe(true);
      inLanguage("en-US");
      await receive("public", { state: open({ amountDusk: "1,234" }) });
      expect(readings().map(visibleText)).toEqual(["1.2340 DUSK", "1234 DUSK"]);
      expect(requestCopy().disabled).toBe(true);
      // A reading tapped: in the field, which asks nothing, and the request can go.
      await click(readings()[0]);
      expect([dom.document.body.querySelector(".receive-request input").value, amountError(), requestCopy().disabled]).toEqual(["1.2340", "", false]);
    });

    it("takes an amount still being typed, and reads it as the plain amount the link asks for", async () => {
      inLanguage("en-US");
      await receive("public", { state: open({ amountDusk: "1." }) });
      expect(amountError()).toBe("");
      await click(requestCopy());
      expectRequest(dom.clipboard.writeText.mock.calls.at(-1)[0], {
        amount: "1 DUSK",
        lux: 1_000_000_000n,
        link: `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=1&network=testnet`,
      });
    });

    it("won't make a link with a memo over 512 bytes, counted in bytes as Send counts them", async () => {
      inLanguage("en-US");
      await receive("public", { state: open({ memo: "é".repeat(257) }) });
      expect(shown(".memo-error")).toMatch(exactly("512"));
      expect(requestCopy().disabled).toBe(true);
      expect(meta()).toBe("");
      await receive("public", { state: open({ memo: "é".repeat(256) }) });
      expect(shown(".memo-error")).toBe("");
      expect(requestCopy().disabled).toBe(false);
    });

    // Marek's: a memo with a direction override read "r22 x req" in the field, and nothing said it until it was in the list.
    it("shows a memo's hidden characters as codes under the field, and what to check, before the link is copied", async () => {
      inLanguage("en-US");
      // The memo as the payer will see it, and what it flags, each in its own line.
      const memoShown = () => {
        const el = dom.document.body.querySelector(".receive-memo-shown");
        return el && isShown(el) ? { text: el.querySelector(".safe-text > span").textContent, flags: el.querySelectorAll(".safe-text__flag").map((flag) => flag.textContent) } : null;
      };
      await receive("public", { state: open({ memo: "r22 x \u202eqer" }) });
      // The override as its code, never itself, and said so: hidden characters. As an extra check, the app's own words.
      expect(memoShown().text).toBe("r22 x \\u202eqer");
      expect(memoShown().flags).toEqual([expect.stringMatching(/hidden characters/i)]);
      expect(memoShown().flags).toEqual([HIDDEN_CHARACTERS_TEXT]);
      expect(requestCopy().disabled).toBe(false);
      // A look-alike digit says to check the digits; a plain memo says nothing.
      await receive("public", { state: open({ memo: "Invoice \u09ea" }) });
      expect(memoShown()?.flags).toEqual([expect.stringMatching(/look like other digits/i)]);
      expect(memoShown()?.flags).toEqual([numbersText({ lookalikeDigits: true })]);
      await receive("public", { state: open({ memo: "Lunch" }) });
      expect(memoShown()).toBeNull();
    });

    it("says nothing with the panel closed, and claims nothing for what wouldn't do", async () => {
      inLanguage("en-US");
      await receive("public", { state: { receive: { tab: "public", requestOpen: false, amountDusk: "abc", memo: "Lunch" } } });
      expect(amountError()).toBe("");
      expect(meta()).toBe("");
      // One that would do: said to be there.
      await receive("public", { state: { receive: { tab: "public", requestOpen: false, amountDusk: "1", memo: "Lunch" } } });
      expect(meta()).not.toBe("");
    });
  });

  // Lena's: the app offered no dusk: link, which opens the app's own Send.
  it("copies the app's dusk: link in the app, of the account or of the request", async () => {
    androidApp();
    // The copy by the address that isn't the address's own.
    const appLink = () => dom.document.body.querySelectorAll(".receive-address-actions button[data-label]").find((b) => !b.classList.contains("receive-copy-address"));
    await receive("public");
    expect(await copiedBy(appLink())).toBe(`dusk:public-${ACCOUNT}@dusk:2`);
    await receive("public", { state: { receive: { tab: "public", requestOpen: true, amountDusk: "0.03", memo: "Invoice 114" } } });
    expect(await copiedBy(appLink())).toBe(`dusk:public-${ACCOUNT}@dusk:2?amount=0.03&memo=Invoice+114`);
  });

  // Sofía's, Chen's and Lena's: every QR named alike, without a label, and the message naming an older file.
  it("saves a request's QR in the app named by what it asks and when, its code the request's, the lines under it what it asks and whom it pays, and says the name Android gave it", async () => {
    freezeDate(new Date(2026, 10, 10, 4, 12));
    // A canvas that keeps what's written on it, a picture that loads, and the code each picture is drawn from.
    const written = [];
    const drawn = [];
    dom = installFakeDom({
      elements: {
        canvas: (el) => {
          el.getContext = () => ({ fillRect() {}, drawImage() {}, fillText: (text) => written.push(text), measureText: (text) => ({ width: text.length * 10 }) });
          el.toBlob = (done) => done(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
        },
      },
    });
    vi.stubGlobal("Image", class {
      set src(url) {
        setTimeout(() => this.onload?.(url));
      }
    });
    // URLs as ever (the network is read from the node's), and each picture's blob kept.
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: (blob) => (drawn.push(blob), "blob:qr"), revokeObjectURL: () => {} }));
    dom.document.body.dataset.runtime = "tauri";
    // A picture of that name is there already: Android adds " (1)".
    const invoke = vi.fn(async (cmd, args) => (cmd === "save_download" ? args.name.replace(/\.png$/, " (1).png") : null));
    dom.window.__TAURI_INTERNALS__ = { invoke };
    lookupPrimaryName.mockResolvedValue("sofiadesign.dusk");
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "0.03", memo: "Invoice 2026-114" } };
    const actions = { render: vi.fn(async () => {}), showToast: vi.fn() };
    dom.document.body.replaceChildren(...receiveView({ ...overview, networkName: "Testnet" }, { state, actions }));
    await settle();
    qrDownload().click();
    await vi.waitFor(() => expect(actions.showToast).toHaveBeenCalled());
    // Named by what it asks and when it was made, and said by the name Android saved it as, which ends what's said.
    const [, args] = invoke.mock.calls.find(([cmd]) => cmd === "save_download");
    expect(args.name).toBe("dusk-testnet-request-0.03-DUSK-Invoice-2026-114-2026-11-10-0412.png");
    const savedAs = " dusk-testnet-request-0.03-DUSK-Invoice-2026-114-2026-11-10-0412 (1).png";
    expect(actions.showToast.mock.lastCall[0].slice(-savedAs.length)).toBe(savedAs);
    // The code holds the request, as the one on screen does.
    expect(await drawn[0].text()).toBe(qrSvgString(`dusk:public-${ACCOUNT}@dusk:2?amount=0.03&memo=Invoice+2026-114`));
    // Under it, a line each, by value: the amount, and the memo, each a line of its own; the name and the account it
    // pays, together on theirs; the test network.
    expect(written).toContain("0.03 DUSK");
    expect(written).toContain("Invoice 2026-114");
    expect(written.filter((line) => exactly("26FCH7…Tck927").test(line))).toEqual(["To sofiadesign.dusk · 26FCH7…Tck927"]);
    expect(written.filter((line) => exactly("Testnet").test(line))).toHaveLength(1);
    // As an extra check, as the app lays them out (requestCaption).
    expect(written).toEqual(requestCaption({ lux: 30_000_000n, memo: "Invoice 2026-114", to: ACCOUNT, name: "sofiadesign.dusk", network: "Testnet" }).map(({ text }) => text));
  });

  // Sofía's: Share sent one bare long web link; and then the client got only a ~270-character link, no sentence.
  it("shares a request in the app as a line of who asks for what, and its link", async () => {
    const invoke = androidApp();
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "0.03", memo: "Invoice 2026-115" } };
    const actions = { render: vi.fn(async () => {}), showToast: vi.fn() };
    lookupPrimaryName.mockResolvedValue("sofiadesign.dusk");
    dom.document.body.replaceChildren(...receiveView({ ...overview, networkName: "Testnet" }, { state, actions }));
    await settle();
    // The request's own Share, beside its Copy.
    dom.document.body.querySelectorAll(".receive-request__actions button").find((b) => !b.hasAttribute("data-label")).click();
    await vi.waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "share_text")).toBe(true));
    const [, args] = invoke.mock.calls.find(([cmd]) => cmd === "share_text");
    // Who asks, for what, on which test network, and its memo; then the link Send reads.
    expectRequest(args.text, {
      amount: "0.03 DUSK",
      lux: 30_000_000n,
      name: "sofiadesign.dusk",
      network: "Testnet",
      memo: "Invoice 2026-115",
      link: `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=0.03&memo=Invoice+2026-115&network=testnet`,
    });

    // The Share by the address shares the address, the request open or not.
    invoke.mockClear();
    addressShare().click();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("share_text", expect.objectContaining({ text: ACCOUNT }), undefined));
  });

  it("starts a request over when the profile switches, rather than asking for it on the other one", async () => {
    const { switchContext } = await import("./popup/context.js");
    const state = {};
    switchContext(state);
    await receive("public", { state });
    const fields = () => dom.document.body.querySelectorAll(".receive-request .advanced-body input");
    typeInto(fields()[0], "0.03");
    typeInto(fields()[1], "Invoice 2026-081");
    Object.assign(state.receive, { requestOpen: true, amountDusk: "0.03", memo: "Invoice 2026-081" });
    await receive("public", { state, ov: { ...overview, accounts: [ACCOUNT, ADDRESS], selectedAccountIndex: 0 } });
    expect(fields().map((f) => f.value)).toEqual(["0.03", "Invoice 2026-081"]);

    // Profile 2 picked from the header: a switch, as the popup marks it.
    switchContext(state);
    await receive("public", { state, ov: { ...overview, accounts: [ACCOUNT, ADDRESS], selectedAccountIndex: 1 } });
    expect(fields().map((f) => f.value)).toEqual(["", ""]);
    expect(state.receive.requestOpen).toBe(false);
  });
});

describe("the requests made here", () => {
  const KEY = "dusk_payment_requests_v1";
  const unlocked = { ...overview, isUnlocked: true };
  const T0 = Date.UTC(2026, 10, 5, 9, 0);
  const HOUR = 3_600_000;
  // What came in, as the archive's history gives it.
  const paidIn = (hash, value, memo, at, blockHeight = 4_687_000) =>
    entryOf({ blockHeight, counterparty: SENDER, direction: "in", hash, memo, timestamp: at, value });
  const kept = (fields) => ({ at: T0, id: fields.id, lux: null, memo: "", network: "testnet", to: ACCOUNT, ...fields });
  const link = (lux, memo) => `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ACCOUNT}&amount=${lux}&memo=${memo.replaceAll(" ", "+")}&network=testnet`;
  const rows = () => dom.document.body.querySelectorAll(".request-row");
  // A request's memo, as its card shows it.
  const memoOf = (row) => row.querySelector(".request-row__memo .safe-text > span")?.textContent ?? "";
  // Its state as its badge says it: the words, as the web wallet says them (Paid, Paid twice, Check, Waiting, Not
  // checked), or what came in on one of any amount.
  const stateOf = (row) => visibleText(row.querySelector(".request-state"));
  // Its badge's tone, the app's state hook: ok for one paid in full, plain for what came in on one of any amount.
  const toneOf = (row) => row.querySelector(".request-state").className.match(/request-state--(\w+)/)?.[1] ?? "";
  // Each request listed: what it asks, and its state.
  const shown = () => rows().map((row) => ({ amount: visibleText(row.querySelector(".request-row__amount")), state: stateOf(row) }));
  // What a card says came in for it.
  const matchOf = (row) => row.querySelector(".request-row__match");
  // A time as these say it, written here (on Thu 5 Nov at 10:00, in UTC): its day and its clock, each exactly.
  const expectAt = (text, day, clock) => {
    expect(text).toMatch(exactly(day));
    expect(text).toMatch(exactly(clock));
  };
  // A card's buttons by what they are: its copy, Share in the app (the one before Remove), and Remove, last.
  const copyOf = (row) => row.querySelector(".request-row__actions button[data-label]");
  const linkCopyOf = (row) => row.querySelectorAll(".request-row__actions button[data-label]")[1];
  const actionsOf = (row) => row.querySelectorAll(".request-row__actions button");
  // The question before a request paid already goes out again, where it shows, and its first button: Copy, Share or
  // Download anyway.
  const askedIn = (where) => {
    const ask = where.querySelector(".request-paid-ask");
    return ask && isShown(ask) ? ask.querySelector(".request-paid-ask__text").textContent : "";
  };
  const anywayIn = (where) => where.querySelector(".request-paid-ask button");
  // What it asks, written here: that it was paid already, never that it wasn't, and when, Thu 5 Nov at 10:00. As an
  // extra check, the app's own words (paidAlreadyText).
  const expectAskedPaid = (text) => {
    expect(text).toMatch(/paid already/i);
    expect(text).not.toMatch(/unpaid|not paid/i);
    expectAt(text, "Thu 5 Nov", "10:00");
    expect(text).toBe(paidAlreadyText(T0 + HOUR));
  };
  // A payment's Send back: its button that isn't See payment.
  const sendBack = (payment) => payment.querySelectorAll("button").find((b) => !b.classList.contains("chain-link"));
  function requestActions(state, ov) {
    const render = vi.fn(async () => dom.document.body.replaceChildren(...receiveView(ov, { state, actions })));
    const actions = { render, showToast: vi.fn() };
    return actions;
  }

  const draw = async (state) => {
    const actions = requestActions(state, unlocked);
    await actions.render();
    await vi.waitFor(() => expect(state.requests?.loaded).toBe(true));
    await actions.render();
    return actions;
  };

  beforeEach(() => {
    for (const key of Object.keys(items)) delete items[key];
  });

  // Amélie's: Lucas's new request said "Check it's this one" of a payment she'd made two minutes before he asked.
  // Sofía's: an unpaid invoice said "Check" for an hour as another invoice of the same amount was paid.
  it("counts no payment made before a request was asked, nor one whose memo is another request's, for it", async () => {
    items[KEY] = {
      [ACCOUNT]: [
        kept({ id: "tulips", lux: "10000000", memo: "Les tulipes de dimanche", at: T0 + 2 * 60_000 }),
        kept({ id: "f101", lux: "30000000", memo: "Factura F-2026-101", at: T0 + HOUR }),
        kept({ id: "f102", lux: "30000000", memo: "Factura F-2026-102", at: T0 + HOUR + 60_000 }),
      ],
    };
    const entries = [
      // Two minutes before Lucas asked: same amount, another memo.
      paidIn("b1".repeat(32), "10000000", "Wi-Fi coupé r35", T0, 4_687_000),
      // F-2026-102 paid, the same amount as F-2026-101.
      paidIn("b2".repeat(32), "30000000", "Factura F-2026-102", T0 + 2 * HOUR, 4_687_700),
    ];
    const state = { receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    await draw(state);
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toContain("Paid"));
    // Each request by its own memo: only F-2026-102's was paid.
    const byMemo = (memo) => stateOf(rows().find((row) => memoOf(row) === memo));
    expect(["Les tulipes de dimanche", "Factura F-2026-101", "Factura F-2026-102"].map(byMemo)).toEqual(["Waiting", "Waiting", "Paid"]);
  });

  it("keeps a request as its link is copied, once, and lists it as waiting", async () => {
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "1.25", memo: "Factura 33" } };
    await draw(state);
    expect(shown()).toEqual([]);

    requestCopy().click();
    await vi.waitFor(() => expect(shown()).toHaveLength(1));
    expect(shown()).toEqual([{ amount: "1.25 DUSK", state: "Waiting" }]);
    expect(items[KEY][ACCOUNT]).toEqual([expect.objectContaining({ lux: "1250000000", memo: "Factura 33", network: "testnet", to: ACCOUNT })]);

    // The same one copied again is the same request.
    await click(requestCopy());
    expect(items[KEY][ACCOUNT]).toHaveLength(1);

    // Sofía's and Chen's: the list's Copy link gave the bare link. Its Copy request gives what the form's gave.
    const fromForm = dom.clipboard.writeText.mock.lastCall?.[0];
    expectRequest(fromForm, { amount: "1.25 DUSK", lux: 1_250_000_000n, memo: "Factura 33", link: link("1.25", "Factura 33") });
    dom.clipboard.writeText.mockClear();
    await click(copyOf(rows()[0]));
    expect(dom.clipboard.writeText.mock.calls).toEqual([[fromForm]]);
    // Saved requests also expose a bare canonical link copy that Send accepts directly.
    const fromSavedLink = await copiedBy(linkCopyOf(rows()[0]));
    expect(fromSavedLink).toBe(link("1.25", "Factura 33"));
    expect(readPaymentLink(fromSavedLink, { network: "dusk:2" })).toMatchObject({
      link: { to: ACCOUNT, lux: 1_250_000_000n, memo: "Factura 33", chainId: "dusk:2" },
    });
  });

  it("persists requests when copied via Copy payment link and copies canonical shielded links from saved cards", async () => {
    const state = { receive: { tab: "shielded", requestOpen: true, amountDusk: "0.75", memo: "Shielded invoice" } };
    await draw(state);
    expect(shown()).toEqual([]);

    const expectedShielded = `https://apps.testnet.dusk.network/wallet/dashboard/send?to=${ADDRESS}&amount=0.75&memo=Shielded+invoice&network=testnet`;
    const copied = await copiedBy(requestLinkCopy());
    expect(copied).toBe(expectedShielded);
    await vi.waitFor(() => expect(shown()).toHaveLength(1));
    expect(items[KEY][ACCOUNT]).toEqual([expect.objectContaining({ lux: "750000000", memo: "Shielded invoice", network: "testnet", to: ADDRESS })]);

    const fromSavedCard = await copiedBy(linkCopyOf(rows()[0]));
    expect(fromSavedCard).toBe(expectedShielded);
    expect(readPaymentLink(fromSavedCard, { network: "dusk:2" })).toMatchObject({
      link: { to: ADDRESS, lux: 750_000_000n, memo: "Shielded invoice", chainId: "dusk:2" },
    });
  });

  it("binds copying, confirmation, and storage to the same live validated request across debounce and async clipboard writes", async () => {
    items[KEY] = { [ACCOUNT]: [kept({ id: "paid-a", lux: "10000000", memo: "Paid A" })] };
    const entries = [paidIn("a1".repeat(32), "10000000", "Paid A", T0 + HOUR)];
    const state = {
      receive: { tab: "public", requestOpen: true, amountDusk: "0.01", memo: "Paid A" },
      activity: { key: activityKey(unlocked), entries, names: new Map() },
    };
    await draw(state);
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Paid"]));
    const form = () => dom.document.body.querySelector(".receive-request");
    const fields = () => form().querySelectorAll(".advanced-body input");

    // 1. Paid-request confirmation for A binds to A's snapshot even if inputs mutate without an input event,
    // and closes as soon as the user edits to B via input.
    await click(requestLinkCopy());
    expectAskedPaid(askedIn(form()));
    fields()[0].value = "7.7";
    fields()[1].value = "Mutated";
    form().querySelector(".request-paid-ask button").click();
    await settle();
    expect(dom.clipboard.writeText).toHaveBeenLastCalledWith(link("0.01", "Paid A"));
    expect(items[KEY][ACCOUNT]).toHaveLength(1);
    fields()[0].value = "0.01";
    fields()[1].value = "Paid A";
    dom.clipboard.writeText.mockClear();

    await click(requestLinkCopy());
    expectAskedPaid(askedIn(form()));
    typeInto(fields()[0], "2.5");
    typeInto(fields()[1], "Fresh B");
    expect(askedIn(form())).toBe("");

    // 2. Clicking Copy payment link immediately during the 100ms debounce uses the new edited values (2.5 / Fresh B), never stale 0.01 / Paid A.
    // 3. Editing the form and letting its debounce commit while copyToClipboard is awaiting still persists Fresh B (matching clipboard), never Later C.
    let resolveClipboard;
    dom.clipboard.writeText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClipboard = resolve;
        })
    );
    requestLinkCopy().click();
    expect(dom.clipboard.writeText).toHaveBeenCalledTimes(1);
    expect(dom.clipboard.writeText.mock.lastCall[0]).toBe(link("2.5", "Fresh B"));

    typeInto(fields()[0], "9.9");
    typeInto(fields()[1], "Later C");
    await new Promise((resolve) => setTimeout(resolve, 120));
    resolveClipboard();
    await vi.waitFor(() => expect(items[KEY][ACCOUNT]).toHaveLength(2));
    expect(items[KEY][ACCOUNT].map(({ lux, memo }) => ({ lux, memo }))).toContainEqual({ lux: "2500000000", memo: "Fresh B" });
    expect(items[KEY][ACCOUNT].map(({ memo }) => memo)).not.toContain("Later C");

    // 4. Editing to an invalid amount and clicking immediately during the 100ms debounce copies and persists nothing.
    dom.clipboard.writeText.mockClear();
    typeInto(fields()[0], "not-a-number");
    await click(requestLinkCopy());
    expect(dom.clipboard.writeText).not.toHaveBeenCalled();
    expect(items[KEY][ACCOUNT]).toHaveLength(2);
  });

  // Sofía's, in the app: Copy request on an invoice paid already, the form still filled in, made a second
  // request with the same invoice number, Waiting, which a client could pay again. Then Sofía's, Nandini's, Marek's
  // and Chen's: copying or sharing it said only "Copied", and the one toast that said more hid under Android's
  // clipboard preview.
  it("asks on the form before a request paid already is copied or downloaded again, copies it only on Copy anyway, and keeps no second one", async () => {
    items[KEY] = { [ACCOUNT]: [kept({ id: "a", lux: "10000000", memo: "Factura 2026-151" })] };
    const entries = [paidIn("a1".repeat(32), "10000000", "Factura 2026-151", T0 + HOUR)];
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "0.01", memo: "Factura 2026-151" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    const actions = await draw(state);
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Paid"]));
    const form = () => dom.document.body.querySelector(".receive-request");
    // Its answers: anyway, then Cancel.
    const answer = (i) => form().querySelector(".request-paid-ask").querySelectorAll("button")[i].click();

    // Nothing copied yet: asked first, on the form itself.
    dom.clipboard.writeText.mockClear();
    await click(requestCopy());
    expectAskedPaid(askedIn(form()));
    expect(dom.clipboard.writeText).not.toHaveBeenCalled();
    // Kept through a redraw; Cancel, and nothing is copied.
    await actions.render();
    expectAskedPaid(askedIn(form()));
    answer(1);
    expect(askedIn(form())).toBe("");
    expect(dom.clipboard.writeText).not.toHaveBeenCalled();
    // Copy anyway: the request it was asked with, as before, and no second request.
    await click(requestCopy());
    answer(0);
    await settle();
    expectRequest(dom.clipboard.writeText.mock.lastCall?.[0], { amount: "0.01 DUSK", lux: 10_000_000n, memo: "Factura 2026-151", link: link("0.01", "Factura 2026-151") });
    expect(askedIn(form())).toBe("");
    expect(items[KEY][ACCOUNT].map((r) => r.id)).toEqual(["a"]);
    expect(shown().map((row) => row.state)).toEqual(["Paid"]);
    // Copy payment link on the form asks before copying a paid request again too.
    dom.clipboard.writeText.mockClear();
    await click(requestLinkCopy());
    expectAskedPaid(askedIn(form()));
    expect(dom.clipboard.writeText).not.toHaveBeenCalled();
    answer(0);
    await settle();
    expect(dom.clipboard.writeText).toHaveBeenLastCalledWith(link("0.01", "Factura 2026-151"));
    expect(askedIn(form())).toBe("");
    // Its QR too: asked first.
    await click(qrDownload());
    const asks = dom.document.body.querySelectorAll(".request-paid-ask").filter(isShown);
    expect(asks).toHaveLength(1);
    expectAskedPaid(asks[0].querySelector(".request-paid-ask__text").textContent);
  });

  // Sofía's, Nandini's, Marek's and Chen's: a request in the list paid already said only "Copied" as its Copy link
  // gave it out again, and its Share sent a fresh "asks you to pay".
  it("says on a paid request's card that it was paid, and when, beside its Copy and Share, which ask first there", async () => {
    const invoke = androidApp();
    items[KEY] = { [ACCOUNT]: [kept({ id: "a", lux: "16000000", memo: "Factura 117" }), kept({ id: "b", lux: "20000000", memo: "Factura 118", at: T0 + 30_000 })] };
    const entries = [paidIn("a2".repeat(32), "16000000", "Factura 117", T0 + 2 * HOUR, 4_687_100), paidIn("a1".repeat(32), "16000000", "Factura 117", T0 + HOUR, 4_687_000)];
    const state = { route: "receive", receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    const actions = await draw(state);
    const [paid, waiting] = rows();
    // Paid twice, and when it was first paid, on its card; nothing of the kind on the one waiting.
    expect([stateOf(paid), stateOf(waiting)]).toEqual(["Paid twice", "Waiting"]);
    const paidLine = visibleText(paid.querySelector(".request-row__paid"));
    expectAt(paidLine, "Thu 5 Nov", "10:00");
    expect(paidLine).toContain(whenAtText(T0 + HOUR));
    expect(waiting.querySelector(".request-row__paid")).toBeNull();

    await click(actionsOf(paid).at(-2));
    expectAskedPaid(askedIn(rows()[0]));
    expect(invoke.mock.calls.some(([cmd]) => cmd === "share_text")).toBe(false);
    anywayIn(rows()[0]).click();
    await vi.waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "share_text")).toBe(true));
    const [, shared] = invoke.mock.calls.find(([cmd]) => cmd === "share_text");

    dom.clipboard.writeText.mockClear();
    await click(copyOf(rows()[0]));
    expect(dom.clipboard.writeText).not.toHaveBeenCalled();
    await actions.render();
    expectAskedPaid(askedIn(rows()[0]));
    await click(anywayIn(rows()[0]));
    // Sofía's and Chen's: Copy link gave the bare link, Share the whole message. Copy request gives what Share gives.
    expect(dom.clipboard.writeText).toHaveBeenLastCalledWith(shared.text);
    expectRequest(shared.text, { amount: "0.016 DUSK", lux: 16_000_000n, memo: "Factura 117", link: link("0.016", "Factura 117") });
    // Copy payment link on a paid card also asks before copying.
    dom.clipboard.writeText.mockClear();
    await click(linkCopyOf(rows()[0]));
    expect(dom.clipboard.writeText).not.toHaveBeenCalled();
    expectAskedPaid(askedIn(rows()[0]));
    await click(anywayIn(rows()[0]));
    expect(dom.clipboard.writeText).toHaveBeenLastCalledWith(link("0.016", "Factura 117"));
    // One not paid gives its request at once.
    await click(copyOf(rows()[1]));
    expectRequest(dom.clipboard.writeText.mock.lastCall?.[0], { amount: "0.02 DUSK", lux: 20_000_000n, memo: "Factura 118", link: link("0.02", "Factura 118") });
  });

  // Chen's and Sofía's: the requests in the list had Copy link and Remove, and their Share was up by the address.
  it("shares each request in the list in the app from beside its Copy request, as it was asked, and copies the same", async () => {
    const invoke = androidApp();
    // Two waiting: the one picked gives its own request, not the other's.
    items[KEY] = { [ACCOUNT]: [kept({ id: "a", lux: "16000000", memo: "Factura 117" }), kept({ id: "b", lux: "20000000", memo: "Factura 118", at: T0 + 30_000 })] };
    await draw({ receive: { tab: "public" } });
    const card = () => rows().find((row) => memoOf(row) === "Factura 118");
    actionsOf(card()).at(-2).click();
    await vi.waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "share_text")).toBe(true));
    const [, args] = invoke.mock.calls.find(([cmd]) => cmd === "share_text");
    expectRequest(args.text, { amount: "0.02 DUSK", lux: 20_000_000n, memo: "Factura 118", link: link("0.02", "Factura 118") });
    // Sofía's and Chen's: its copy gave the bare link. It gives what Share gives.
    dom.clipboard.writeText.mockClear();
    await click(copyOf(card()));
    expect(dom.clipboard.writeText.mock.calls).toEqual([[args.text]]);
  });

  it("says what came in for each: paid, to check, or paid twice, each payment to open, and keeps what paid", async () => {
    items[KEY] = {
      [ACCOUNT]: [
        kept({ id: "a", lux: "1250000000", memo: "Factura 33" }),
        kept({ id: "b", lux: "2000000000", memo: "Factura 34" }),
        // W23's: a deposit of any amount, paid with its memo, and again.
        kept({ id: "c", memo: "anticipo" }),
        // Another network's, and another profile's: not here.
        kept({ id: "d", lux: "5", memo: "x", network: "mainnet" }),
        kept({ id: "e", lux: "5", memo: "y", to: "z".repeat(60) }),
      ],
    };
    const entries = [
      paidIn("a1".repeat(32), "1250000000", "Factura 33", T0 + HOUR),
      paidIn("b1".repeat(32), "2000000000", "Other", T0 + 2 * HOUR),
      paidIn("c1".repeat(32), "700000000", "anticipo", T0 + 3 * HOUR),
      paidIn("c2".repeat(32), "300000000", "anticipo", T0 + 4 * HOUR),
    ];
    const state = { receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    const actions = await draw(state);

    expect(shown()).toEqual([{ amount: "1.25 DUSK", state: "Paid" }, { amount: "2 DUSK", state: "Check" }, expect.objectContaining({ state: "Paid twice" })]);
    // What came in and when; for the one to check, the memo it came with; and how many paid twice.
    const [paid, check, twice] = rows().map(matchOf);
    expect(visibleText(paid)).toMatch(exactly("1.25 DUSK"));
    expectAt(visibleText(paid), "Thu 5 Nov", "10:00");
    expect(visibleText(paid)).toContain(whenAtText(T0 + HOUR));
    expectAt(visibleText(check), "Thu 5 Nov", "11:00");
    expect(visibleText(check)).toContain(whenAtText(T0 + 2 * HOUR));
    expect(check.querySelector(".safe-text > span").textContent).toBe("Other");
    expect(visibleText(twice)).toMatch(exactly("2"));
    // What paid stays paid, kept with its request and what it paid.
    await vi.waitFor(() => expect(items[KEY][ACCOUNT].find((r) => r.id === "a").paid).toEqual({ at: T0 + HOUR, hash: "a1".repeat(32), lux: "1250000000" }));

    // Paid twice: each payment, what it brought and when, to see; the second to send back.
    const payments = () => rows()[2].querySelectorAll(".request-row__payments li");
    // To the second: two in the same minute read apart (Sofía's).
    const seconds = { seconds: true };
    const brought = payments().map((li) => visibleText(li.querySelector(".request-payment__what")));
    expect(brought[0]).toMatch(/^0\.7 DUSK /);
    expectAt(brought[0], "Thu 5 Nov", "12:00:00");
    expect(brought[1]).toMatch(/^0\.3 DUSK /);
    expectAt(brought[1], "Thu 5 Nov", "13:00:00");
    expect(brought).toEqual([`0.7 DUSK ${whenAtText(T0 + 3 * HOUR, Date.now(), seconds)}`, `0.3 DUSK ${whenAtText(T0 + 4 * HOUR, Date.now(), seconds)}`]);
    expect(payments().map((li) => Boolean(sendBack(li)))).toEqual([false, true]);
    // A payment opens in its details, and comes back here.
    payments()[1].querySelector(".chain-link").click();
    expect([state.route, state.txDetailHash, state.txDetailFrom]).toEqual(["tx", "c2".repeat(32), "receive"]);

    // Remove takes one off, here and where it's kept.
    state.route = "receive";
    await actions.render();
    actionsOf(rows()[1]).at(-1).click();
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Paid", "Paid twice"]));
    expect(items[KEY][ACCOUNT].map((r) => r.id)).toEqual(["a", "c", "d", "e"]);
  });

  it("says what came in on every Paid request, one of any amount too, also once its payment is too far back to read", async () => {
    // Marek's: a request of any amount paid with its memo and one lux said Paid, and nothing of how much.
    items[KEY] = {
      [ACCOUNT]: [
        kept({ id: "a", memo: "r18 open" }),
        // Sofia's: kept paid by an earlier visit, its payment off the page now.
        kept({ id: "b", memo: "Anticipo Proyecto Sol", paid: { at: T0 + 2 * HOUR, hash: "b1".repeat(32), lux: "20000000" } }),
        // Kept paid by an earlier version, which kept no amount.
        kept({ id: "c", memo: "Older", paid: { at: T0 + 3 * HOUR, hash: "c1".repeat(32) } }),
        kept({ id: "d", lux: "10000000", memo: "Fixed", at: T0 + 4 * HOUR }),
      ],
    };
    const entries = [paidIn("a1".repeat(32), "1", "r18 open", T0 + HOUR), paidIn("d1".repeat(32), "10000000", "Fixed", T0 + 5 * HOUR)];
    const state = { receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    await draw(state);
    const badges = () => rows().map((row) => [stateOf(row), toneOf(row)]);
    // A request of any amount says what came in, plainly: one lux reads as that, never as a Paid in full. One of an amount asked says Paid.
    expect(badges()).toEqual([
      ["0.000000001 DUSK", "plain"],
      ["0.02 DUSK", "plain"],
      ["Paid", "plain"],
      ["Paid", "ok"],
    ]);
    const [first, second] = rows().map(matchOf);
    expect(visibleText(first)).toMatch(exactly("0.000000001 DUSK"));
    expectAt(visibleText(first), "Thu 5 Nov", "10:00");
    expect(visibleText(first)).toContain(whenAtText(T0 + HOUR));
    expect(visibleText(second)).toMatch(exactly("0.02 DUSK"));
    expectAt(visibleText(second), "Thu 5 Nov", "11:00");
    expect(visibleText(second)).toContain(whenAtText(T0 + 2 * HOUR));
    await vi.waitFor(() => expect(items[KEY][ACCOUNT].find((r) => r.id === "a").paid).toEqual({ at: T0 + HOUR, hash: "a1".repeat(32), lux: "1" }));

    // With balances hidden, what came in is too.
    const hiddenState = { receive: { tab: "public" }, activity: state.activity };
    const actions = requestActions(hiddenState, { ...unlocked, hideBalances: true });
    await actions.render();
    await vi.waitFor(() => expect(hiddenState.requests?.loaded).toBe(true));
    await actions.render();
    expect(badges().slice(0, 2)).toEqual([
      ["•••• DUSK", "plain"],
      ["•••• DUSK", "plain"],
    ]);
    for (const line of rows().slice(0, 2).map(matchOf)) {
      expect(line.querySelector(".balance-hidden")).not.toBeNull();
      expect(visibleText(line)).toContain("•••• DUSK");
      expect(visibleText(line)).not.toMatch(/0\.000000001|0\.02/);
    }
  });

  // Sofía's: after Send back, the request still offered it, and said nothing of it.
  it("says when a payment was sent back, and offers no Send back for it again; and copies the request", async () => {
    items[KEY] = { [ACCOUNT]: [kept({ id: "a", lux: "16000000", memo: "Factura 117" })] };
    const entries = [
      // The refund, after the second payment, in a later block.
      entryOf({ blockHeight: 4_687_200, counterparty: SENDER, direction: "out", hash: "b1".repeat(32), memo: "Refund: Factura 117", timestamp: T0 + 3 * HOUR, value: "16000000" }),
      paidIn("a2".repeat(32), "16000000", "Factura 117", T0 + 2 * HOUR, 4_687_100),
      paidIn("a1".repeat(32), "16000000", "Factura 117", T0 + HOUR, 4_687_000),
    ];
    const state = { route: "receive", receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    await draw(state);
    const second = dom.document.body.querySelectorAll(".request-row__payments li")[1];
    expect(sendBack(second)).toBeUndefined();
    // Sent back, and when.
    const sentBack = visibleText(second.querySelector(".request-payment__sent"));
    expect(sentBack).toMatch(/sent back/i);
    expectAt(sentBack, "Thu 5 Nov", "12:00:00");
    expect(sentBack).toContain(whenAtText(T0 + 3 * HOUR, Date.now(), { seconds: true }));

    // The request, its words and link, to copy again (the web wallet's list has it), once it's said it was paid already.
    await click(copyOf(rows()[0]));
    await click(anywayIn(rows()[0]));
    expectRequest(dom.clipboard.writeText.mock.lastCall?.[0], { amount: "0.016 DUSK", lux: 16_000_000n, memo: "Factura 117", link: link("0.016", "Factura 117") });
  });

  it("sends back a payment that paid a request again: to whoever sent it, what it brought, with the request's memo", async () => {
    // Sofia's: paid twice, and no way to refund but filling Send in by hand.
    items[KEY] = { [ACCOUNT]: [kept({ id: "a", lux: "16000000", memo: "Factura 2026-074 Ilustración" })] };
    const entries = [paidIn("a1".repeat(32), "16000000", "Factura 2026-074 Ilustración", T0 + HOUR), paidIn("a2".repeat(32), "16000000", "Factura 2026-074 Ilustración", T0 + 2 * HOUR)];
    const state = { route: "receive", receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries, names: new Map() } };
    await draw(state);
    expect(shown()[0]).toMatchObject({ state: "Paid twice" });
    const back = () => dom.document.body.querySelectorAll(".request-row__payments li").map(sendBack).find(Boolean);
    back().click();
    expect(state.route).toBe("send");
    expect(state.draft).toEqual({ to: SENDER, amountDusk: "0.016", memo: "Refund: Factura 2026-074 Ilustración" });

    // With balances hidden, the same: Send and its Review show the amount, as every flow does.
    const hiddenState = { route: "receive", receive: { tab: "public" }, activity: state.activity };
    const actions = requestActions(hiddenState, { ...unlocked, hideBalances: true });
    await actions.render();
    await vi.waitFor(() => expect(hiddenState.requests?.loaded).toBe(true));
    await actions.render();
    back().click();
    expect(hiddenState.draft).toEqual(state.draft);
  });

  it("finds a payment past the page Activity shows: one paid while closed, with more than a page after it", async () => {
    // Codex's: 60 newer payments left it off the page, and the request said Waiting.
    items[KEY] = { [ACCOUNT]: [kept({ id: "a", lux: "1250000000", memo: "Factura 33" })] };
    const paid = paidIn("a1".repeat(32), "1250000000", "Factura 33", T0 + HOUR, 4_700_000);
    const after = Array.from({ length: 60 }, (_, i) => paidIn(`${i}`.padStart(64, "f"), "1000000", `n${i}`, T0 + 2 * HOUR + i * 60_000, 4_700_100 + i));
    // Newest first, as the store gives them.
    const all = [paid, ...after].sort((x, y) => y.blockHeight - x.blockHeight);
    const history = { read: vi.fn(async ({ limit }) => ({ entries: all.slice(0, limit), state: null, complete: true })), needsDetails: () => false, fillDetails: vi.fn(async () => {}) };
    const state = { receive: { tab: "public" }, activity: { key: activityKey(unlocked), entries: all.slice(0, 50), loaded: true, limit: 50, history, names: new Map(), shielded: [] } };
    const actions = await draw(state);
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Paid"]));
    expect(history.read).toHaveBeenCalledWith({ limit: 100 });

    // Its details, from the row found past the page: Codex's "isn't in your activity".
    // Kept paid by now: the page alone is matched, and the payment is read back to its time.
    await vi.waitFor(() => expect(items[KEY][ACCOUNT][0].paid?.hash).toBe("a1".repeat(32)));
    await actions.render();
    rows()[0].querySelector(".chain-link").click();
    await vi.waitFor(() => expect([state.route, state.txDetailHash, state.txDetailRow?.reading]).toEqual(["tx", "a1".repeat(32), false]));
    const details = (ov) => {
      dom.document.body.replaceChildren(...txDetailsView(ov, { state, actions: { render: vi.fn(async () => {}), showToast: vi.fn() } }));
      return dom.document.body;
    };
    // Found, with what it brought in.
    expect(details(unlocked).querySelector(".tx-missing")).toBeNull();
    expect(visibleText(dom.document.body.querySelector(".tx-hero-amount"))).toBe("+1.25 DUSK");

    // Another profile open by now: its row isn't this one's (Codex's: a Testnet payment shown under Mainnet).
    const other = details({ ...unlocked, accounts: [ACCOUNT, "z".repeat(60)], selectedAccountIndex: 1 });
    expect(other.querySelector(".tx-hero")).toBeNull();
    expect(visibleText(other.querySelector(".tx-missing"))).toMatch(/isn.t in your activity/i);
    expect(state.txDetailRow).toBeNull();
  });

  it("shows a request an earlier version kept for an unnamed custom or local node on any such node, unchecked, and takes it off", async () => {
    // Codex's: kept as "custom" or "local", they vanished once chains were told apart.
    items[KEY] = {
      [ACCOUNT]: [kept({ id: "old", lux: "5000000000", memo: "old", network: "custom" }), kept({ id: "here", lux: "1250000000", memo: "Factura 33", network: "local" })],
    };
    const entries = [paidIn("b1".repeat(32), "5000000000", "old", T0 + HOUR), paidIn("a1".repeat(32), "1250000000", "Factura 33", T0 + HOUR)];
    const on = (nodeUrl, chainId) => ({ ...unlocked, nodeUrl, chainId });
    const drawOn = async (ov) => {
      const state = { receive: { tab: "public" }, activity: { key: activityKey(ov), entries: entries.map((entry) => ({ ...entry })), names: new Map() } };
      const actions = requestActions(state, ov);
      await actions.render();
      await vi.waitFor(() => expect(state.requests?.loaded).toBe(true));
      await actions.render();
      return state;
    };

    const unchecked = (amount) => ({ amount, state: "Not checked" });
    // On a custom node: the earlier custom one, never matched to the payment that looks like its own.
    await drawOn(on("https://node-42.example", 42));
    expect(shown()).toEqual([unchecked("5 DUSK")]);
    // On this machine's nodes, whatever chain each signs for: the earlier local one, the same way (Codex's: one of chain 43 paid it).
    for (const chainId of [0, 43]) {
      await drawOn(on("http://127.0.0.1:8080", chainId));
      expect(shown()).toEqual([unchecked("1.25 DUSK")]);
    }
    expect(items[KEY][ACCOUNT].some((r) => r.paid)).toBe(false);

    await drawOn(on("https://node-43.example", 43));
    actionsOf(rows()[0]).at(-1).click();
    await vi.waitFor(() => expect(items[KEY][ACCOUNT].map((r) => r.id)).toEqual(["here"]));
  });

  it("keeps the requests of a node outside the listed networks by the chain it signs for, apart from another's", async () => {
    // Codex's: two such chains both kept "custom", and one's requests showed, and could be paid, on the other.
    const on = (chainId) => ({ ...unlocked, nodeUrl: `https://node-${chainId}.example`, chainId });
    const state = { receive: { tab: "public", requestOpen: true, amountDusk: "0.5", memo: "r17" } };
    const drawOn = async (chainId) => {
      const actions = requestActions(state, on(chainId));
      await actions.render();
      await vi.waitFor(() => expect(state.requests?.loaded).toBe(true));
      await actions.render();
    };
    await drawOn(42);
    requestCopy().click();
    await vi.waitFor(() => expect(items[KEY]?.[ACCOUNT]).toHaveLength(1));
    expect(items[KEY][ACCOUNT][0].network).toBe("custom:dusk:42");
    await drawOn(43);
    expect(shown()).toEqual([]);
    await drawOn(42);
    expect(shown().map((row) => row.amount)).toEqual(["0.5 DUSK"]);
  });

  // Sofía's: a request paid, then paid again while Receive stayed open: "Paid", with no
  // Send back, for 65 and 110 seconds, till the popup was opened again.
  it("looks again every 30 seconds while a paid request shows, and says Paid twice once a second payment comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    items[KEY] = { [ACCOUNT]: [kept({ id: "p", lux: "5000000", memo: "Factura F-2026-053" })] };
    const first = paidIn("f1".repeat(32), "5000000", "Factura F-2026-053", T0 + HOUR, 4_700_000);
    const second = paidIn("f2".repeat(32), "5000000", "Factura F-2026-053", T0 + 2 * HOUR, 4_700_100);
    let entries = [first];
    const history = { read: vi.fn(async () => ({ entries, state: null, complete: true })), sync: vi.fn(async () => {}), needsDetails: () => false, fillDetails: vi.fn(async () => {}) };
    const ov = { ...unlocked };
    const state = {
      route: "receive",
      overview: ov,
      receive: { tab: "public" },
      activity: { key: activityKey(ov), walletId: ACCOUNT, nodeUrl: ov.nodeUrl, profileIndex: 0, account: ACCOUNT, entries: [first], loaded: true, limit: 50, history, names: new Map(), checked: new Set(), shielded: [], shieldedAsked: true, shieldedReadAt: Date.now(), send: vi.fn(async () => ({})), epoch: Promise.resolve(1), txEpoch: Promise.resolve(1) },
    };
    const actions = requestActions(state, ov);
    await actions.render();
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Paid"]));

    entries = [second, first];
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Paid twice"]));
    expect(dom.document.body.querySelectorAll(".request-payment").map(sendBack).filter(Boolean)).toHaveLength(1);
  });

  it("reads the shielded history again as it looks, once the notes synced since, for a request to the shielded address", async () => {
    // Codex's: kept open, Receive read only the public history again.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    items[KEY] = { [ACCOUNT]: [kept({ id: "s", lux: "1250000000", to: ADDRESS })] };
    const payment = { hash: "5e".repeat(32), kind: "transfer", direction: "in", value: "1250000000", success: true, timestamp: T0 + HOUR, blockHeight: 4_700_000 };
    const send = vi.fn(async ({ type }) => (type === "DUSK_UI_GET_SHIELDED_HISTORY" ? { result: { walletId: ACCOUNT, nodeUrl: overview.nodeUrl, profileIndex: 0, entries: [payment] } } : {}));
    const history = { read: vi.fn(async () => ({ entries: [], state: null, complete: true })), sync: vi.fn(async () => {}), needsDetails: () => false, fillDetails: vi.fn(async () => {}) };
    const ov = { ...unlocked, shieldedSync: { state: "done", updatedAt: 1 } };
    const state = {
      route: "receive",
      overview: ov,
      receive: { tab: "shielded" },
      activity: { key: activityKey(ov), walletId: ACCOUNT, nodeUrl: ov.nodeUrl, profileIndex: 0, account: ACCOUNT, entries: [], loaded: true, limit: 50, history, names: new Map(), checked: new Set(), shielded: [], shieldedAsked: true, shieldedReadAt: Date.now(), send, epoch: Promise.resolve(1), txEpoch: Promise.resolve(1) },
    };
    const actions = requestActions(state, ov);
    await actions.render();
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Waiting"]));

    // The notes synced after the shielded history was read: the overview the look asks for says so.
    ov.shieldedSync = { state: "done", updatedAt: Date.now() + 1 };
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(shown().map((row) => row.state)).toEqual(["Check"]));
    expect(actions.render).toHaveBeenCalledWith({ forceRefresh: true });
    expect(send).toHaveBeenCalledWith({ type: "DUSK_UI_GET_SHIELDED_HISTORY" });
  });
});
