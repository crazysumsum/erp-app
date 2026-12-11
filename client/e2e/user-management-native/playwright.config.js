import process from "node:process";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const output = process.env.HARNESS_RUN_DIR || path.join(os.tmpdir(), "um-native-acceptance");
export default defineConfig({
  testDir: ".", testMatch: "account.spec.js", workers: 1, retries: 0, timeout: 120000,
  outputDir: path.join(output, "artifacts"),
  reporter: [["line"], ["junit", { outputFile: path.join(output, "um-native.xml") }]],
  use: { browserName: "chromium" }
});
