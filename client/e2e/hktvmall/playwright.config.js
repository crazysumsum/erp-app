import process from "node:process";
import { defineConfig } from "@playwright/test";
import os from "node:os";
import path from "node:path";

export default defineConfig({
  testDir: ".",
  workers: 1,
  retries: 0,
  timeout: 90000,
  reporter: process.env.HARNESS_RUN_DIR
    ? [["list"], ["junit", { outputFile: path.join(process.env.HARNESS_RUN_DIR, "hktvmall-browser.xml") }]]
    : undefined,
  outputDir: path.join(os.tmpdir(), "erp-hktvmall", String(process.pid)),
  use: { browserName: "chromium" }
});
