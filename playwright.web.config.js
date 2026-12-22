import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e-web",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:4173/wallet/",
    headless: true,
    viewport: { width: 1280, height: 900 },
  },
  projects: [
    { name: "chromium", testIgnore: /mobile\.spec\.js/, use: devices["Desktop Chrome"] },
    { name: "firefox", testIgnore: /mobile\.spec\.js/, use: devices["Desktop Firefox"] },
    { name: "webkit", testIgnore: /mobile\.spec\.js/, use: devices["Desktop Safari"] },
    { name: "mobile-chromium", testMatch: /mobile\.spec\.js/, use: devices["Pixel 7"] },
    { name: "mobile-webkit", testMatch: /mobile\.spec\.js/, use: devices["iPhone 14"] },
  ],
  webServer: {
    command: "DUSK_WEB_BASE=/wallet/ npm run build:web && DUSK_WEB_BASE=/wallet/ npx vite preview -c vite.web.config.js --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173/wallet/",
    reuseExistingServer: process.env.PLAYWRIGHT_REUSE_SERVER === "1",
    timeout: 120_000,
  },
});
