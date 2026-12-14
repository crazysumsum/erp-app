import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import mysql from "mysql2/promise";

import { CustomerImportService } from "../../src/modules/customer/CustomerImportService.js";
import { CustomerService } from "../../src/modules/customer/CustomerService.js";
import { CustomerAuditLogService } from "../../src/modules/customer/CustomerAuditLogService.js";
import { parseAndPrecheckCustomerCsv } from "../../src/modules/customer/import/CustomerImportProcessor.js";
import { CUSTOMER_IMPORT_COLUMN_NAMES } from "../../src/modules/customer/import/customerCsvSchema.js";
import { CustomerImportStorage } from "../../src/services/customerImport/CustomerImportStorage.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

function connectToTestDatabase() {
  return mysql.createConnection({
    host: process.env.DB_HOST || "127.0.0.1", port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: process.env.DB_NAME || "erp_dev"
  });
}

integrationTest("TC-059 real MySQL Customer precheck persists evidence without changing Customer aggregates", async (t) => {
  const connection = await connectToTestDatabase();
  const storageRoot = await mkdtemp(path.join(os.tmpdir(), "customer-import-integration-"));
  const suffix = randomUUID().slice(0, 8); const nowMs = Date.now();
  const [user] = await connection.execute(
    "INSERT INTO users (username,password_hash,display_name,created_at,updated_at) VALUES (?,?,?,?,?)",
    [`customer-import-${suffix}`, "unused", "Customer Import Test", nowMs, nowMs]
  );
  const actor = { id: Number(user.insertId), username: `customer-import-${suffix}` };
  const jobIds = [];
  const customerIds = [];
  t.after(async () => {
    for (const jobId of jobIds) {
      await connection.execute("DELETE FROM customer_audit_logs WHERE target_type = 'import' AND target_id = ?", [jobId]);
      await connection.execute("DELETE FROM customer_import_jobs WHERE id = ?", [jobId]);
    }
    await connection.execute("DELETE FROM customer_audit_logs WHERE actor_user_id = ?", [actor.id]);
    await connection.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ?", [actor.id]);
    for (const id of customerIds) {
      await connection.execute("DELETE FROM customer_activation_requests WHERE customer_id = ?", [id]);
      await connection.execute("DELETE FROM customers WHERE id = ?", [id]);
    }
    await connection.execute("DELETE FROM users WHERE id = ?", [actor.id]);
    await connection.end(); await rm(storageRoot, { recursive: true, force: true });
  });
  const database = {
    query: (...args) => connection.query(...args), execute: (...args) => connection.execute(...args),
    async withTransaction(work) {
      await connection.beginTransaction();
      try { const result = await work(connection); await connection.commit(); return result; }
      catch (error) { await connection.rollback(); throw error; }
    }
  };
  const idempotencyKey = randomUUID();
  const storage = new CustomerImportStorage({ config: { root: storageRoot, maxFileBytes: 20 * 1024 * 1024 } });
  const service = new CustomerImportService({
    database, time: { nowMs: () => Date.now() }, storage, audit: new CustomerAuditLogService(),
    authorize: async () => ({ username: actor.username })
  });
  const unique = randomUUID().slice(0, 8); const values = Object.fromEntries(CUSTOMER_IMPORT_COLUMN_NAMES.map((name) => [name, ""]));
  Object.assign(values, { customerCode: `TC059-${unique}`, legalName: `TC059 Customer ${unique}`, defaultCurrencyCode: "HKD" });

  const tradingName = `TC059 shared trade name ${unique}`;
  const [existing] = await connection.execute(`INSERT INTO customers
    (customer_code, customer_code_key, legal_name, legal_name_key, trading_name, trading_name_key, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
    `TC059-EXISTING-${unique}`, `tc059-existing-${unique}`, `Existing TC059 ${unique}`, `existing tc059 ${unique}`,
    tradingName, tradingName.toLowerCase(), nowMs, nowMs
  ]);
  customerIds.push(existing.insertId);
  const collisionCode = "TC059-COLLISION-" + unique;
  const [collisionTarget] = await connection.execute(`INSERT INTO customers
    (customer_code, customer_code_key, legal_name, legal_name_key, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`,
  [collisionCode, collisionCode.toLowerCase(), collisionCode, collisionCode.toLowerCase(), nowMs, nowMs]);
  customerIds.push(collisionTarget.insertId);
  const warningValues = { ...values, customerCode: `TC059-WARN-${unique}`, legalName: `TC059 warning ${unique}`, tradingName };
  const codeOnlyUpdate = { ...values, customerCode: "TC059-EXISTING-" + unique, legalName: "Updated TC059 " + unique };
  const nameCollision = { ...values, customerCode: collisionCode, legalName: "Existing TC059 " + unique };
  const csvRows = [values, warningValues, codeOnlyUpdate, nameCollision].map(row => CUSTOMER_IMPORT_COLUMN_NAMES.map(name => row[name]).join(","));
  const content = Buffer.from(`\uFEFF${CUSTOMER_IMPORT_COLUMN_NAMES.join(",")}\r\n${csvRows.join("\r\n")}\r\n`);
  const digest = createHash("sha256").update(content).digest("hex");
  const [[before]] = await connection.query("SELECT COUNT(*) AS count FROM customers");
  const upload = {
    actorId: Number(actor.id), claimedRoles: [], claimedPermissions: [], idempotencyKey,
    templateVersion: "v1", mode: "upsert", fileSha256: digest, content, requestId: "tc-059", ip: "127.0.0.1"
  };
  const uploaded = await service.createFromUpload(upload);
  const jobId = uploaded.id;
  jobIds.push(jobId);
  assert.deepEqual(await service.createFromUpload(upload), uploaded);
  const [[jobs]] = await connection.execute("SELECT COUNT(*) AS total FROM customer_import_jobs WHERE created_by=?", [actor.id]);
  assert.equal(Number(jobs.total), 1);
  const claimed = await service.claimForPrecheck({ leaseOwner: "tc-059", leaseDurationMs: 30_000 });
  await service.preparePrecheck({ jobId, leaseOwner: "tc-059" });
  const source = await service.readSource(claimed);
  const result = await parseAndPrecheckCustomerCsv({
    source, mode: claimed.mode, connection: database, batchSize: 100,
    onRows: (rows) => service.appendPrecheckRows({ jobId, leaseOwner: "tc-059", leaseDurationMs: 30_000, rows })
  });
  const summary = await service.recordPrecheck({ jobId, leaseOwner: "tc-059", ...result });
  const [[after]] = await connection.query("SELECT COUNT(*) AS count FROM customers");
  assert.equal(Number(after.count), Number(before.count));
  assert.equal(summary.status, "ready_with_errors");
  assert.deepEqual([summary.totalCount, summary.validCount, summary.warningCount, summary.invalidCount], [4, 2, 1, 1]);
  const { rows } = await service.get({ actorId: actor.id, id: jobId, rowStatus: "warning" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rowNumber, 2);
  assert.deepEqual(rows[0].errors, []);
  assert.deepEqual(rows[0].warnings, [{
    field: "tradingName", code: "IMPORT_TRADING_NAME_DUPLICATE", message: "tradingName 與現有 Customer 相同"
  }]);
  const [[matching]] = await connection.execute(`SELECT operation, match_customer_id, expected_customer_version, normalized_payload
    FROM customer_import_rows WHERE job_id = ? AND \`row_number\` = 3`, [jobId]);
  assert.deepEqual([matching.operation, Number(matching.match_customer_id), Number(matching.expected_customer_version)], ["update", existing.insertId, 1]);
  const [[collision]] = await connection.execute("SELECT status,errors,applied_customer_id FROM customer_import_rows WHERE job_id=? AND `row_number`=4", [jobId]);
  assert.equal(collision.status, "invalid");
  assert.ok(collision.errors.some(error => error.code === "IMPORT_LEGAL_NAME_TAKEN"));
  assert.equal(collision.applied_customer_id, null);
  const [[unused]] = await connection.execute("SELECT legal_name,version FROM customers WHERE id=?", [collisionTarget.insertId]);
  assert.deepEqual([unused.legal_name, Number(unused.version)], [collisionCode, 1]);

  await connection.execute("UPDATE customers SET status='pending_approval' WHERE id=?", [existing.insertId]);
  const [pending] = await connection.execute(`INSERT INTO customer_activation_requests
    (customer_id,requested_by,customer_version,critical_snapshot_hash,summary,approval_setting_value,approval_setting_version,requested_at)
    VALUES (?,?,1,?,JSON_OBJECT(),1,1,?)`, [existing.insertId, actor.id, Buffer.alloc(32), nowMs]);
  const customers = new CustomerService({ database, time: { nowMs: () => nowMs } });
  const updatedId = await database.withTransaction(executor => customers.applyImportRowInTransaction(executor, {
    job: { id: jobId, activation_mode: "draft" },
    row: matching, actor: { ...actor, permissions: ["customer.view", "customer.mgmt"] }, nowMs
  }));
  assert.equal(updatedId, existing.insertId);
  const [[changed]] = await connection.execute("SELECT legal_name,status,version FROM customers WHERE id=?", [updatedId]);
  assert.deepEqual([changed.legal_name, changed.status, Number(changed.version)], [codeOnlyUpdate.legalName, "draft", 3]);
  const [[invalidated]] = await connection.execute("SELECT status FROM customer_activation_requests WHERE id=?", [pending.insertId]);
  assert.equal(invalidated.status, "invalidated");
  const [updateAudits] = await connection.execute(
    "SELECT action,request_id FROM customer_audit_logs WHERE customer_id=? AND action IN ('customer.update','approval.invalidate') ORDER BY id", [updatedId]
  );
  assert.deepEqual(updateAudits.map(row => [row.action, row.request_id]), [
    ["approval.invalidate", "import-" + jobId], ["customer.update", "import-" + jobId]
  ]);

  const [[persisted]] = await connection.query("SELECT status, normalized_payload FROM customer_import_rows WHERE job_id = ? AND `row_number` = 1", [jobId]);
  assert.ok(persisted);
  assert.doesNotMatch(JSON.stringify(persisted.normalized_payload), /bank|attachment|secret/iu);
  const [auditRows] = await connection.execute(
    "SELECT action, request_id FROM customer_audit_logs WHERE target_type = 'import' AND target_id = ? ORDER BY id",
    [jobId]
  );
  assert.deepEqual(auditRows.map(event => [event.action, event.request_id]), [
    ["import.upload", "tc-059"],
    ["import.precheck", "import-" + jobId]
  ]);

  const operationId = randomUUID();
  const staged = await storage.stageSource({ operationId, content, expectedSha256: digest });
  const recoveryKey = randomUUID();
  await connection.execute(`INSERT INTO customer_operation_requests
     (id,actor_user_id,route_key,idempotency_key,payload_hash,status,created_at,updated_at)
     VALUES (?,?,'customer.import.upload',?,?,'processing',0,0)`,
  [operationId, actor.id, recoveryKey, Buffer.alloc(32)]);
  const [recovery] = await connection.execute(`INSERT INTO customer_import_jobs
     (idempotency_key,template_version,operation_id,source_stored_name,source_sha256,source_storage_status,mode,status,created_by,created_at,updated_at)
     VALUES (?,'v1',?,?,?,'processing','upsert','uploaded',?,0,0)`,
  [recoveryKey, operationId, staged.storedName, staged.sha256, actor.id]);
  jobIds.push(recovery.insertId);
  assert.deepEqual(await service.recoverFiles({ staleBefore: 1, limit: 1 }), { recovered: 1, failed: 0 });
  const [[recovered]] = await connection.execute("SELECT source_storage_status FROM customer_import_jobs WHERE id=?", [recovery.insertId]);
  assert.equal(recovered.source_storage_status, "active");
  const [[recoveryAudit]] = await connection.execute("SELECT request_id,detail FROM customer_audit_logs WHERE target_type='import' AND target_id=? AND action='import.upload'", [recovery.insertId]);
  assert.equal(recoveryAudit.request_id, "import-" + recovery.insertId);
  assert.equal(recoveryAudit.detail.after.recovered, true);
});

integrationTest("Customer precheck reports an invalid currency on its row and keeps the valid row", async (t) => {
  const connection = await connectToTestDatabase();
  t.after(() => connection.end());
  const suffix = randomUUID().slice(0, 8);
  const rows = [
    { customerCode: `IMPORT-VALID-${suffix}`, legalName: `Import valid ${suffix}`, defaultCurrencyCode: "HKD" },
    { customerCode: `IMPORT-INVALID-${suffix}`, legalName: `Import invalid ${suffix}`, defaultCurrencyCode: "港元" }
  ];
  const csv = [CUSTOMER_IMPORT_COLUMN_NAMES.join(","), ...rows.map((row) =>
    CUSTOMER_IMPORT_COLUMN_NAMES.map((name) => row[name] ?? "").join(",")), ""].join("\r\n");

  const result = await parseAndPrecheckCustomerCsv({ source: Buffer.from(csv), mode: "create_only", connection, batchSize: 2 });

  assert.equal(result.jobLevelError, undefined);
  assert.deepEqual(result.counts, { total: 2, valid: 1, warning: 0, invalid: 1 });
  assert.equal(result.rows[0].status, "valid");
  assert.equal(result.rows[0].normalizedPayload.root.defaultCurrencyCode, "HKD");
  assert.equal(result.rows[1].status, "invalid");
  assert.deepEqual(result.rows[1].errors.map(({ field, code }) => [field, code]), [
    ["defaultCurrencyCode", "IMPORT_CURRENCY_NOT_ACTIVE"]
  ]);
});
