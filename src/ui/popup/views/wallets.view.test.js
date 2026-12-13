import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fingerprintPassword, fingerprintStatus } from "../../../platform/fingerprint.js";
import { fakeEvent, installFakeDom, isShown, press, settle, typeInto } from "../../testing/fakeDom.js";
import { changePasswordView, checkWordsView, recoveryPhraseView, removeWalletView, resetWalletView, sendPasswordView } from "./wallets.js";

vi.mock("../../../platform/fingerprint.js", async (importOriginal) => ({
  ...(await importOriginal()),
  fingerprintStatus: vi.fn(),
  fingerprintPassword: vi.fn(),
  turnFingerprintOff: vi.fn(async () => {}),
}));

// A public BIP39 test phrase.
const WORDS = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const PASSWORD = "the wallet's password";

let dom;
beforeEach(() => {
  dom = installFakeDom();
  fingerprintStatus.mockResolvedValue({ on: false });
  fingerprintPassword.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

// `view` on screen, with two wallets here. Each message it sends the wallet is kept in `sent`, and waits till the
// test answers it; `left` is what its password boxes held each time the app said something or drew a screen.
function open(view) {
  const ov = {
    walletKey: "w1",
    wallets: [
      { key: "w1", n: 1, name: "", walletId: "acct1", accounts: ["acct1"], active: true },
      { key: "w2", n: 2, name: "", walletId: "acct2", accounts: ["acct2"], active: false },
    ],
    sendPasswordLimit: "5000000000",
  };
  const state = { route: "options", walletRemove: "w2", context: {}, overview: ov };
  const sent = [];
  const left = [];
  let fields = [];
  const note = async () => void left.push(fields.map((f) => f.value));
  const actions = {
    send: vi.fn((message) => {
      const answer = Promise.withResolvers();
      sent.push({ message, answer: async (reply) => (answer.resolve(reply), settle()) });
      return answer.promise;
    }),
    render: vi.fn(note),
    showToast: vi.fn(note),
  };
  const { body } = dom.document;
  body.replaceChildren(...view(ov, { state, actions }));
  fields = body.querySelectorAll("input[type=password]");
  return {
    state,
    sent,
    left,
    fields,
    button: body.querySelector("button.btn-primary, button.btn-destructive"),
    fingerprint: () => body.querySelectorAll("button").find((b) => b.textContent === "Use fingerprint"),
    // What was typed in each password box: Change password's new one differs from the current one.
    fill: () => fields.forEach((f, i) => typeInto(f, i ? "a new password" : PASSWORD)),
    refusals: () => body.querySelectorAll(".field-error").filter(isShown).map((el) => el.textContent),
  };
}

// Each screen that takes the password, the message it sends, and what the wallet answers when it's right.
const SCREENS = [
  ["Remove wallet", removeWalletView, "DUSK_UI_REMOVE_WALLET", { ok: true }],
  ["Reset wallet", resetWalletView, "DUSK_UI_RESET_WALLET", { ok: true }],
  ["Recovery phrase", recoveryPhraseView, "DUSK_UI_RECOVERY_PHRASE", { ok: true, result: WORDS }],
  ["Check your recovery phrase", checkWordsView, "DUSK_UI_CHECK_RECOVERY_WORDS", { ok: true, count: 12 }],
  ["Password on big sends", sendPasswordView, "DUSK_UI_SET_SEND_PASSWORD", { ok: true }],
  ["Change password", changePasswordView, "DUSK_UI_CHANGE_PASSWORD", { ok: true }],
];
const BY_FINGERPRINT = SCREENS.filter(([name]) => ["Reset wallet", "Recovery phrase", "Check your recovery phrase"].includes(name));

describe("a password typed in Settings", () => {
  it.each(SCREENS)("is gone from %s's boxes once it's used, before anything more is said or drawn", async (_, view, type, right) => {
    const t = open(view);
    t.fill();
    t.button.click();
    expect(t.sent.map(({ message }) => message)).toEqual([expect.objectContaining({ type, password: PASSWORD })]);

    await t.sent[0].answer(right);
    expect(t.fields.length).toBeGreaterThan(0);
    expect(t.fields.map((f) => f.value)).toEqual(t.fields.map(() => ""));
    // Nor was it there still as the wallet said it was done, or drew the next screen.
    expect(t.left.flat().filter(Boolean)).toEqual([]);
  });

  // Change password keeps its three boxes, to put right the one that's wrong.
  it.each(SCREENS.filter(([name]) => name !== "Change password"))("is gone from %s's box once it's refused, and the box takes another", async (name, view) => {
    const t = open(view);
    t.fill();
    t.button.click();
    await t.sent[0].answer({ error: { message: "Incorrect password" } });
    expect(t.refusals()).toEqual([name === "Password on big sends" ? "Wrong password." : "Incorrect password"]);
    expect(t.fields[0].value).toBe("");

    // With nothing in it, the wallet isn't asked again.
    t.button.click();
    await settle();
    expect(t.sent).toHaveLength(1);
    expect(t.refusals()).toEqual(["Enter your password."]);
    t.fill();
    t.button.click();
    expect(t.sent).toHaveLength(2);
    // What was wrong the last time isn't said of this one, under the box or the form.
    expect(t.refusals()).toEqual([]);
    await t.sent[1].answer({ error: { message: "The wallet couldn't be reached" } });
    expect(t.refusals()).toEqual(["The wallet couldn't be reached"]);
    t.fill();
    t.button.click();
    expect(t.refusals()).toEqual([]);
  });

  it.each([
    ["the screen was left", () => dom.document.body.replaceChildren()],
    ["another wallet opened", (t) => void (t.state.context = {})],
  ])("shows no recovery phrase that comes after %s", async (_, move) => {
    const t = open(recoveryPhraseView);
    const page = t.button.parentNode;
    t.fill();
    t.button.click();
    move(t);
    await t.sent[0].answer({ ok: true, result: WORDS });
    expect(t.sent).toHaveLength(1);
    expect(t.fields[0].value).toBe("");
    expect(page.querySelector(".srp-grid")).toBeNull();
    expect(page.textContent).not.toContain("winner");
  });

  it.each(BY_FINGERPRINT)("offers %s by fingerprint only where it's on, and sends nothing for one that comes once the screen is left", async (_, view) => {
    const off = open(view);
    await settle();
    expect(isShown(off.fingerprint())).toBe(false);

    fingerprintStatus.mockResolvedValue({ on: true });
    const finger = Promise.withResolvers();
    fingerprintPassword.mockReturnValue(finger.promise);
    const t = open(view);
    await settle();
    expect(isShown(t.fingerprint())).toBe(true);
    t.fingerprint().click();
    dom.document.body.replaceChildren();
    finger.resolve({ ok: true, secret: PASSWORD });
    await settle();
    expect(t.sent).toEqual([]);
  });
});

describe("a password screen asked twice", () => {
  it.each(SCREENS)("sends %s once while the wallet works on it, however it's pressed again", async (_, view) => {
    const t = open(view);
    t.fill();
    t.button.click();
    expect(t.button.disabled).toBe(true);
    expect(t.fields.every((f) => f.disabled)).toBe(true);

    // Enter in a box, a second click, and a click that was on its way as the button was turned off.
    press(t.fields.at(-1), "Enter");
    t.button.click();
    t.button.dispatchEvent(fakeEvent("click"));
    await settle();
    expect(t.sent).toHaveLength(1);

    // Refused, it can be asked again: once more.
    await t.sent[0].answer({ error: { message: "Too many attempts. Try again in 30 seconds." } });
    expect(t.button.disabled).toBe(false);
    t.fill();
    t.button.click();
    t.button.dispatchEvent(fakeEvent("click"));
    await settle();
    expect(t.sent).toHaveLength(2);
  });

  it.each(BY_FINGERPRINT)("sends %s once when a fingerprint comes in after the password was sent", async (_, view) => {
    fingerprintStatus.mockResolvedValue({ on: true });
    const finger = Promise.withResolvers();
    fingerprintPassword.mockReturnValue(finger.promise);
    const t = open(view);
    await settle();
    t.fingerprint().click();
    t.fill();
    t.button.click();
    expect(t.sent).toHaveLength(1);

    finger.resolve({ ok: true, secret: PASSWORD });
    await settle();
    expect(t.sent).toHaveLength(1);
    // Nor is another fingerprint asked for meanwhile.
    t.fingerprint().dispatchEvent(fakeEvent("click"));
    expect(fingerprintPassword).toHaveBeenCalledTimes(1);
  });

  it("checks the typed words once, and empties their boxes as they're sent", async () => {
    const t = open(checkWordsView);
    t.fill();
    t.button.click();
    await t.sent[0].answer({ ok: true, count: 12 });
    const boxes = dom.document.body.querySelectorAll("input");
    expect(boxes).toHaveLength(3);
    for (const box of boxes) typeInto(box, "legal");
    const check = dom.document.body.querySelector("button.btn-primary");
    check.click();
    check.dispatchEvent(fakeEvent("click"));
    await settle();
    expect(t.sent.slice(1).map(({ message }) => message.words.length)).toEqual([3]);
    expect(boxes.map((box) => box.value)).toEqual(["", "", ""]);
  });
});
