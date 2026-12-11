import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import mysql from "mysql2/promise";

import { CustomerAuditLogService } from "../../src/modules/customer/CustomerAuditLogService.js";
import { CustomerImportService } from "../../src/modules/customer/CustomerImportService.js";
import { CustomerService } from "../../src/modules/customer/CustomerService.js";
import { CustomerImportStorage, customerImportStoredName } from "../../src/services/customerImport/CustomerImportStorage.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest("TC-060..063 import execution atomically resumes commit-unknown and publishes a safe result", async (t) => {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || "127.0.0.1", port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: process.env.DB_NAME || "erp_dev"
  });
  const storageRoot = await mkdtemp(path.join(os.tmpdir(), "customer-import-execution-"));
  const nowMs = Date.now(); const suffix = randomUUID().slice(0, 8); const operationId = randomUUID();
  const username = `customer-import-exec-${suffix}`;
  const [createdUser] = await connection.execute(
    "INSERT INTO users (username,password_hash,display_name,created_at,updated_at) VALUES (?,?,?,?,?)",
    [username, "unused", "Customer Import Execution", nowMs, nowMs]
  );
  const actorId = Number(createdUser.insertId); const cleanup = { jobId: null, customerId: null, extraJobId: null };
  t.after(async () => {
    await connection.execute("DELETE FROM customer_audit_logs WHERE actor_user_id = ?", [actorId]);
    if (cleanup.extraJobId) await connection.execute("DELETE FROM customer_import_jobs WHERE id = ?", [cleanup.extraJobId]);
    if (cleanup.jobId) await connection.execute("DELETE FROM customer_import_jobs WHERE id = ?", [cleanup.jobId]);
    if (cleanup.customerId) await connection.execute("DELETE FROM customers WHERE id = ?", [cleanup.customerId]);
    await connection.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ?", [actorId]);
    await connection.execute("DELETE FROM users WHERE id = ?", [actorId]);
    await connection.end(); await rm(storageRoot, { recursive: true, force: true });
  });
  await connection.execute(
    `INSERT INTO customer_operation_requests
       (id,actor_user_id,route_key,idempotency_key,payload_hash,status,resource_type,created_at,updated_at)
     VALUES (?,?,'customer.import.upload',?,?, 'succeeded','import',?,?)`,
    [operationId, actorId, randomUUID(), Buffer.alloc(32), nowMs, nowMs]
  );
  const [createdJob] = await connection.execute(
    `INSERT INTO customer_import_jobs
       (idempotency_key,template_version,operation_id,source_stored_name,source_sha256,source_storage_status,
        mode,activation_mode,approval_setting_value,approval_setting_version,status,created_by,confirmed_by,
        created_at,updated_at,confirmed_at)
     VALUES (?,'v1',?,?,?,'active','upsert','activate',0,1,'queued',?,?,?,?,?)`,
    [randomUUID(), operationId, customerImportStoredName(operationId), Buffer.alloc(32, 1), actorId, actorId, nowMs, nowMs, nowMs]
  );
  const jobId = Number(createdJob.insertId); cleanup.jobId = jobId;
  const payload = {
    root: { customerCode: `TC060-${suffix}`, legalName: `TC060 Customer ${suffix}`, tradingName: "", defaultCurrencyCode: "HKD", defaultPaymentTermId: null, accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null, website: "", generalPhone: "", generalEmail: "", notes: "" },
    address: { label: "Office", recipientCompanyDepartment: "", addressLine1: "1 Test Road", addressLine2: "", addressLine3: "", city: "", stateRegion: "", postalCode: "", countryCode: "HK", phone: "", notes: "", sortOrder: 0, purposes: [{ code: "billing", isDefault: true }] },
    contact: { name: "Import Contact", jobTitle: "", department: "", email: "", phone: "", mobile: "", preferredLanguage: "", notes: "", sortOrder: 0, purposes: [{ code: "general", isDefault: true }] },
    identifier: { identifierType: "tax", issuerCountryCode: "HK", identifierValue: `TAX-${suffix}`, validFrom: null, expiresAt: null, notes: "" },
    credit: { creditLimit: "1000.0000", creditCurrencyCode: "HKD", creditStatus: "normal" }
  };
  await connection.execute(
    `INSERT INTO customer_import_rows
       (job_id,\`row_number\`,operation,normalized_payload,status,errors,warnings)
     VALUES (?,1,'create',?,'valid',JSON_ARRAY(),JSON_ARRAY())`,
    [jobId, JSON.stringify(payload)]
  );

  let throwAfterCommit = false;
  const database = {
    query: (...args) => connection.query(...args), execute: (...args) => connection.execute(...args),
    async withTransaction(work) {
      await connection.beginTransaction();
      try {
        const result = await work(connection); await connection.commit();
        if (throwAfterCommit) { throwAfterCommit = false; throw Object.assign(new Error("commit response lost"), { code: "ECONNRESET" }); }
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    }
  };
  const storage = new CustomerImportStorage({ config: { root: storageRoot, maxFileBytes: 20 * 1024 * 1024 } });
  const audit = new CustomerAuditLogService();
  const imports = new CustomerImportService({
    database, time: { nowMs: () => Date.now() }, storage, audit,
    authorize: async () => ({ username }),
    loadPermissions: async () => ["customer.view", "customer.mgmt"]
  });
  const customers = new CustomerService({ database, time: { nowMs: () => Date.now() }, audit });
  assert.equal((await imports.claimForExecution({ leaseOwner: "tc-061", leaseDurationMs: 30_000 })).id, jobId);
  throwAfterCommit = true;
  const applied = await imports.processNextRow({
    jobId, leaseOwner: "tc-061", leaseDurationMs: 30_000,
    applyRow: (executor, context) => customers.applyImportRowInTransaction(executor, context)
  });
  const customerId = applied.appliedCustomerId; cleanup.customerId = customerId;
  assert.equal(applied.status, "applied");
  assert.equal(await imports.processNextRow({ jobId, leaseOwner: "tc-061", leaseDurationMs: 30_000, applyRow: () => assert.fail("terminal row replayed") }), null);
  const completed = await imports.finalizeExecution({ jobId, leaseOwner: "tc-061" });
  assert.equal(completed.status, "completed");
  assert.equal(completed.successCount, 1);
  const [auditRows] = await connection.execute(
    "SELECT action, request_id FROM customer_audit_logs WHERE actor_user_id = ? ORDER BY id",
    [actorId]
  );
  assert.deepEqual(auditRows.map(event => [event.action, event.request_id]), [
    ["customer.create", "import-" + jobId],
    ["customer.activate", "import-" + jobId],
    ["import.complete", "import-" + jobId]
  ]);

  const [[customer]] = await connection.query("SELECT status FROM customers WHERE id = ?", [customerId]);
  const [[row]] = await connection.query("SELECT status, applied_customer_id FROM customer_import_rows WHERE job_id = ? AND `row_number` = 1", [jobId]);
  const [[children]] = await connection.query(
    `SELECT
       (SELECT COUNT(*) FROM customer_addresses WHERE customer_id = ?) AS addresses,
       (SELECT COUNT(*) FROM customer_contacts WHERE customer_id = ?) AS contacts,
       (SELECT COUNT(*) FROM customer_identifiers WHERE customer_id = ?) AS identifiers,
       (SELECT COUNT(*) FROM customer_credit_profiles WHERE customer_id = ?) AS credits`,
    [customerId, customerId, customerId, customerId]
  );
  assert.equal(customer.status, "active");
  assert.deepEqual([Number(children.addresses), Number(children.contacts), Number(children.identifiers), Number(children.credits)], [1, 1, 1, 1]);
  assert.deepEqual([row.status, Number(row.applied_customer_id)], ["applied", customerId]);
  const result = (await storage.readResult({ storedName: customerImportStoredName(operationId, "result"), sha256: Buffer.from((await connection.query("SELECT result_sha256 FROM customer_import_jobs WHERE id = ?", [jobId]))[0][0].result_sha256) })).toString("utf8");
  assert.match(result, new RegExp(`1,create,applied,${customerId},,`, "u"));
  assert.doesNotMatch(result, /legalName|address|creditLimit|TAX-/u);

  await t.test("FR-087/090 import confirm replays once and a late row failure rolls back the complete Customer aggregate", async () => {
    const secondOperation = randomUUID();
    await connection.execute(
      `INSERT INTO customer_operation_requests
         (id,actor_user_id,route_key,idempotency_key,payload_hash,status,resource_type,created_at,updated_at)
       VALUES (?,?,'customer.import.upload',?,?,'succeeded','import',?,?)`,
      [secondOperation, actorId, randomUUID(), Buffer.alloc(32), nowMs, nowMs]
    );
    const [ready] = await connection.execute(
      `INSERT INTO customer_import_jobs
         (idempotency_key,template_version,operation_id,source_stored_name,source_sha256,source_storage_status,
          mode,status,total_count,valid_count,created_by,created_at,updated_at)
       VALUES (?,'v1',?,?,?,'active','upsert','ready',1,1,?,?,?)`,
      [randomUUID(), secondOperation, customerImportStoredName(secondOperation), Buffer.alloc(32, 2), actorId, nowMs, nowMs]
    );
    const id = Number(ready.insertId);
    cleanup.extraJobId = id;
    const rejectedRecord = {
      ...payload,
      root: { ...payload.root, customerCode: `ROLLBACK-${suffix}`, legalName: `Rollback ${suffix}` },
      identifier: { ...payload.identifier, identifierValue: `ROLLBACK-TAX-${suffix}` }
    };
    await connection.execute(
      "INSERT INTO customer_import_rows (job_id,`row_number`,operation,normalized_payload,status,errors,warnings) VALUES (?,1,'create',?,'valid',JSON_ARRAY(),JSON_ARRAY())",
      [id, JSON.stringify(rejectedRecord)]
    );
    const confirm = { id, actorId, version: 1, activationMode: "draft", idempotencyKey: randomUUID() };
    const queued = await imports.confirm(confirm);
    assert.equal(queued.status, "queued");
    assert.deepEqual(await imports.confirm(confirm), queued);
    const [[confirmAudit]] = await connection.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE actor_user_id = ? AND action = 'import.confirm' AND target_id = ?", [actorId, id]);
    assert.equal(Number(confirmAudit.total), 1);

    const childTables = ["customer_addresses", "customer_contacts", "customer_identifiers", "customer_credit_profiles"];
    const counts = async (executor, appliedId) => Promise.all(childTables.map(async table => {
      const [[childRows]] = await executor.query("SELECT COUNT(*) AS total FROM ?? WHERE customer_id = ?", [table, appliedId]);
      return Number(childRows.total);
    }));
    let failingCustomerId;
    let childCountsBeforeFailure;
    const brokenAudit = {
      async record(executor, input) {
        await audit.record(executor, input);
        failingCustomerId = input.customerId;
        childCountsBeforeFailure = await counts(executor, failingCustomerId);
        throw Object.assign(new Error("synthetic late row failure"), { code: "INJECTED_ROW_FAILURE" });
      }
    };
    const failingCustomers = new CustomerService({ database, time: { nowMs: () => Date.now() }, audit: brokenAudit });
    assert.equal((await imports.claimForExecution({ leaseOwner: "rollback", leaseDurationMs: 30_000 })).id, id);
    const outcome = await imports.processNextRow({
      jobId: id, leaseOwner: "rollback", leaseDurationMs: 30_000,
      applyRow: (executor, context) => failingCustomers.applyImportRowInTransaction(executor, context)
    });
    assert.deepEqual(outcome, { rowNumber: 1, status: "failed", appliedCustomerId: null });
    assert.deepEqual(childCountsBeforeFailure, [1, 1, 1, 1]);
    assert.deepEqual(await counts(connection, failingCustomerId), [0, 0, 0, 0]);
    const [[root]] = await connection.execute("SELECT COUNT(*) AS total FROM customers WHERE id = ?", [failingCustomerId]);
    const [[rowAudit]] = await connection.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE customer_id = ?", [failingCustomerId]);
    assert.equal(Number(root.total), 0);
    assert.equal(Number(rowAudit.total), 0);
    const [[failedRow]] = await connection.execute("SELECT status, errors, applied_customer_id FROM customer_import_rows WHERE job_id = ?", [id]);
    assert.deepEqual([failedRow.status, failedRow.errors[0].code, failedRow.applied_customer_id], ["failed", "INJECTED_ROW_FAILURE", null]);
    assert.equal(await imports.processNextRow({ jobId: id, leaseOwner: "rollback", leaseDurationMs: 30_000, applyRow: () => assert.fail("terminal row replayed") }), null);
  });

  await t.test("FR-089 import update rejects stale versions and rolls back activation of an archived Customer", async () => {
    // Move the existing synthetic Customer to an archived fixture without changing the shared settings.
    await connection.execute("UPDATE customers SET status = 'archived', version = version + 1 WHERE id = ?", [customerId]);
    const read = async () => (await connection.execute("SELECT status, version, legal_name FROM customers WHERE id = ?", [customerId]))[0][0];
    const before = await read();
    const apply = (version) => database.withTransaction(executor => customers.applyImportRowInTransaction(executor, {
      job: { id: jobId, activation_mode: "activate", approval_setting_value: 0 },
      row: { operation: "update", match_customer_id: customerId, expected_customer_version: version, normalized_payload: { root: { legalName: `TC089 rename ${suffix}` } } },
      actor: { id: actorId, username, permissions: ["customer.view", "customer.mgmt"] }, nowMs
    }));
    await assert.rejects(apply(Number(before.version) - 1), { code: "VERSION_CONFLICT" });
    await assert.rejects(apply(Number(before.version)), { code: "CUSTOMER_IMPORT_ACTIVATION_CONFLICT" });
    assert.deepEqual(await read(), before);
    const [[changed]] = await connection.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE customer_id = ? AND action = 'customer.update'", [customerId]);
    assert.equal(Number(changed.total), 0);
  });
});
