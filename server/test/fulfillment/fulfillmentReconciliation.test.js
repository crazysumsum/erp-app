import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dayBounds, reconcile } from "../../scripts/reconcileFulfillment.js";
import { reversalFixture, startReversal, completeReversal } from "./shipmentReversalFixture.js";
import { applyLegacyFulfillmentMigrations } from "./applyLegacyFulfillmentMigrations.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const zone = "Asia/Hong_Kong";
const day = "2023-11-15"; // Fixture clock 1700000000000, just after midnight in Hong Kong.

test("Fulfillment reconciliation uses Hong Kong midnight and rejects an invalid day or zone", () => {
  assert.deepEqual(dayBounds("2027-01-01", zone), [
    Date.parse("2026-12-31T16:00:00Z"), Date.parse("2027-01-01T16:00:00Z")
  ]);
  assert.throws(() => dayBounds("2026-02-29", zone));
  assert.throws(() => dayBounds(day, "UTC"));
});

nativeTest("Fulfillment reconciliation checks all approved Inventory columns on migrated MySQL", async t => {
  const f = await reversalFixture(t, { archives: true, noDownstream: true });
  await applyLegacyFulfillmentMigrations(f.db, [92, 93, 95, 96, 97, 98, 99]);
  const columns = {
    inventory_movements: ["id", "operation_request_id", "movement_type", "direction", "quantity", "sku_id",
      "warehouse_id", "bin_id", "lot_id", "stock_status", "reservation_id", "allocation_id",
      "reversal_of_movement_id", "posted_at"],
    inventory_operation_requests: ["id", "source_module", "source_document_type", "source_document_id",
      "source_event_id", "source_line_id", "command_type", "result_type", "completed_at"]
  };
  for (const [table, names] of Object.entries(columns)) {
    const [rows] = await f.db.query(`SELECT COLUMN_NAME FROM information_schema.columns
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME IN (?)`, [table, names]);
    assert.deepEqual(rows.map(row => row.COLUMN_NAME).sort(), names.sort());
  }
});

nativeTest("Fulfillment reconciliation matches a posted shipment and its reversal across ID batches", async t => {
  const f = await reversalFixture(t, { archives: true, noDownstream: true });
  const bounds = dayBounds(day, zone);
  const posted = await reconcile(f.db, bounds, { batchSize: 1 });
  assert.deepEqual(posted, { shipments: 1, movements: 1, differences: 0, examples: [] });
  await startReversal(f);
  assert.equal((await completeReversal(f)).outcome, "REVERSED");
  assert.deepEqual(await reconcile(f.db, bounds, { batchSize: 1 }), { ...posted, movements: 2 });
  assert.deepEqual(await reconcile(f.db, dayBounds("2023-11-14", zone)), {
    shipments: 0, movements: 0, differences: 0, examples: []
  });
});

test("Fulfillment reconciliation CLI refuses the application account and reports incomplete coverage", async () => {
  const script = fileURLToPath(new URL("../../scripts/reconcileFulfillment.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script, day], {
    env: { APP_TIME_ZONE: zone, DB_USER: "erp_user", DB_PASSWORD: "synthetic-private",
      DB_NAME: "synthetic_private", DB_SOCKET_PATH: "/dev/null/unavailable.sock" }
  }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.deepEqual(JSON.parse(error.stderr), {
      code: "RECONCILIATION_INCOMPLETE", notice: "SALES_QUANTITY 未覆蓋，仍按 05 卡人手核對"
    });
    return true;
  });
});

nativeTest("Fulfillment reconciliation detects missing issue quantities and the unlinked movement", async t => {
  const f = await reversalFixture(t, { archives: true, noDownstream: true });
  // Simulate missing rows with a derived relation, without touching the append-only fixture.
  // MySQL cannot reopen a TEMPORARY table referenced by several branches of a UNION.
  const missingIssues = {
    query(options, params) {
      const sql = options.sql.replaceAll(/shipment_issue_details i(?: FORCE INDEX \(idx_shipment_issue_parent\))?/gu,
        `(SELECT id, shipment_line_id, shipment_id, fulfillment_allocation_id, inventory_operation_id,
          inventory_movement_id, inventory_reservation_id, inventory_allocation_id, bin_id, lot_id,
          warehouse_id, stock_status_snapshot, issued_base_quantity, reversal_movement_id
          FROM shipment_issue_details WHERE FALSE) i`);
      return f.db.query({ ...options, sql }, params);
    },
    destroy() { f.db.destroy(); }
  };
  const report = await reconcile(missingIssues, dayBounds(day, zone));
  assert.equal(report.differences, 2);
  assert.deepEqual(report.examples.map(row => row.check_name), ["ISSUE_QUANTITY", "UNLINKED_OR_DUPLICATE_MOVEMENT"]);
  assert.equal(Number(report.examples[0].expected_qty), 3);
  assert.equal(Number(report.examples[0].observed_qty), 0);
  assert.ok(report.examples[1].movement_id);
});

test("Fulfillment reconciliation discards a failed read-only snapshot without publishing partial results", async () => {
  const statements = [];
  let destroyed = false;
  const db = {
    async query({ sql, timeout }) {
      statements.push(sql);
      assert.ok(timeout > 0 && timeout <= 10000);
      if (statements.length === 4) throw new Error("synthetic read failure");
      return [[]];
    },
    destroy() { destroyed = true; }
  };
  await assert.rejects(reconcile(db, dayBounds(day, zone)), /synthetic read failure/u);
  assert.equal(destroyed, true);
  assert.deepEqual(statements.slice(0, 2), [
    "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY"
  ]);
  for (const sql of statements.slice(2)) assert.match(sql, /^SELECT \/\*\+ MAX_EXECUTION_TIME\(30000\)/u);
});
