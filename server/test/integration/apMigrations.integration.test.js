import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { nextDocumentNumber } from "../../src/modules/accounts-payable/apCommand.js";
import { SystemTimeService } from "../../src/services/time/SystemTimeService.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const permissions = [
  "ap.credit.mgmt", "ap.invoice.mgmt", "ap.invoice.price.override", "ap.payment.mgmt", "ap.refund.mgmt", "ap.view"
];

async function connect(t) {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET_PATH, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  t.after(() => db.end());
  return db;
}

integrationTest("AP installs exactly twelve tables and registers the six permissions without default role grants", async (t) => {
  const db = await connect(t);
  const [tables] = await db.query(
    "SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LEFT(TABLE_NAME, 3) = 'ap_' ORDER BY TABLE_NAME"
  );
  assert.deepEqual(tables.map(({ TABLE_NAME }) => TABLE_NAME), [
    "ap_audit_logs", "ap_credit_applications", "ap_credit_note_lines", "ap_credit_notes",
    "ap_document_sequences", "ap_invoice_followups", "ap_invoice_lines", "ap_invoices", "ap_operation_requests",
    "ap_payment_allocations", "ap_payments", "ap_supplier_refunds"
  ]);
  for (const table of tables) {
    assert.equal(table.ENGINE, "InnoDB");
    assert.equal(table.TABLE_COLLATION, "utf8mb4_unicode_ci");
  }
  const { up: createFollowups } = await import("../../database/migrations/0142_create_invoice_followups.js");
  const timeout = async () => (await db.query("SELECT @@SESSION.lock_wait_timeout AS value"))[0][0].value;
  const previous = await timeout();
  await createFollowups(db);
  assert.equal(await timeout(), previous);
  for (const side of ["ap", "ar"]) {
    const table = side + "_invoice_followups";
    const [columns] = await db.query(`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table]);
    assert.deepEqual(columns.map(row => Object.values(row)), [
      ["invoice_id", "bigint unsigned", "NO", null, "PRI", ""],
      ["notes", "varchar(2000)", "NO", "", "", ""],
      ["version", "int unsigned", "NO", "1", "", ""],
      ["updated_at", "bigint unsigned", "NO", null, "", ""],
      ["updated_by", "bigint unsigned", "YES", null, "MUL", ""],
      ["updated_by_label", "varchar(190)", "NO", null, "", ""]
    ]);
    const [keys] = await db.query(`SELECT REFERENCED_TABLE_NAME, DELETE_RULE, UPDATE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY CONSTRAINT_NAME`, [table]);
    assert.deepEqual(keys.map(row => Object.values(row)), [[side + "_invoices", "RESTRICT", "RESTRICT"], ["users", "SET NULL", "RESTRICT"]]);
  }
  const [grants] = await db.query(
    "SELECT p.name, r.name AS role FROM permissions p LEFT JOIN role_permissions rp ON rp.permission_id = p.id LEFT JOIN roles r ON r.id = rp.role_id WHERE p.name LIKE 'ap.%' ORDER BY p.name"
  );
  assert.deepEqual(grants, permissions.map((name) => ({ name, role: null })));

  const { up } = await import("../../database/migrations/0143_unallocated_refunds.js");
  const [[{ wait }]] = await db.query("SELECT @@SESSION.lock_wait_timeout AS wait");
  await up(db);
  const [[{ restored }]] = await db.query("SELECT @@SESSION.lock_wait_timeout AS restored");
  assert.equal(restored, wait);
  const [refundColumns] = await db.query(`SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND
      ((TABLE_NAME = 'ap_payments' AND COLUMN_NAME = 'refunded_amount') OR
       (TABLE_NAME = 'ap_supplier_refunds' AND COLUMN_NAME IN ('payment_id', 'credit_note_id'))) ORDER BY TABLE_NAME, COLUMN_NAME`);
  assert.deepEqual(refundColumns.map(row => Object.values(row)), [
    ["ap_payments", "refunded_amount", "decimal(19,4)", "NO", "0.0000"],
    ["ap_supplier_refunds", "credit_note_id", "bigint unsigned", "YES", null],
    ["ap_supplier_refunds", "payment_id", "bigint unsigned", "YES", null]
  ]);
  const [foreignKeys] = await db.query(
    "SELECT COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ap_invoice_lines' AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY REFERENCED_TABLE_NAME, ORDINAL_POSITION"
  );
  assert.deepEqual(foreignKeys.map((row) => Object.values(row)), [
    ["invoice_id", "ap_invoices", "id"],
    ["goods_receipt_line_id", "goods_receipt_lines", "id"],
    ["goods_receipt_id", "goods_receipt_lines", "goods_receipt_id"],
    ["goods_receipt_id", "goods_receipts", "id"]
  ]);

  const [creditLineKeys] = await db.query(`
    SELECT COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
      FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ap_credit_note_lines'
       AND REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY REFERENCED_TABLE_NAME, ORDINAL_POSITION
  `);
  assert.deepEqual(creditLineKeys.map((row) => Object.values(row)), [
    ["credit_note_id", "ap_credit_notes", "id"],
    ["invoice_id", "ap_credit_notes", "invoice_id"],
    ["invoice_line_id", "ap_invoice_lines", "id"],
    ["supplier_return_line_id", "supplier_return_lines", "id"]
  ]);
});

integrationTest("0142 rejects a narrower follow-up notes column and restores the session lock timeout", async (t) => {
  const db = await connect(t);
  const { up: createFollowups } = await import("../../database/migrations/0142_create_invoice_followups.js");
  await db.query("SET SESSION lock_wait_timeout = 23");
  // Only change the metadata returned to the migration, never the installed table.
  const drifted = {
    async query(sql, params) {
      const result = await db.query(sql, params);
      if (sql.includes("information_schema.COLUMNS") && params[0] === "ar_invoice_followups") {
        const notes = result[0].find(column => column.COLUMN_NAME === "notes");
        assert.equal(notes.COLUMN_TYPE, "varchar(2000)");
        notes.COLUMN_TYPE = "varchar(1000)";
      }
      return result;
    }
  };
  await assert.rejects(createFollowups(drifted), /Unexpected invoice follow-up definition: ar_invoice_followups/u);
  const [[{ restored }]] = await db.query("SELECT @@SESSION.lock_wait_timeout AS restored");
  assert.equal(Number(restored), 23);
});

integrationTest("AP balances, invoice reservations, and audit immutability survive direct SQL writes", async (t) => {
  const db = await connect(t);
  const { ApBusinessMasterImpactChecker } = await import("../../src/modules/accounts-payable/ApBusinessMasterImpactChecker.js");
  const checker = new ApBusinessMasterImpactChecker({ database: db });
  await db.query("SET SESSION FOREIGN_KEY_CHECKS = 0");
  await db.beginTransaction();
  try {
    const supplier = "9000000000000000000";
    const receipt = "9000000000000000001";
    const receiptLine = "9000000000000000002";
    const invoiceKey = randomUUID().toUpperCase();
    const insertInvoice = (status, key, allocated, outstanding) => db.execute(
      "INSERT INTO ap_invoices (status, supplier_id, supplier_code_snapshot, supplier_name_snapshot, currency_code, currency_decimal_places, supplier_invoice_number, active_supplier_invoice_key, invoice_date, due_date, total_amount, allocated_amount, outstanding_amount, created_by_label, created_at, updated_at) VALUES (?, ?, 'AP-TEST', 'AP test', 'ZZZ', 2, ?, ?, '2026-11-20', '2026-11-24', 10, ?, ?, 'test', 1, 1)",
      [status, supplier, invoiceKey, key, allocated, outstanding]
    );
    const [invoice] = await insertInvoice("CONFIRMED", invoiceKey, 1, 9);
    await assert.rejects(insertInvoice("DRAFT", invoiceKey, 0, 10), { code: "ER_DUP_ENTRY" });
    await assert.rejects(insertInvoice("DRAFT", null, 1, 10), { code: "ER_CHECK_CONSTRAINT_VIOLATED" });
    const [second] = await insertInvoice("CONFIRMED", null, 10, 0);

    const insertReceiptLine = (invoiceId) => db.execute(
      "INSERT INTO ap_invoice_lines (invoice_id, line_no, line_type, goods_receipt_id, goods_receipt_line_id, active_goods_receipt_line_id, quantity, line_amount) VALUES (?, 1, 'RECEIPT', ?, ?, ?, 1, 10)",
      [invoiceId, receipt, receiptLine, receiptLine]
    );
    await insertReceiptLine(invoice.insertId);
    await assert.rejects(insertReceiptLine(second.insertId), { code: "ER_DUP_ENTRY" });
    await assert.rejects(db.execute(
      "INSERT INTO ap_invoice_lines (invoice_id, line_no, line_type, quantity, line_amount) VALUES (?, 2, 'EXPENSE', 1, 2)", [invoice.insertId]
    ), { code: "ER_CHECK_CONSTRAINT_VIOLATED" });

    const insertPayment = (status, allocated, available) => db.execute(
      "INSERT INTO ap_payments (status, supplier_id, supplier_code_snapshot, supplier_name_snapshot, currency_code, currency_decimal_places, payment_date, amount, allocated_amount, available_amount, payment_method, created_by_label, created_at, updated_at) VALUES (?, ?, 'AP-TEST', 'AP test', 'ZZZ', 2, '2026-11-24', 10, ?, ?, 'BANK_TRANSFER', 'test', 1, 1)",
      [status, supplier, allocated, available]
    );
    const [draft] = await insertPayment("DRAFT", 0, 10);
    await assert.rejects(db.execute("UPDATE ap_payments SET refunded_amount = 1, available_amount = 9 WHERE id = ?", [draft.insertId]),
      { code: "ER_CHECK_CONSTRAINT_VIOLATED" });
    await insertPayment("VOID", 0, 0);
    await assert.rejects(insertPayment("VOID", 0, 10), { code: "ER_CHECK_CONSTRAINT_VIOLATED" });
    const result = await checker.check({ entityType: "CURRENCY", entityKey: "ZZZ" });
    assert.deepEqual(
      { ...result, watermark: undefined },
      { status: "READY", activeDefaultCount: 0, openUseCount: 2, historicalCount: 2, watermark: undefined }
    );
    assert.match(result.watermark, /^ap:CURRENCY:ZZZ:[0-9a-f]{64}$/u);
    const term = await checker.check({ entityType: "PAYMENT_TERM", entityKey: "1" });
    assert.equal(term.status, "READY");
    assert.equal(term.openUseCount + term.historicalCount + term.activeDefaultCount, 0);

    const [audit] = await db.execute(
      "INSERT INTO ap_audit_logs (occurred_at, actor_label, action, outcome, target_type) VALUES (1, 'test', 'payment.confirmed', 'SUCCEEDED', 'PAYMENT')"
    );
    await assert.rejects(db.execute("UPDATE ap_audit_logs SET reason = 'changed' WHERE id = ?", [audit.insertId]), { sqlState: "45000" });
    await assert.rejects(db.execute("DELETE FROM ap_audit_logs WHERE id = ?", [audit.insertId]), { sqlState: "45000" });
  } finally {
    await db.rollback();
  }
});

integrationTest("AP credit and refund tables enforce amounts and accept their sequence and audit types", async (t) => {
  const db = await connect(t);
  // Use synthetic AP references; the AP credit-line foreign keys are checked above.
  await db.query("SET SESSION FOREIGN_KEY_CHECKS = 0");
  await db.beginTransaction();
  try {
    const insertCredit = (status, applied, refunded, available) => db.execute(`
      INSERT INTO ap_credit_notes (status, invoice_id, supplier_id, supplier_code_snapshot,
        supplier_name_snapshot, currency_code, currency_decimal_places, credit_date, reason,
        total_amount, applied_amount, refunded_amount, available_amount, created_by_label, created_at, updated_at)
      VALUES (?, 1, 1, 'TEST', 'Test supplier', 'XCM', 2, '2026-11-25', 'Test', 10, ?, ?, ?, 'test', 1, 1)
    `, [status, applied, refunded, available]);
    const invalidCheck = { code: "ER_CHECK_CONSTRAINT_VIOLATED" };
    const [credit] = await insertCredit("CONFIRMED", 3, 2, 5);
    const { lockCreditNote } = await import("../../src/modules/accounts-payable/apCreditFunds.js");
    const locked = await lockCreditNote(db, credit.insertId);
    assert.equal(locked.status, "CONFIRMED");
    assert.equal(locked.available_amount, "5.0000");
    assert.equal(locked.refunded_amount, "2.0000");
    assert.equal(await lockCreditNote(db, 0), null);
    await insertCredit("VOID", 0, 0, 0);
    await assert.rejects(insertCredit("CONFIRMED", 3, 2, 6), invalidCheck);
    await assert.rejects(insertCredit("CONFIRMED", -1, 0, 11), invalidCheck);
    await assert.rejects(insertCredit("VOID", 0, 1, 0), invalidCheck);

    const insertLine = (quantity, amount) => db.execute(`
      INSERT INTO ap_credit_note_lines (credit_note_id, invoice_id, line_no, invoice_line_id, base_quantity, amount)
      VALUES (?, 1, 1, 1, ?, ?)
    `, [credit.insertId, quantity, amount]);
    await assert.rejects(insertLine(null, 0), invalidCheck);
    await assert.rejects(insertLine(0, 10), invalidCheck);
    await insertLine(null, 10);
    const insertApplication = (isOrigin, amount) => db.execute(`
      INSERT INTO ap_credit_applications (credit_note_id, invoice_id, is_origin, amount, created_by_label, created_at)
      VALUES (?, 1, ?, ?, 'test', 1)
    `, [credit.insertId, isOrigin, amount]);
    await assert.rejects(insertApplication(2, 3), invalidCheck);
    await assert.rejects(insertApplication(1, 0), invalidCheck);
    await insertApplication(1, 3);

    const insertRefund = (method, amount, status = "DRAFT") => db.execute(`
      INSERT INTO ap_supplier_refunds (credit_note_id, supplier_id, currency_code, refund_date,
        amount, payment_method, status, created_by_label, created_at, updated_at)
      VALUES (?, 1, 'XCM', '2026-11-25', ?, ?, ?, 'test', 1, 1)
    `, [credit.insertId, amount, method, status]);
    await assert.rejects(insertRefund("CASH", 0), invalidCheck);
    await assert.rejects(insertRefund("INVALID", 2), invalidCheck);
    const [linked] = await insertRefund("CASH", 2);
    await assert.rejects(db.query("UPDATE ap_supplier_refunds SET credit_note_id = NULL WHERE id = ?", [linked.insertId]), invalidCheck);
    await assert.rejects(db.query("UPDATE ap_supplier_refunds SET payment_id = 1 WHERE id = ?", [linked.insertId]), invalidCheck);
    await insertRefund("CASH", 2, "CONFIRMED");
    await insertCredit("DRAFT", 0, 0, 10);
    await insertCredit("CONFIRMED", 10, 0, 0);
    const { ApBusinessMasterImpactChecker } = await import("../../src/modules/accounts-payable/ApBusinessMasterImpactChecker.js");
    const checker = new ApBusinessMasterImpactChecker({ database: db });
    const currencyImpact = await checker.check({ entityType: "CURRENCY", entityKey: "XCM" });
    assert.equal(currencyImpact.openUseCount, 3);
    assert.equal(currencyImpact.historicalCount, 3);

    const insertSequence = (type) => db.execute(
      "INSERT INTO ap_document_sequences (document_type, business_year, updated_at) VALUES (?, 9999, 1)", [type]
    );
    for (const type of ["INVOICE", "PAYMENT", "CREDIT_NOTE", "REFUND"]) await insertSequence(type);
    await assert.rejects(insertSequence("INVALID"), invalidCheck);
    const time = { at: (nowMs) => nowMs, fileDate: () => "9999-12-31" };
    const number = (documentType) => nextDocumentNumber(db, { documentType, time, nowMs: 1 });
    assert.equal(await number("CREDIT_NOTE"), "SCN-9999-000001");
    assert.equal(await number("REFUND"), "SRF-9999-000001");
    assert.equal(await number("REFUND"), "SRF-9999-000002");
    assert.equal(await number("INVOICE"), "APV-9999-000001");
    assert.equal(await number("PAYMENT"), "PMT-9999-000001");

    const insertAudit = (type) => db.execute(
      "INSERT INTO ap_audit_logs (occurred_at, actor_label, action, outcome, target_type) VALUES (1, 'test', 'test', 'SUCCEEDED', ?)", [type]
    );
    for (const type of ["INVOICE", "PAYMENT", "ALLOCATION", "CREDIT_NOTE", "CREDIT_APPLICATION", "REFUND"]) {
      await insertAudit(type);
    }
    await assert.rejects(insertAudit("INVALID"), invalidCheck);
  } finally {
    await db.rollback();
  }
});

integrationTest("AP invoice, payment and credit each restart their sequence at the business-year boundary", async (t) => {
  const db = await connect(t);
  const time = new SystemTimeService({ config: { application: { timeZone: "Asia/Hong_Kong" } } });
  const last = Date.parse("2096-12-31T15:59:59Z"), first = Date.parse("2096-12-31T16:00:00Z");
  const types = [["CREDIT_NOTE", "SCN"], ["INVOICE", "APV"], ["PAYMENT", "PMT"]];
  await db.beginTransaction();
  try {
    for (const [documentType, prefix] of types) {
      const number = (nowMs) => nextDocumentNumber(db, { documentType, time, nowMs });
      assert.equal(await number(last), `${prefix}-2096-000001`);
      assert.equal(await number(last), `${prefix}-2096-000002`);
      assert.equal(await number(first), `${prefix}-2097-000001`);
    }
    const [rows] = await db.execute(`SELECT document_type, business_year, next_value FROM ap_document_sequences
      WHERE business_year IN (2096, 2097) ORDER BY document_type, business_year`);
    assert.deepEqual(rows.map(({ document_type, business_year, next_value }) => [document_type, Number(business_year), Number(next_value)]),
      types.flatMap(([type]) => [[type, 2096, 3], [type, 2097, 2]]));
  } finally {
    await db.rollback();
  }
});
