import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CustomerAttachmentService } from "../../src/modules/customer/CustomerAttachmentService.js";
import { CustomerAttachmentStorage, customerAttachmentStoredName } from "../../src/services/customerFile/CustomerAttachmentStorage.js";

import databaseConfig from "../../config/database.js";
import { normalizeDatabaseConfig } from "../../src/framework/configuration/normalizeDatabaseConfig.js";
import { CustomerAuditLogService } from "../../src/modules/customer/CustomerAuditLogService.js";
import { CustomerService } from "../../src/modules/customer/CustomerService.js";
import { createCustomerOpenFlowCheckers } from "../../src/modules/customer/customerOpenFlowCheckers.js";
import { RequestContextService } from "../../src/services/context/RequestContextService.js";
import { createMySqlDatabasePool } from "../../src/services/mysqldatabase/connection.js";
import { MySqlDatabaseService } from "../../src/services/mysqldatabase/MySqlDatabaseService.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function fixture(t) {
  const config = normalizeDatabaseConfig(databaseConfig);
  const time = { nowMs: Date.now };
  const context = new RequestContextService({ services: { require: () => time } });
  const db = new MySqlDatabaseService({ pool: createMySqlDatabasePool(config), config, context });
  const code = "C32-" + randomUUID().slice(0, 12);
  const now = Date.now();
  let id = null, actorId = null;
  t.after(async () => {
    try {
      if (id) {
        await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [id]);
        await db.execute("DELETE FROM customer_bank_accounts WHERE customer_id = ?", [id]);
        await db.execute("DELETE FROM customer_attachments WHERE customer_id = ?", [id]);
        await db.execute("DELETE FROM customer_activation_requests WHERE customer_id = ?", [id]);
        await db.execute("DELETE FROM sales_quotations WHERE customer_id = ?", [id]);
        await db.execute("DELETE FROM customers WHERE id = ?", [id]);
      }
      if (actorId) {
        await db.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ?", [actorId]);
        await db.execute("DELETE FROM users WHERE id = ?", [actorId]);
      }
    } finally {
      await db.shutdown();
    }
  });
  const [user] = await db.execute(
    "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, 'unused', ?, ?, ?)",
    [code, code, now, now]);
  actorId = user.insertId;
  const [customer] = await db.execute(
    "INSERT INTO customers (customer_code, customer_code_key, legal_name, legal_name_key, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', 1, ?, ?)",
    [code, code, code, code, now, now]);
  id = customer.insertId;
  const command = { actorId, id, version: 1, reason: "Synthetic lifecycle check", requestId: randomUUID(), idempotencyKey: randomUUID() };
  const service = options => new CustomerService({ database: db, time, actorVerifier: async () => ({ username: code }), ...options });
  async function unchanged() {
    const [[row]] = await db.query("SELECT status, version FROM customers WHERE id = ?", [id]);
    assert.deepEqual(row, { status: "draft", version: 1 });
    const [audit] = await db.query("SELECT id FROM customer_audit_logs WHERE customer_id = ?", [id]);
    const [operations] = await db.query("SELECT id FROM customer_operation_requests WHERE actor_user_id = ? AND idempotency_key = ?", [actorId, command.idempotencyKey]);
    assert.deepEqual(audit, []);
    assert.deepEqual(operations, []);
  }
  return { db, service, command, code, now, unchanged };
}

integrationTest("TC-032 pending activation blocks archive with a locking MySQL read", async t => {
  const { db, service, command, now, unchanged } = await fixture(t);
  await db.execute(`INSERT INTO customer_activation_requests
    (customer_id, requested_by, customer_version, critical_snapshot_hash, summary,
     approval_setting_value, approval_setting_version, requested_at, status)
    VALUES (?, ?, 1, ?, '{}', 1, 1, ?, 'pending')`, [command.id, command.actorId, Buffer.alloc(32), now]);
  const [customer] = createCustomerOpenFlowCheckers();
  const openFlowCheckers = [customer];
  for (const [module, documentTypes] of Object.entries({
    sales: ["quotation", "sales_order"], fulfillment: ["fulfillment", "shipment"],
    returns: ["customer_return"], ar: ["credit_note", "invoice", "receipt", "refund"]
  })) {
    openFlowCheckers.push(Object.freeze({
      module, documentTypes, contract: "customer-open-flow-checker/v2",
      async countOpenFlows() { return documentTypes.map(documentType => ({ documentType, openCount: 0 })); }
    }));
  }
  await assert.rejects(service({ openFlowCheckers }).archive(command), {
    statusCode: 409, publicCode: "CUSTOMER_OPEN_FLOWS",
    publicDetails: { blockers: [{ module: "customer", documentType: "activation_request" }] }
  });
  await unchanged();
});

integrationTest("TC-032 MySQL restrictive quotation FK rolls back the preceding deletion audit and operation", async t => {
  const { db, service, command, code, now, unchanged } = await fixture(t);
  await db.execute(`INSERT INTO sales_quotations
    (quotation_number, status, customer_id, customer_code_snapshot, customer_name_snapshot, currency_code,
     quotation_date, valid_until, line_count, total_amount, created_at, updated_at, last_business_updated_at)
    VALUES (?, 'DRAFT', ?, ?, ?, 'HKD', '2026-01-01', '2026-01-02', 1, 0, ?, ?, ?)`,
  [code, command.id, code, code, now, now, now]);
  let inserted = false;
  const audit = new CustomerAuditLogService();
  const customer = service({ audit: { async record(connection, input) {
    await audit.record(connection, input);
    const [rows] = await connection.query("SELECT id FROM customer_audit_logs WHERE customer_id = ? AND action = 'customer.delete'", [command.id]);
    inserted = rows.length === 1;
  } } });
  await assert.rejects(customer.deleteDraft(command), { statusCode: 409, publicCode: "CUSTOMER_REFERENCED" });
  assert.equal(inserted, true);
  await unchanged();
});

integrationTest("TC-032 incomplete checker set fails closed and rolls back the MySQL operation", async t => {
  const { service, command, unchanged } = await fixture(t);
  await assert.rejects(service({ openFlowCheckers: [] }).archive(command), {
    statusCode: 409, publicCode: "CUSTOMER_REFERENCE_CHECK_UNAVAILABLE"
  });
  await unchanged();
});

integrationTest("TC-032 MySQL draft deletion preserves inactive bank accounts", async t => {
  const { db, command, now, service, unchanged } = await fixture(t);
  const customer = service({ actorVerifier: async () => ({ permissions: ["customer.view", "customer.mgmt", "customer.bank.view"] }) });
  const blocked = { statusCode: 409, publicCode: "CUSTOMER_DELETE_NOT_ALLOWED", publicDetails: { blockers: ["bank_account"] } };
  await db.execute(`INSERT INTO customer_bank_accounts
    (customer_id, status, crypto_context, account_holder_name, bank_name, account_ciphertext, account_iv,
     account_auth_tag, encryption_key_id, account_blind_index, blind_index_key_id, last_four, account_length, created_at, updated_at)
    VALUES (?, 'inactive', ?, 'Synthetic', 'Synthetic', ?, ?, ?, 'fixture', ?, 'fixture', '1010', 12, ?, ?)`,
  [command.id, randomUUID(), randomBytes(16), randomBytes(12), randomBytes(16), randomBytes(32), now, now]);
  await assert.rejects(service().deleteDraft(command), {
    statusCode: 409, publicCode: "CUSTOMER_DELETE_NOT_ALLOWED", publicDetails: undefined
  });
  await assert.rejects(customer.deleteDraft(command), blocked);
  await unchanged();
  // Fixture cleanup only. Disabling a bank account never removes its row.
  const [bank] = await db.execute("DELETE FROM customer_bank_accounts WHERE customer_id = ?", [command.id]);
  assert.equal(bank.affectedRows, 1);
  assert.deepEqual(await service().deleteDraft(command), { id: command.id });
});

integrationTest("TC-032 MySQL draft deletion preserves attachment metadata and bytes until explicit attachment removal", async t => {
  const { db, command, code, now, service, unchanged } = await fixture(t);
  const customer = service();
  const blocked = { statusCode: 409, publicCode: "CUSTOMER_DELETE_NOT_ALLOWED", publicDetails: undefined };
  const root = await mkdtemp(path.join(os.tmpdir(), "customer-032-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { generalRoot: path.join(root, "general"), bankSensitiveRoot: path.join(root, "bank"), tempRoot: path.join(root, "temp") };
  const operationId = randomUUID();
  const name = customerAttachmentStoredName(operationId);
  const file = path.join(config.generalRoot, name);
  const content = Buffer.from("synthetic attachment");
  await mkdir(config.generalRoot);
  await writeFile(file, content);
  await db.execute(`INSERT INTO customer_operation_requests
    (id, actor_user_id, route_key, idempotency_key, payload_hash, status, created_at, updated_at)
    VALUES (?, ?, 'customer.attachment.upload', ?, ?, 'succeeded', ?, ?)`,
  [operationId, command.actorId, randomUUID(), randomBytes(32), now, now]);
  const [attachment] = await db.execute(`INSERT INTO customer_attachments
    (customer_id, sensitivity, document_type, status, operation_id, display_name, original_filename, stored_name,
     mime_type, extension, size_bytes, sha256, storage_class, scan_status, created_at, updated_at)
    VALUES (?, 'general', 'other', 'delete_failed', ?, 'Synthetic', 'synthetic.pdf', ?,
            'application/pdf', 'pdf', 20, ?, 'general_private', 'clean', ?, ?)`,
  [command.id, operationId, name, createHash("sha256").update(content).digest(), now, now]);
  await assert.rejects(customer.deleteDraft(command), blocked);
  await unchanged();
  const [files] = await db.query("SELECT status FROM customer_attachments WHERE customer_id = ?", [command.id]);
  assert.deepEqual(files, [{ status: "delete_failed" }]);
  assert.deepEqual(await readFile(file), content);
  const storage = new CustomerAttachmentStorage({ config, encryption: { activeKeyId: "unused" }, scanner: {}, fileTypes: {} });
  const attachments = new CustomerAttachmentService({
    database: db, time: { nowMs: Date.now }, storage,
    authorize: async () => ({ username: code, permissions: ["customer.view", "customer.mgmt"] })
  });
  await attachments.delete({ ...command, customerId: command.id, attachmentId: attachment.insertId });
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(await customer.deleteDraft(command), { id: command.id });
});
