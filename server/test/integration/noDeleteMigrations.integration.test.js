import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { deleteStatement, migrationUser, up as protectMasters } from "../../database/migrations/0145_protect_business_master_deletes.js";
import { up as protectAudits } from "../../database/migrations/0146_protect_audit_deletes.js";
import { createTestCurrency } from "../sales/phase1/fixtures.js";
import { ADMIN_CONFIG, runRunner, scratchDatabase } from "./supplierScratchDatabase.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const masterTables = ["currencies", "payment_terms"];
const auditTables = ["user_audit_logs", "item_audit_logs", "supplier_audit_logs", "customer_audit_logs",
  "business_master_audit_logs", "sales_audit_logs", "sales_order_status_history"];

async function seed(db, tables) {
  const tag = randomUUID().slice(0, 12);
  const now = Date.now();
  const times = { created_at: now, updated_at: now };
  const insert = async (table, row) => (await db.query("INSERT INTO ?? SET ?", [table, row]))[0].insertId;
  if (tables === masterTables) {
    const payment_terms = await insert("payment_terms", { code: tag, code_key: tag, name: tag, calculation_type: "IMMEDIATE",
      version: 1, status: "ACTIVE", ...times });
    return { currencies: await createTestCurrency(db, [], now), payment_terms };
  }

  const keys = {};
  const actor = { occurred_at: now, action: "CREATE", target_type: "TEST" };
  for (const table of ["user_audit_logs", "item_audit_logs", "supplier_audit_logs", "customer_audit_logs"]) {
    keys[table] = await insert(table, { ...actor, actor_username: tag, target_label: tag });
  }
  keys.business_master_audit_logs = await insert("business_master_audit_logs",
    { entity_type: "CURRENCY", entity_key: tag, action: "CREATE", result: "SUCCESS", created_at: now });
  keys.sales_audit_logs = await insert("sales_audit_logs", { ...actor, actor_label: tag, outcome: "SUCCESS" });
  const customer = await insert("customers", { customer_code: tag, customer_code_key: tag, legal_name: tag, legal_name_key: tag, ...times });
  const warehouse = await insert("inventory_warehouses", { warehouse_code: tag, normalized_code: tag, warehouse_name: tag, status: "ACTIVE", ...times });
  const order = await insert("sales_orders", { sales_order_number: tag, status: "DRAFT", source_type: "MANUAL", customer_id: customer,
    customer_code_snapshot: tag, customer_name_snapshot: tag, currency_code: "HKD", fulfillment_warehouse_id: warehouse,
    warehouse_code_snapshot: tag, warehouse_name_snapshot: tag, order_date: "2026-01-01", line_count: 1, total_amount: "0.0000",
    last_business_updated_at: now, ...times });
  keys.sales_order_status_history = await insert("sales_order_status_history", { sales_order_id: order, sequence_no: 1,
    to_status: "DRAFT", action: "CREATE", order_version_after: 1, event_id: randomUUID(), actor_label: tag, occurred_at: now });
  return keys;
}

async function checkDeletes(db, keys, allowed = false) {
  for (const [table, id] of Object.entries(keys)) {
    const args = [table, table === "currencies" ? "code" : "id", id];
    const remove = () => db.query("DELETE FROM ?? WHERE ?? = ?", args);
    if (allowed) assert.equal((await remove())[0].affectedRows, 1);
    else await assert.rejects(remove, { errno: 1644, sqlState: "45000", sqlMessage: `${table} rows cannot be deleted` });
    const [remaining] = await db.query("SELECT 1 FROM ?? WHERE ?? = ?", args);
    assert.equal(remaining.length, allowed ? 0 : 1, table);
  }
}

async function asTemporaryUser(admin, database, tables, user, work) {
  const [[{ host }]] = await admin.query("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host");
  const password = randomBytes(24).toString("hex");
  await admin.query("CREATE USER ?@? IDENTIFIED BY ?", [user, host, password]);
  let db;
  try {
    for (const table of tables) await admin.query("GRANT SELECT, DELETE ON ??.?? TO ?@?", [database, table, user, host]);
    db = await mysql.createConnection({ ...ADMIN_CONFIG(), database, user, password, multipleStatements: false });
    assert.equal((await db.query("SELECT SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS name"))[0][0].name, user);
    await work(db);
  } finally {
    try { await db?.end(); } finally { await admin.query("DROP USER ?@?", [user, host]); }
  }
}

async function verify(t, tables, up) {
  const { name, connection: admin } = await scratchDatabase(t);
  await runRunner(name);
  await admin.query("SET SESSION lock_wait_timeout=37");
  async function checkTimeout() {
    const [[{ timeout }]] = await admin.query("SELECT @@SESSION.lock_wait_timeout AS timeout");
    assert.equal(Number(timeout), 37);
  }
  await up(admin);
  await checkTimeout();
  for (const table of tables) {
    const [rows] = await admin.query(`SELECT action_timing AS timing, action_statement AS body FROM information_schema.triggers
      WHERE trigger_schema=DATABASE() AND event_object_table=? AND event_manipulation='DELETE'`, [table]);
    assert.deepEqual(rows, [{ timing: "BEFORE", body: deleteStatement(table) }]);
  }

  // Exercise the actual application login without granting it access to another schema.
  const app = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), socketPath: process.env.DB_SOCKET_PATH,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  try {
    await app.beginTransaction();
    await checkDeletes(app, await seed(app, tables));
  } finally {
    try { await app.rollback(); } finally { await app.end(); }
  }
  const keys = await seed(admin, tables);
  await checkDeletes(admin, keys);
  await asTemporaryUser(admin, name, tables, migrationUser.toUpperCase(), db => checkDeletes(db, keys));
  await asTemporaryUser(admin, name, tables, migrationUser, async db => {
    if (tables === masterTables) {
      const [customer] = await admin.query("INSERT INTO customers SET ?", { customer_code: "fixture", customer_code_key: "fixture",
        legal_name: "Fixture", legal_name_key: "fixture", default_currency_code: keys.currencies, default_payment_term_id: keys.payment_terms,
        created_at: Date.now(), updated_at: Date.now() });
      await assert.rejects(db.query("DELETE FROM currencies WHERE code=?", [keys.currencies]), { errno: 1451 });
      await assert.rejects(db.query("DELETE FROM payment_terms WHERE id=?", [keys.payment_terms]), { errno: 1451 });
      await admin.query("DELETE FROM customers WHERE id=?", [customer.insertId]);
    }
    await checkDeletes(db, keys, true);
  });

  const table = tables[0], trigger = `trg_${table}_delete`;
  await admin.query("DROP TRIGGER ??", [trigger]);
  await up(admin);
  await checkTimeout();
  await admin.query("DROP TRIGGER ??", [trigger]);
  await admin.query("CREATE TRIGGER ?? BEFORE DELETE ON ?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='drift'", [trigger, table]);
  await assert.rejects(() => up(admin), { message: `Incompatible existing trigger: ${trigger}` });
  await checkTimeout();
}

integrationTest("0145 protects master rows and preserves foreign keys for the migration login", t => verify(t, masterTables, protectMasters));
integrationTest("0146 protects all seven audit and status tables except for the exact migration login", t => verify(t, auditTables, protectAudits));
