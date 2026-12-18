import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { previewCustomerFileRetention, previewMonthlyRetentionBatch } from "../src/services/customerImport/CustomerFileRetention.js";

async function main() {
  const monthly = process.argv.length === 3 && process.argv[2] === "--monthly-review";
  if (!monthly && process.argv.length !== 2) {
    console.error("Usage: node server/scripts/previewCustomerFileRetention.js [--monthly-review] (read-only)");
    process.exitCode = 1;
    return;
  }
  dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)) });
  const [{ defaultConfigurationSource, validateApplicationConfiguration }, { createMySqlDatabasePool }] = await Promise.all([
    import("../src/framework/configuration/applicationConfiguration.js"),
    import("../src/services/mysqldatabase/connection.js")
  ]);
  const { customer, database } = validateApplicationConfiguration(defaultConfigurationSource());
  if (!customer.import) {
    console.error("Customer import storage is not configured");
    process.exitCode = 1;
    return;
  }
  const pool = createMySqlDatabasePool(database);
  try {
    const preview = monthly ? previewMonthlyRetentionBatch : previewCustomerFileRetention;
    const files = await preview({
      database: pool, nowMs: Date.now(), resultRetentionDays: customer.import.resultRetentionDays
    });
    console.log(JSON.stringify(files));
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error("Customer file retention preview failed", error.code ?? error.name);
  process.exitCode = 1;
});
