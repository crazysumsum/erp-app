import mysql from "mysql2/promise";
import databaseConfig from "../config/database.js";
import { normalizeDatabaseConfig } from "../src/framework/configuration/normalizeDatabaseConfig.js";
import { mySqlPoolOptions } from "../src/services/mysqldatabase/connection.js";

const notice = "進行中事件不在本檢查範圍，仍按 05 卡人工判斷";

// A single consistent read checks links in both directions. Age and retry counts
// are not evidence of a broken link, even when a recovery lease has expired.
const sql = `SELECT /*+ MAX_EXECUTION_TIME(30000) */ code, COUNT(*) AS total
FROM (
  SELECT CASE
    WHEN o.event_id IS NULL THEN 'MISSING_EVENT'
    WHEN o.status <> 'IN_PROGRESS' OR o.is_document_archived <> 0 THEN 'EVENT_STATE_MISMATCH'
    WHEN o.target_type <> 'SHIPMENT' OR NOT (o.target_id <=> s.id)
      OR o.operation_type <> IF(s.status='SHIPPING','SHIP','REVERSE')
      OR NOT (o.correlation_id <=> s.correlation_id) THEN 'EVENT_LINK_MISMATCH'
  END AS code
  FROM shipments s
  LEFT JOIN fulfillment_operation_requests o
    ON o.event_id = IF(s.status='SHIPPING',s.confirmation_event_id,s.reversal_event_id)
  WHERE s.status IN ('SHIPPING','REVERSING')

  UNION ALL
  SELECT 'OPERATION_DOCUMENT_MISMATCH'
  FROM fulfillment_operation_requests o
  LEFT JOIN shipments s ON s.id=o.target_id
  WHERE o.operation_type IN ('SHIP','REVERSE') AND o.status='IN_PROGRESS' AND o.is_document_archived=0
    AND (o.target_type <> 'SHIPMENT' OR s.id IS NULL OR NOT (s.correlation_id <=> o.correlation_id)
      OR NOT ((o.operation_type='SHIP' AND s.status='SHIPPING' AND s.confirmation_event_id <=> o.event_id)
           OR (o.operation_type='REVERSE' AND s.status='REVERSING' AND s.reversal_event_id <=> o.event_id)))

  UNION ALL
  SELECT 'REVERSAL_LINK_MISMATCH'
  FROM shipments s
  LEFT JOIN shipment_reversals r ON r.event_id=s.reversal_event_id
  WHERE s.status='REVERSING' AND (r.event_id IS NULL OR r.status <> 'REVERSING'
    OR r.shipment_id <> s.id OR NOT (r.correlation_id <=> s.correlation_id))

  UNION ALL
  SELECT 'REVERSAL_DOCUMENT_MISMATCH'
  FROM shipment_reversals r
  LEFT JOIN shipments s ON s.id=r.shipment_id
  WHERE r.status='REVERSING' AND (s.id IS NULL OR s.status <> 'REVERSING'
    OR NOT (s.reversal_event_id <=> r.event_id) OR NOT (s.correlation_id <=> r.correlation_id))
) AS mismatches
WHERE code IS NOT NULL
GROUP BY code ORDER BY code`;

export async function readRecoveryMismatches(db, timeout = 10000) {
  const [rows] = await db.query({ sql, timeout });
  return Object.fromEntries(rows.map(row => [row.code, Number(row.total)]));
}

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
    const timeout = Math.min(config.queryTimeoutMs, config.transactionTimeoutMs, 20000);
    const counts = await readRecoveryMismatches(db, timeout);
    await db.end();
    console.log(JSON.stringify({ notice, counts }));
    if (Object.keys(counts).length) process.exitCode = 2;
  } catch (error) {
    db.destroy();
    throw error;
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error(JSON.stringify({ code: "RECOVERY_CHECK_INCOMPLETE", notice }));
    process.exitCode = 1;
  });
}
