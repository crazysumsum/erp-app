import mysql from "mysql2/promise";
import databaseConfig from "../config/database.js";
import { normalizeDatabaseConfig } from "../src/framework/configuration/normalizeDatabaseConfig.js";
import { mySqlPoolOptions } from "../src/services/mysqldatabase/connection.js";
// Temporary until the server has a shared business-day boundary helper.
import { BUSINESS_TIME_ZONE, dayStartMs, dayEndMs } from "../../client/src/framework/time/businessDay.js";
import { shipmentScan, movementScan } from "./fulfillmentReconciliationSql.js";

const notice = "SALES_QUANTITY 未覆蓋，仍按 05 卡人手核對";

export function dayBounds(date, timeZone) {
  if (timeZone !== BUSINESS_TIME_ZONE) throw new Error("Business time zone mismatch");
  const from = dayStartMs(date), end = dayEndMs(date);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(end) || from < 0 || end < from) {
    throw new Error("Invalid reconciliation day");
  }
  return [from, end + 1];
}

async function scan(query, plan, bounds, batchSize, result) {
  let cursor = "0", count = 0;
  for (;;) {
    const rows = await query(plan.page, [...bounds, cursor, batchSize]);
    if (!rows.length) break;
    const ids = rows.map(row => row.document_id);
    // Preserve unsigned BIGINT identity even above Number.MAX_SAFE_INTEGER.
    const placeholders = ids.map(() => "CAST(? AS UNSIGNED)").join(",");
    const diffs = await query(plan.differences(placeholders), ids);
    if (diffs.length) {
      result.differences += Number(diffs[0].batch_total);
      for (const row of diffs) {
        if (result.examples.length === 100) break;
        const { check_name, sales_order_id, shipment_id, line_id, movement_id, expected_qty, observed_qty } = row;
        result.examples.push({ check_name, sales_order_id, shipment_id, line_id, movement_id, expected_qty, observed_qty });
      }
    }
    count += ids.length;
    if (ids.length < batchSize) break;
    cursor = ids.at(-1);
  }
  return count;
}

export async function reconcile(db, bounds, { batchSize = 100, transactionTimeoutMs = 20000, queryTimeoutMs = 10000 } = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new Error("Invalid batch size");
  const deadline = performance.now() + Math.min(transactionTimeoutMs, 20000);
  const query = async (sql, params = []) => {
    const timeout = Math.min(queryTimeoutMs, Math.floor(deadline - performance.now()));
    if (timeout < 1) throw new Error("Reconciliation deadline exceeded");
    const [rows] = await db.query({ sql, timeout }, params);
    if (performance.now() >= deadline) throw new Error("Reconciliation deadline exceeded");
    return rows;
  };
  const result = { shipments: 0, movements: 0, differences: 0, examples: [] };
  try {
    await query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    result.shipments = await scan(query, shipmentScan, bounds, batchSize, result);
    result.movements = await scan(query, movementScan, bounds, batchSize, result);
    await query("COMMIT");
    return result;
  } catch (error) {
    // Discard this dedicated connection even if a statement is still outstanding.
    db.destroy();
    throw error;
  }
}

async function main() {
  const bounds = dayBounds(process.argv[2], process.env.APP_TIME_ZONE);
  if (process.argv.length !== 3 || process.env.DB_USER !== "erp_recon" || !process.env.DB_NAME ||
      !(process.env.DB_SOCKET_PATH || process.env.DB_HOST)) {
    throw new Error("Explicit reconciliation connection required");
  }
  const config = normalizeDatabaseConfig(databaseConfig);
  const { host, port, socketPath, user, password, database, ssl } = mySqlPoolOptions(config);
  const db = await mysql.createConnection({
    host, port, socketPath, user, password, database, ssl, connectTimeout: config.acquireTimeoutMs,
    supportBigNumbers: true, bigNumberStrings: true
  });
  const result = await reconcile(db, bounds, config);
  await db.end();
  console.log(JSON.stringify({ notice, ...result }));
  if (result.differences) process.exitCode = 2;
}

if (import.meta.main) {
  main().catch(() => {
    console.error(JSON.stringify({ code: "RECONCILIATION_INCOMPLETE", notice }));
    process.exitCode = 1;
  });
}
