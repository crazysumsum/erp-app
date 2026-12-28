import process from "node:process";
import { defineConfig } from "@playwright/test";
import os from "node:os";
import path from "node:path";

export default defineConfig({
  testDir: ".",
  workers: 1,
  retries: 0,
  timeout: 90000,
  outputDir: path.join(os.tmpdir(), "erp-hktvmall", String(process.pid)),
  use: { browserName: "chromium" }
});
