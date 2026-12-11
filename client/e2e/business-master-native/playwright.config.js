import process from "node:process";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const output = process.env.HARNESS_RUN_DIR || path.join(os.tmpdir(), "bm-native-acceptance");
export default defineConfig({
  testDir: ".", testMatch: "catalogue.spec.js", timeout: 120000,
  workers: 1, retries: 0, outputDir: path.join(output, "artifacts"),
  reporter: [["line"], ["junit", { outputFile: path.join(output, "bm-native.xml") }]],
  use: { browserName: "chromium" }
});
