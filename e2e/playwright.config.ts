import { defineConfig } from "@playwright/test";

/**
 * Whole-app tests: the built frontend in Edge (WebView2's engine, already on Windows), with every
 * outside service answered from e2e/world.ts. Nothing here touches the internet or a real account.
 *
 *   npm run test:e2e
 */
const PORT = 4173;
const OUT = "../node_modules/.cache/e2e-dist";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: "../node_modules/.cache/e2e-results",
  timeout: 30_000,
  expect: { timeout: 8_000 },
  forbidOnly: !!process.env.CI,
  workers: process.env.CI ? 1 : 3,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: "msedge",
    viewport: { width: 1440, height: 900 },
    timezoneId: "UTC",
    trace: "retain-on-failure",
    launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
  },
  webServer: {
    // A folder of its own: `dist` belongs to the installer build, which may be running.
    command: `npx vite build --outDir ${OUT.replace("../", "")} --emptyOutDir --logLevel warn && npx vite preview --outDir ${OUT.replace("../", "")} --port ${PORT} --strictPort`,
    cwd: "..",
    port: PORT,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
