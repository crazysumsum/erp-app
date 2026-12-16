import mysql from "mysql2/promise";
import databaseConfig from "../config/database.js";
import { normalizeDatabaseConfig } from "../src/framework/configuration/normalizeDatabaseConfig.js";
import { mySqlPoolOptions } from "../src/services/mysqldatabase/connection.js";
// Temporary until the server has a shared business-day boundary helper.
import { BUSINESS_TIME_ZONE, businessDate, dayStartMs } from "../../client/src/framework/time/businessDay.js";

export function shipmentDay(date, timeZone) {
  const start = dayStartMs(date);
  if (timeZone !== BUSINESS_TIME_ZONE || !Number.isSafeInteger(start) || businessDate(start) !== date) {
    throw new Error("Invalid Hong Kong shipment day");
  }
  return date;
}

export async function readShipmentDayCounts(db, date, timeout = 10000) {
  // Match the list's stored business DATE, even when reversal occurred on a later day.
  const [[row]] = await db.query({
    sql: `SELECT /*+ MAX_EXECUTION_TIME(30000) */
            COUNT(CASE WHEN status='SHIPPED' THEN 1 END) AS shipped,
            COUNT(CASE WHEN status='REVERSED' THEN 1 END) AS reversed
          FROM shipments
          WHERE shipment_date=? AND status IN ('SHIPPED','REVERSED')`,
    timeout
  }, [date]);
  return { SHIPPED: Number(row.shipped), REVERSED: Number(row.reversed) };
}

async function main() {
  const date = shipmentDay(process.argv[2], process.env.APP_TIME_ZONE);
  if (process.argv.length !== 3 || process.env.DB_USER !== "erp_recon" || !process.env.DB_NAME ||
      !(process.env.DB_SOCKET_PATH || process.env.DB_HOST)) {
    throw new Error("Explicit reconciliation connection required");
  }
  const config = normalizeDatabaseConfig(databaseConfig);
  const { host, port, socketPath, user, password, database, ssl } = mySqlPoolOptions(config);
  const db = await mysql.createConnection({
    host, port, socketPath, user, password, database, ssl, connectTimeout: config.acquireTimeoutMs
  });
  try {
    const timeout = Math.min(config.queryTimeoutMs, config.transactionTimeoutMs, 20000);
    const counts = await readShipmentDayCounts(db, date, timeout);
    await db.end();
    console.log(JSON.stringify({ shipmentDate: date, ...counts }));
  } catch (error) {
    db.destroy();
    throw error;
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error(JSON.stringify({ code: "SHIPMENT_DAY_COUNTS_UNAVAILABLE" }));
    process.exitCode = 1;
  });
}
