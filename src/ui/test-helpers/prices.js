import { vi } from "vitest";

// DUSK's price now as CoinGecko gives it, the one place a mainnet screen reads it from (app-core's /prices):
// nothing in these tests leaves the machine.
export const coingecko = vi.fn(async (url) => {
  if (!String(url).startsWith("https://api.coingecko.com/api/v3/coins/dusk-network?")) throw new TypeError("Nothing else answers in this test");
  const market_data = { current_price: { eur: 0.060722, gbp: 0.0529, usd: 0.0703 }, last_updated: new Date().toISOString() };
  return { ok: true, status: 200, text: async () => JSON.stringify({ market_data }) };
});
