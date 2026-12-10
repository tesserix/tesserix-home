import { defineConfig, devices } from "@playwright/test";

/**
 * Browser coverage for the console.
 *
 * Deliberately narrow: these tests exist for the failures unit tests cannot
 * see — real layout, real CSS, the real bundle. Anything assertable in jsdom
 * belongs in the vitest suite, where it runs in milliseconds.
 *
 * Chromium only. This is an internal console used in one browser; five
 * projects would cost five times as much and tell us the same thing.
 *
 * # Why there is a database (#271)
 *
 * This suite used to run with `TESSERIX_DB_*` unset, so EVERY CRM surface
 * rendered its error state by design. It passed 17/17 and proved
 * only that the console fails gracefully — #243 was filed because no test
 * opened a detail page, and #245 (a live drift-clock bug) had to be proved
 * with pglite integration tests because e2e could not reach the behaviour.
 *
 * So the suite now runs against a seeded Postgres, and asserts what surfaces
 * SHOW. Surfaces served by platform-api (tickets, audit log) render their
 * unavailable state, since no platform-api runs here. The error-state tests
 * are kept — graceful failure is still a requirement — but they no longer stand in for
 * coverage of the working path.
 */

// Defaults match docker-compose.dev.yml and .env.development. CI overrides
// them for its own service container.
const DB_ENV = {
  TESSERIX_DB_HOST: process.env.TESSERIX_DB_HOST ?? "localhost",
  TESSERIX_DB_PORT: process.env.TESSERIX_DB_PORT ?? "55432",
  TESSERIX_DB_NAME: process.env.TESSERIX_DB_NAME ?? "tesserix_admin",
  TESSERIX_DB_USER: process.env.TESSERIX_DB_USER ?? "tesserix",
  TESSERIX_DB_PASSWORD: process.env.TESSERIX_DB_PASSWORD ?? "tesserix",
  // A plain Postgres refuses the TLS negotiation the cluster requires.
  TESSERIX_DB_SSLMODE: process.env.TESSERIX_DB_SSLMODE ?? "disable",
};

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? "line" : "html",
  use: {
    baseURL: "http://localhost:3003",
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      // The bypass is what makes these tests possible: middleware returns early
      // before reading a session, so no Zitadel round trip is needed. It throws
      // at startup under NODE_ENV=production (middleware.ts), so it cannot leak
      // into a real deployment.
      command: "npm run dev",
      env: {
        NEXT_PUBLIC_DEV_AUTH_BYPASS: "true",
        ...DB_ENV,
      },
      url: "http://localhost:3003",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
