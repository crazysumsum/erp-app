import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import mysql from "mysql2/promise";
import { readRecoveryMismatches } from "../../scripts/fulfillmentRecoveryAlerts.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

// Read-only CTEs let MySQL exercise contradictory facts that real writer guards forbid.
async function fixture(t, { shipments, operations, reversals }) {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), socketPath: process.env.DB_SOCKET_PATH,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  t.after(() => db.end());
  return {
    query({ sql, timeout }) {
      assert.ok(timeout > 0 && timeout <= 20000);
      assert.match(sql, /MAX_EXECUTION_TIME\(30000\)/u);
      return db.query({ timeout, sql: `WITH
        shipments(id, status, confirmation_event_id, reversal_event_id, correlation_id) AS (${shipments}),
        fulfillment_operation_requests(event_id, operation_type, target_type, target_id, status,
          is_document_archived, correlation_id, lease_expires_at, next_attempt_at) AS (${operations}),
        shipment_reversals(event_id, shipment_id, status, correlation_id) AS (${reversals})
        ${sql}` });
    }
  };
}

nativeTest("Recovery check leaves a valid shipping lease and a backing-off reversal alone", async t => {
  const db = await fixture(t, {
    shipments: `SELECT 1,'SHIPPING','ship',NULL,'a' UNION ALL SELECT 2,'REVERSING','old','reverse','b'`,
    operations: `SELECT 'ship','SHIP','SHIPMENT',1,'IN_PROGRESS',0,'a',4102444800000,NULL
      UNION ALL SELECT 'reverse','REVERSE','SHIPMENT',2,'IN_PROGRESS',0,'b',1,4102444800000
      UNION ALL SELECT 'old','SHIP','SHIPMENT',2,'SUCCEEDED',0,'c',NULL,NULL`,
    reversals: "SELECT 'reverse',2,'REVERSING','b'"
  });
  assert.deepEqual(await readRecoveryMismatches(db), {});
});

nativeTest("Recovery check counts missing events, wrong targets and contradictory states without identifiers", async t => {
  const db = await fixture(t, {
    shipments: `SELECT 1,'SHIPPING','missing',NULL,'a'
      UNION ALL SELECT 2,'REVERSING','original','reverse','b'
      UNION ALL SELECT 3,'SHIPPING','terminal',NULL,'c'
      UNION ALL SELECT 4,'SHIPPING','wrong',NULL,'d'`,
    operations: `SELECT 'reverse','REVERSE','SHIPMENT',2,'IN_PROGRESS',0,'b',1,NULL
      UNION ALL SELECT 'orphan','SHIP','SHIPMENT',55,'IN_PROGRESS',0,'x',1,NULL
      UNION ALL SELECT 'terminal','SHIP','SHIPMENT',3,'SUCCEEDED',0,'c',NULL,NULL
      UNION ALL SELECT 'wrong','SHIP','SHIPMENT',NULL,'IN_PROGRESS',0,'d',1,NULL`,
    reversals: "SELECT 'reverse',2,'FAILED','b' UNION ALL SELECT 'detached',55,'REVERSING','x'"
  });
  assert.deepEqual(await readRecoveryMismatches(db), {
    MISSING_EVENT: 1, EVENT_STATE_MISMATCH: 1, EVENT_LINK_MISMATCH: 1,
    OPERATION_DOCUMENT_MISMATCH: 2, REVERSAL_LINK_MISMATCH: 1, REVERSAL_DOCUMENT_MISMATCH: 1
  });
});

test("Recovery check CLI redacts connection errors and reports incomplete manual coverage", async () => {
  const file = fileURLToPath(new URL("../../scripts/fulfillmentRecoveryAlerts.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [file], {
    env: { DB_USER: "erp_recon", DB_PASSWORD: "synthetic-private", DB_NAME: "synthetic_private",
      DB_SOCKET_PATH: "/dev/null/unavailable.sock" }
  }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.deepEqual(JSON.parse(error.stderr), {
      code: "RECOVERY_CHECK_INCOMPLETE", notice: "進行中事件不在本檢查範圍，仍按 05 卡人工判斷"
    });
    return true;
  });
});
