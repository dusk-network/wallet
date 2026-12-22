import { ACCOUNT } from "../test-helpers/wallet.js";
import { afterEach, expect, it, vi } from "vitest";
import { makePaymentLink } from "@dusk-network/protocols/payment-links";
import { parseWebPaymentLink } from "../../web/paymentLink.js";
import { makeUiPaymentLink } from "./paymentLink.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const main = "https://apps.dusk.network";
const test = "https://apps.testnet.dusk.network";
const request = { to: ACCOUNT, amount: "2", memo: "Lunch" };

it.each([
  [main, "/wallet/", 1, main + "/wallet"],
  [test, "/other/", "dusk:2", test + "/other"],
  [main, "/wallet/", "testnet", test + "/wallet"],
  [test, "/wallet/", 1, main + "/wallet"],
  ["http://localhost:5173", "/", 2, "http://localhost:5173"],
  ["http://127.0.0.1:4173", "/wallet/", 1, "http://127.0.0.1:4173/wallet"],
  ["https://preview.example", "/apps/wallet/", "dusk:2", "https://preview.example/apps/wallet"],
])("round trips a web link from %s%s for %s", (origin, base, network, wallet) => {
  vi.stubGlobal("__DUSK_TARGET__", "web");
  vi.stubGlobal("window", { location: { origin } });
  vi.stubEnv("BASE_URL", base);
  const made = makeUiPaymentLink({ ...request, network });
  expect(made.https.startsWith(wallet + "/dashboard/send?")).toBe(true);
  expect(parseWebPaymentLink(made.https, new URL(wallet).pathname)).toMatchObject({
    to: request.to, memo: request.memo, requestChainId: network === 1 ? "dusk:1" : "dusk:2",
  });
});

it.each(["chrome", "firefox", "tauri"])("leaves %s links to the protocol", target => {
  vi.stubGlobal("__DUSK_TARGET__", target);
  vi.stubGlobal("window", { location: { origin: "https://preview.example" } });
  const input = { ...request, network: 2 };
  expect(makeUiPaymentLink(input)).toEqual(makePaymentLink(input));
});
