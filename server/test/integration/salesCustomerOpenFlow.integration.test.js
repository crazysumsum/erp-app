import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { salesCustomerOpenFlowChecker as checker } from "../../src/modules/sales/SalesCustomerOpenFlowChecker.js";
import { migrationFixture } from "../sales/phase1/fixtures.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest("Sales customer v2 reads its caller's changes and waits for each document lock", async t => {
  const f = await migrationFixture(t, []);
  const header = { customer_id: f.customerId, customer_code_snapshot: "Synthetic", customer_name_snapshot: "Synthetic",
    currency_code: f.currency, line_count: 1, total_amount: "0.0000", version: 1,
    created_at: f.now, updated_at: f.now, last_business_updated_at: f.now };
  const suffix = randomUUID().slice(0, 12);
  const quotation = await f.insert("sales_quotations", { ...header, quotation_number: `Q-${suffix}`,
    status: "ISSUED", quotation_date: "2026-01-01", valid_until: "2026-12-31" });
  const order = await f.insert("sales_orders", { ...header, sales_order_number: `S-${suffix}`,
    status: "CLOSED", source_type: "MANUAL", order_date: "2026-01-01", fulfillment_warehouse_id: f.warehouseId,
    warehouse_code_snapshot: "Synthetic", warehouse_name_snapshot: "Synthetic" });
  const writer = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET_PATH, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  try {
    await f.db.query("SET SESSION innodb_lock_wait_timeout = 1");
    for (const [table, id] of [["sales_quotations", quotation], ["sales_orders", order]]) {
      await writer.beginTransaction();
      await writer.query(`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`, [id]);
      await f.db.beginTransaction();
      await assert.rejects(checker.countOpenFlows(f.db, f.customerId), { code: "ER_LOCK_WAIT_TIMEOUT" });
      await f.db.rollback();
      await writer.rollback();
    }

    await f.db.beginTransaction();
    assert.deepEqual(await checker.countOpenFlows(f.db, f.customerId), [
      { documentType: "quotation", openCount: 1 }, { documentType: "sales_order", openCount: 0 }
    ]);
    await f.db.execute("UPDATE sales_quotations SET status='EXPIRED' WHERE id=?", [quotation]);
    await f.db.execute("UPDATE sales_orders SET status='PARTIALLY_FULFILLED' WHERE id=?", [order]);
    assert.deepEqual(await checker.countOpenFlows(f.db, f.customerId), [
      { documentType: "quotation", openCount: 0 }, { documentType: "sales_order", openCount: 1 }
    ]);
  } finally {
    await f.db.rollback();
    await writer.end();
  }
});
