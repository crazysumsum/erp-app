import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const runDirectory = path.resolve(process.cwd(), process.env.HARNESS_RUN_DIR || "/private/tmp/customer-management-playwright");
const ownedServer = process.env.CUSTOMER_TEST_OWN_SERVER === "1";
const clientOrigin = "http://127.0.0.1:5204";

export default defineConfig({
  testDir: here,
  testMatch: "customer-*.spec.js",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  workers: 1,
  reporter: [["line"], ["junit", { outputFile: process.env.HARNESS_RESULT_PATH || path.join(runDirectory, "customer-browser.xml") }]],
  outputDir: path.join(runDirectory, "playwright-artifacts"),
  use: { baseURL: clientOrigin, trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: {
    command: `npx vite --config client/e2e/customer-management/vite.config.js --host 127.0.0.1 --port 5204${ownedServer ? " --strictPort" : ""}`,
    cwd: path.resolve(here, "../../.."),
    url: clientOrigin,
    reuseExistingServer: !ownedServer,
    timeout: 120_000,
  },
  projects: [{ name: "technical", grep: /@technical/, use: { ...devices["Desktop Chrome"] } }]
});
