import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { previewCustomerFileRetention } from "../src/services/customerImport/CustomerFileRetention.js";

async function main() {
  if (process.argv.length !== 2) {
    console.error("Usage: node server/scripts/previewCustomerFileRetention.js (read-only, no arguments)");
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
    const files = await previewCustomerFileRetention({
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
