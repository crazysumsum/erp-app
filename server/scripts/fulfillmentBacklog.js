import mysql from "mysql2/promise";
import databaseConfig from "../config/database.js";
import { normalizeDatabaseConfig } from "../src/framework/configuration/normalizeDatabaseConfig.js";
import { mySqlPoolOptions } from "../src/services/mysqldatabase/connection.js";
import { readFulfillmentBacklog } from "../src/modules/fulfillment/fulfillmentBacklog.js";

async function main() {
  if (process.argv.length !== 2 || process.env.DB_USER !== "erp_recon" || !process.env.DB_NAME ||
      !(process.env.DB_SOCKET_PATH || process.env.DB_HOST)) {
    throw new Error("Explicit reconciliation connection required");
  }
  const config = normalizeDatabaseConfig(databaseConfig);
  const { host, port, socketPath, user, password, database, ssl } = mySqlPoolOptions(config);
  const db = await mysql.createConnection({
    host, port, socketPath, user, password, database, ssl, connectTimeout: config.acquireTimeoutMs
  });
  try {
    return await readFulfillmentBacklog(db, Math.min(config.queryTimeoutMs, 10000));
  } finally {
    await db.end();
  }
}

main().then(summary => console.log(JSON.stringify(summary))).catch(() => {
  console.error(JSON.stringify({ code: "FULFILLMENT_BACKLOG_UNAVAILABLE" }));
  process.exitCode = 1;
});
