import { defineConfig, devices } from "@playwright/test";

// Tests run against an already running server (e.g. `npx next start`);
// there is intentionally no `webServer` block.
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: process.env.BASE_URL ?? "http://127.0.0.1:3116",
    // Off on purpose: traces would capture typed login credentials.
    trace: "off",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
