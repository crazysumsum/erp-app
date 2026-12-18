import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { arCustomerOpenFlowChecker as checker } from "../../src/modules/ar/ArCustomerOpenFlowChecker.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest("AR archive reads uncommitted opening balances on its own transaction and waits for another writer", async (t) => {
  async function transaction() {
    const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
      socketPath: process.env.DB_SOCKET_PATH, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME, supportBigNumbers: true, bigNumberStrings: true });
    t.after(async () => { try { await db.rollback(); } finally { await db.end(); } });
    await db.beginTransaction();
    return db;
  }

  const writer = await transaction(), reader = await transaction();
  const now = Date.now(), code = "AR-" + randomUUID().slice(0, 12);
  const [{ insertId: id }] = await writer.query("INSERT INTO customers SET ?", {
    customer_code: code, customer_code_key: code.toLowerCase(), legal_name: code, legal_name_key: code.toLowerCase(),
    default_currency_code: "HKD", status: "active", version: 1, created_at: now, updated_at: now
  });
  const audit = { created_by_label: "fixture", created_at: now, updated_at: now };
  const party = { customer_id: id, customer_code_snapshot: code, customer_name_snapshot: code,
    currency_code: "HKD", currency_decimal_places: 2, ...audit };
  const day = "2026-12-17";
  const [{ insertId: invoiceId }] = await writer.query("INSERT INTO ar_invoices SET ?", {
    ...party, status: "CONFIRMED", opening_reference: code, active_opening_reference: code, invoice_number: code,
    invoice_date: day, due_date: day, total_amount: "1.00", outstanding_amount: "1.00"
  });
  await writer.query("INSERT INTO ar_receipts SET ?", {
    ...party, status: "CONFIRMED", receipt_date: day, payment_method: "CASH", amount: "1.00", available_amount: "0.00", allocated_amount: "1.00"
  });
  const [{ insertId: creditId }] = await writer.query("INSERT INTO ar_credit_notes SET ?", {
    ...party, status: "CONFIRMED", invoice_id: invoiceId, credit_date: day, reason: "synthetic", total_amount: "0.25", available_amount: "0.25"
  });
  await writer.query("INSERT INTO ar_refunds SET ?", {
    ...audit, credit_note_id: creditId, customer_id: id, currency_code: "HKD", amount: "0.25", payment_method: "CASH", refund_date: day
  });

  const counts = async db => (await checker.countOpenFlows(db, id)).map(row => row.openCount);
  assert.deepEqual(await counts(writer), [1, 1, 0, 1]);
  await reader.query("SET SESSION innodb_lock_wait_timeout = 1");
  await assert.rejects(counts(reader), { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 });
  await writer.rollback();
  assert.deepEqual(await counts(reader), [0, 0, 0, 0]);
});
