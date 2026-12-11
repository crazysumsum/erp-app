import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";

import { SUPPLIER_CSV_STRINGIFY_OPTIONS, SUPPLIER_IMPORT_COLUMN_NAMES } from "../../src/modules/supplier/import/supplierCsvSchema.js";
import { ISO_4217_LEGAL_TENDER_CODES } from "../../src/modules/businessMaster/iso4217Snapshot.js";
import { BusinessMasterProvider } from "../../src/modules/businessMaster/BusinessMasterProvider.js";
import { BusinessMasterRepository } from "../../src/modules/businessMaster/BusinessMasterRepository.js";
import { SupplierExportService } from "../../src/modules/supplier/SupplierExportService.js";
import { SupplierImportService } from "../../src/modules/supplier/SupplierImportService.js";
import { hashNameBigrams } from "../../src/modules/supplier/supplierDuplicateCandidates.js";
import { SupplierImportWorkerService } from "../../src/services/supplierImport/SupplierImportWorkerService.js";
import { SUPPLIER_IMPORT_JOB_NAMES } from "../../src/services/supplierImport/supplierImportFiles.js";

/**
 * TASK-043：上載同 precheck 打真 MySQL 同真檔案系統（IMP-003/004/005/011/014；TC-090、TC-096、TC-099）。
 *
 * App 有自己嘅 import root，但 import 兩件排程工作關咗：precheck 只由測試叫 worker 去做，時間由測試控制。
 * 只有呢個檔案會產生 uploaded／validating 嘅 job。
 */
const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const h = { application: null, url: "", db: null, jwt: null, logRoot: "", importBase: "", worker: null, jobIds: [], supplierIds: [],
  userId: null, roleIds: [], userIds: [], currencies: [] };
const BANK_VALUE = "GB29NWBK60161331926819";
let clock = Date.now();
const time = { nowMs: () => clock };

before(async () => {
  if (process.env.DB_INTEGRATION_TESTS !== "1") return;
  h.logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "supplier-import-logs-"));
  h.importBase = fs.mkdtempSync(path.join(os.tmpdir(), "supplier-import-root-"));
  const { createApplication } = await import("../../src/framework/application/createApplication.js");
  const { defaultConfigurationSource } = await import("../../src/framework/configuration/applicationConfiguration.js");
  const source = defaultConfigurationSource();
  h.application = await createApplication({
    configurationSource: { ...source, application: { ...source.application, port: 0 },
      // 只停 Supplier import 兩件工作（成個 scheduler 停唔得：JWT revocation 要佢）。
      scheduler: { ...source.scheduler, jobs: { ...source.scheduler.jobs,
        [SUPPLIER_IMPORT_JOB_NAMES.precheck]: { enabled: false }, [SUPPLIER_IMPORT_JOB_NAMES.worker]: { enabled: false } } },
      supplier: { ...source.supplier, import: { ...source.supplier.import, root: path.join(h.importBase, "imports") } },
      logging: { loggers: {
        request: { ...source.logging.loggers.request, directory: path.join(h.logRoot, "requests") },
        system: { ...source.logging.loggers.system, directory: path.join(h.logRoot, "system") } } } }
  });
  h.db = h.application.services.require("mysqldatabase");
  h.jwt = h.application.services.require("jwt");
  h.worker = h.application.services.require("job.supplierImportWorker");
  assert.ok(h.worker instanceof SupplierImportWorkerService);
  h.worker.importService = new SupplierImportService({ database: h.db, time, logger: h.worker.logger });
  ({ url: h.url } = await h.application.start());
  // 之前中斷咗嘅 run 可能留低 uploaded／validating 嘅 job（佢哋嘅 root 已經刪咗）；只有呢個檔案會整呢兩種。
  await h.db.execute("UPDATE supplier_import_jobs SET status = 'cancelled' WHERE status = 'uploaded'");
  await h.db.execute("UPDATE supplier_import_jobs SET status = 'failed', lease_owner = '', lease_until = NULL WHERE status = 'validating'");
  const [user] = await h.db.execute(
    "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, 'x', 'Import uploader', ?, ?)",
    [`imp43-${randomUUID().slice(0, 8)}`, clock, clock]);
  h.userId = Number(user.insertId);
});

after(async () => {
  if (!h.db) return;
  for (const id of h.jobIds) {
    await h.db.execute("DELETE FROM supplier_import_rows WHERE job_id = ?", [id]);
    await h.db.execute("DELETE FROM supplier_audit_logs WHERE target_type = 'import' AND target_id = ?", [id]);
    await h.db.execute("DELETE FROM supplier_import_jobs WHERE id = ?", [id]);
  }
  for (const id of h.supplierIds) {
    // T45 嘅執行會整齊成個 aggregate（子資料、name grams、審批申請、audit）。
    for (const table of ["supplier_address_purposes", "supplier_addresses", "supplier_contact_purposes", "supplier_contacts",
      "supplier_identifiers", "supplier_name_grams", "supplier_activation_requests", "supplier_audit_logs"]) {
      await h.db.execute(`DELETE FROM ${table} WHERE supplier_id = ?`, [id]);
    }
    await h.db.execute("DELETE FROM suppliers WHERE id = ?", [id]);
  }
  for (const code of h.currencies) await h.db.execute("DELETE FROM currencies WHERE code = ?", [code]);

  if (h.userId) await h.db.execute("DELETE FROM users WHERE id = ?", [h.userId]);
  for (const id of h.userIds) {
    await h.db.execute("DELETE FROM supplier_audit_logs WHERE actor_user_id = ?", [id]);
    await h.db.execute("DELETE FROM user_roles WHERE user_id = ?", [id]);
    await h.db.execute("DELETE FROM users WHERE id = ?", [id]);
  }
  for (const id of h.roleIds) {
    await h.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [id]);
    await h.db.execute("DELETE FROM roles WHERE id = ?", [id]);
  }
  await h.application.shutdown("test");
  fs.rmSync(h.logRoot, { recursive: true, force: true });
  fs.rmSync(h.importBase, { recursive: true, force: true });
});

const csv = (records, header = SUPPLIER_IMPORT_COLUMN_NAMES) =>
  Buffer.from(stringify([header, ...records.map((record) => header.map((name) => record[name] ?? ""))], SUPPLIER_CSV_STRINGIFY_OPTIONS));

async function upload(content, { mode = "create_only", claimedPermissions = [] } = {}) {
  const job = await h.worker.importService.createFromUpload({
    actorId: h.userId, claimedRoles: [], claimedPermissions, root: h.worker.preparedRoot, mode, content,
    maxFileBytes: h.worker.limits.maxFileBytes, requestId: "req-t43", ip: "127.0.0.1"
  });
  h.jobIds.push(job.id);
  return job;
}

/** 跑 precheck 直至處理到指定嘅 job（之前未完成嘅其他 job 會先被處理）。 */
async function precheck(jobId) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await h.worker.runPrecheck(new AbortController().signal);
    if (!result.claimed || result.jobId === jobId) return result;
  }
  throw new Error(`job ${jobId} was never prechecked`);
}

async function seedSupplier({ code, name, status = "active", identifier = null }) {
  const [inserted] = await h.db.execute(
    `INSERT INTO suppliers (supplier_code, supplier_code_key, supplier_name, supplier_name_key, default_currency_code,
       status, created_at, updated_at) VALUES (?, ?, ?, ?, 'HKD', ?, ?, ?)`,
    [code, code.toLowerCase(), name, name.toLowerCase(), status, clock, clock]);
  const id = Number(inserted.insertId);
  h.supplierIds.push(id);
  if (identifier) {
    await h.db.execute(
      `INSERT INTO supplier_identifiers (supplier_id, identifier_type, issuer_country_code, identifier_value, identifier_value_key,
         created_at, updated_at) VALUES (?, 'tax', 'HK', ?, ?, ?, ?)`,
      [id, identifier, identifier, clock, clock]);
  }
  return id;
}

async function job(id) {
  const [[row]] = await h.db.query("SELECT * FROM supplier_import_jobs WHERE id = ?", [id]);
  return row;
}

async function rows(jobId) {
  const [result] = await h.db.query(
    "SELECT `row_number`, operation, match_supplier_id, status, normalized_payload, errors, warnings FROM supplier_import_rows WHERE job_id = ? ORDER BY `row_number`",
    [jobId]);
  return result.map((row) => ({
    ...row, errors: row.errors.map(({ field, code }) => [field, code]), warnings: row.warnings.map(({ code }) => code)
  }));
}

/** Supplier 正式資料嘅行數（IMP-004：precheck 前後要一樣）。 */
async function supplierTableCounts() {
  const tables = ["suppliers", "supplier_name_grams", "supplier_addresses", "supplier_address_purposes", "supplier_contacts",
    "supplier_contact_purposes", "supplier_identifiers", "supplier_bank_accounts", "supplier_activation_requests"];
  const counts = {};
  for (const table of tables) counts[table] = Number((await h.db.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n);
  counts.businessAudit = Number((await h.db.query(
    "SELECT COUNT(*) AS n FROM supplier_audit_logs WHERE action NOT LIKE 'import.%'"))[0][0].n);
  return counts;
}

integrationTest("TC-088 (IMP-003): TASK-043 IMP-003: upload stores the file under a server-made name, 0600, inside the root, and records the job", async () => {
  const content = csv([{ supplierCode: `U-${randomUUID().slice(0, 6)}`, supplierName: "Upload Only", defaultCurrencyCode: "HKD" }]);
  const created = await upload(content);
  assert.deepEqual([created.status, created.mode, created.templateVersion, created.totalCount], ["uploaded", "create_only", "v1", 0]);
  assert.deepEqual(Object.keys(created).filter((key) => /stored|sha|path|lease/iu.test(key)), [], "no file detail in the response");
  const row = await job(created.id);
  assert.match(row.source_stored_name, /^[0-9a-f]{64}$/u);
  const file = path.join(h.worker.preparedRoot, "source", row.source_stored_name);
  assert.equal(path.dirname(file), path.join(h.worker.preparedRoot, "source"));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(file), content);
  const [[audit]] = await h.db.query(
    "SELECT action, actor_user_id, detail FROM supplier_audit_logs WHERE target_type = 'import' AND target_id = ? AND action = 'import.upload'",
    [created.id]);
  assert.equal(Number(audit.actor_user_id), h.userId);
});

integrationTest("TASK-043: an upload the actor may no longer make leaves neither a job nor a file", async () => {
  const before = await readdir(path.join(h.worker.preparedRoot, "source"));
  const [[{ n: jobsBefore }]] = await h.db.query("SELECT COUNT(*) AS n FROM supplier_import_jobs");
  await assert.rejects(() => upload(csv([{ supplierCode: "STALE" }]), { claimedPermissions: ["supplier.mgmt"] }),
    (error) => error.statusCode >= 400 && error.statusCode < 500, "claims that no longer match the database are refused");
  assert.deepEqual((await readdir(path.join(h.worker.preparedRoot, "source"))).sort(), before.sort(), "the stored file is removed again");
  const [[{ n: jobsAfter }]] = await h.db.query("SELECT COUNT(*) AS n FROM supplier_import_jobs");
  assert.equal(Number(jobsAfter), Number(jobsBefore));
});

integrationTest("TASK-043 IMP-004/005/011 (TC-089): precheck classifies each row and writes nothing to Supplier tables", async () => {
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const existingId = await seedSupplier({ code: `EX-${tag}`, name: `Existing ${tag}`, identifier: `TX${tag}` });
  const archivedId = await seedSupplier({ code: `AR-${tag}`, name: `Archived ${tag}`, status: "archived" });
  // 每列配對唔同嘅 Supplier：同一個 Supplier 出現兩次本身就係錯（SUPPLIER_IMPORT_SUPPLIER_DUPLICATED_IN_FILE）。
  const childTargetId = await seedSupplier({ code: `CH-${tag}`, name: `Child target ${tag}` });
  const mismatchId = await seedSupplier({ code: `MM-${tag}`, name: `Mismatch ${tag}` });
  const content = csv([
    { supplierCode: `NEW-${tag}`, supplierName: `Fresh ${tag}`, defaultCurrencyCode: "HKD", postalCode: "00123",
      addressLabel: "HQ", addressPurpose: "office", contactName: "Alex", contactPurpose: "orders" },
    { supplierCode: `SIM-${tag}`, supplierName: `Existing ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `BAD-${tag}`, supplierName: "No currency" },
    { supplierId: String(existingId), supplierCode: `EX-${tag}`, notes: "updated note" },
    { supplierCode: `CH-${tag}`, contactName: "Child on update" },
    { supplierId: String(mismatchId), supplierCode: `ZZ-${tag}` },
    { supplierId: String(archivedId) },
    { supplierCode: `ID-${tag}`, supplierName: `Id ${tag}`, defaultCurrencyCode: "HKD", identifierType: "tax",
      issuerCountryCode: "HK", identifierValue: `TX${tag}` }
  ]);
  const baseline = await supplierTableCounts();
  const created = await upload(content, { mode: "upsert" });
  const result = await precheck(created.id);
  assert.deepEqual(result, { claimed: true, jobId: created.id, status: "ready_with_errors" });
  assert.deepEqual(await supplierTableCounts(), baseline, "precheck changed no Supplier table and wrote no business audit");

  const checked = await rows(created.id);
  assert.deepEqual(checked.map((row) => [row.row_number, row.operation, row.status]), [
    [1, "create", "valid"], [2, "create", "warning"], [3, "create", "invalid"], [4, "update", "valid"],
    [5, "update", "invalid"], [6, "update", "invalid"], [7, "update", "invalid"], [8, "create", "invalid"]
  ]);
  assert.deepEqual(checked[1].warnings, ["SUPPLIER_IMPORT_NAME_EXISTS"]);
  assert.deepEqual(checked[2].errors, [["defaultCurrencyCode", "SUPPLIER_IMPORT_REQUIRED_FIELD"]]);
  assert.equal(Number(checked[3].match_supplier_id), existingId);
  assert.deepEqual(checked[3].normalized_payload.root, { notes: "updated note" }, "blank optional cells keep the stored value");
  assert.deepEqual(Object.keys(checked[3].normalized_payload.identity), ["supplierCode"], "the CSV's Code stays outside root");
  assert.deepEqual(checked[4].errors, [["children", "IMPORT_CHILD_UPDATE_UNSUPPORTED"]]);
  assert.equal(Number(checked[4].match_supplier_id), childTargetId, "matched by code alone");
  assert.deepEqual(checked[5].errors, [["supplierCode", "SUPPLIER_IMPORT_MATCH_CONFLICT"]]);
  assert.deepEqual(checked[6].errors, [["supplierId", "SUPPLIER_UPDATE_NOT_ALLOWED"]]);
  assert.deepEqual(checked[7].errors, [["identifierValue", "SUPPLIER_IDENTIFIER_TAKEN"]]);
  assert.equal(checked[0].normalized_payload.address.postalCode, "00123");

  const summary = await job(created.id);
  assert.deepEqual([summary.status, summary.total_count, summary.valid_count, summary.warning_count, summary.invalid_count].map(String),
    ["ready_with_errors", "8", "2", "1", "5"], "the summary equals the rows");
  assert.deepEqual([summary.lease_owner, summary.lease_until], ["", null]);
  assert.equal((await stat(path.join(h.worker.preparedRoot, "source", summary.source_stored_name))).isFile(), true,
    "a job that is ready keeps its source for confirm and the result");
  assert.equal(summary.files_purged_at, null);
  const [[audit]] = await h.db.query(
    "SELECT actor_user_id, detail FROM supplier_audit_logs WHERE target_type = 'import' AND target_id = ? AND action = 'import.precheck'",
    [created.id]);
  assert.equal(Number(audit.actor_user_id), h.userId);
  assert.equal(audit.detail.after.totalCount, 8);
});

/** Root 入面有冇檔含呢個值（IMP-014 嘅 files 通道；REV-064 M-1）。 */
async function rootHolds(value) {
  for (const kind of ["source", "result"]) {
    const directory = path.join(h.worker.preparedRoot, kind);
    for (const name of await readdir(directory)) {
      if ((await readFile(path.join(directory, name), "utf8")).includes(value)) return true;
    }
  }
  return false;
}

async function logsHold(value) {
  const logged = [];
  for (const directory of ["system", "requests"]) {
    const full = path.join(h.logRoot, directory);
    if (!fs.existsSync(full)) continue;
    for (const name of await readdir(full)) logged.push(await readFile(path.join(full, name), "utf8"));
  }
  return logged.join("\n").includes(value);
}

integrationTest("TASK-043 IMP-014 (TC-099): a Bank column is refused at upload and its value reaches no row, job, file, audit or log", async () => {
  const header = [...SUPPLIER_IMPORT_COLUMN_NAMES, "IBAN"];
  const [[{ n: jobsBefore }]] = await h.db.query("SELECT COUNT(*) AS n FROM supplier_import_jobs");
  await assert.rejects(() => upload(csv([{ supplierCode: "BANK-1", supplierName: "Bank Co", defaultCurrencyCode: "HKD", IBAN: BANK_VALUE }], header)),
    (error) => error.publicCode === "SUPPLIER_IMPORT_BANK_COLUMN_FORBIDDEN" && error.statusCode === 400 && /銀行/u.test(error.publicMessage));
  const [[{ n: jobsAfter }]] = await h.db.query("SELECT COUNT(*) AS n FROM supplier_import_jobs");
  assert.equal(Number(jobsAfter), Number(jobsBefore), "no job");
  const [scan] = await h.db.query(
    `SELECT (SELECT COUNT(*) FROM supplier_import_rows WHERE CAST(normalized_payload AS CHAR) LIKE ?) AS payload,
            (SELECT COUNT(*) FROM supplier_import_jobs WHERE error_summary LIKE ?) AS jobs,
            (SELECT COUNT(*) FROM supplier_audit_logs WHERE CAST(detail AS CHAR) LIKE ?) AS audits,
            (SELECT COUNT(*) FROM suppliers WHERE notes LIKE ?) AS suppliers`,
    Array(4).fill(`%${BANK_VALUE}%`));
  assert.deepEqual(Object.values(scan[0]).map(Number), [0, 0, 0, 0]);
  assert.equal(await rootHolds(BANK_VALUE), false, "nothing was stored in the import root");
  // 開頭一行空行，或者 BOM 之後先空行：上載同 precheck 要讀到同一個 header（REV-065 M-1）。
  for (const prefix of ["\r\n", "\n", "\uFEFF\r\n"]) {
    const file = Buffer.concat([Buffer.from(prefix), csv([{ supplierCode: "BANK-2", IBAN: BANK_VALUE }], header)]);
    await assert.rejects(() => upload(file), { publicCode: "SUPPLIER_IMPORT_BANK_COLUMN_FORBIDDEN", statusCode: 400 }, JSON.stringify(prefix));
  }
  assert.equal(await logsHold(BANK_VALUE), false, "the system and request logs never contain it");
});

integrationTest("TASK-043: a precheck whose lease expired is redone from the start by the next worker", async () => {
  const created = await upload(csv([{ supplierCode: `L-${randomUUID().slice(0, 6)}`, supplierName: "Lease", defaultCurrencyCode: "HKD" }]));
  const service = h.worker.importService;
  let claimed;
  for (let attempt = 0; attempt < 20 && claimed?.id !== created.id; attempt += 1) {
    claimed = await service.claimForPrecheck({ leaseOwner: "crashed-worker", leaseDurationMs: 1000 });
    if (claimed && claimed.id !== created.id) await precheck(claimed.id);   // 其他測試留低嘅
  }
  await service.appendPrecheckRows({ jobId: created.id, leaseOwner: "crashed-worker", leaseDurationMs: 1000, rows: [{
    rowNumber: 1, operation: "create", matchSupplierId: null, expectedSupplierVersion: null,
    normalizedPayload: { root: {} }, status: "invalid", errors: [], warnings: []
  }] });
  assert.deepEqual(await h.worker.runPrecheck(new AbortController().signal), { claimed: false }, "a live lease is not taken over");
  clock += 5_000;   // lease 過期
  const result = await precheck(created.id);
  assert.equal(result.status, "ready");
  assert.deepEqual((await rows(created.id)).map((row) => [row.row_number, row.status]), [[1, "valid"]], "the partial rows were replaced");
  await assert.rejects(() => service.completePrecheck({ jobId: created.id, leaseOwner: "crashed-worker" }),
    { publicCode: "SUPPLIER_IMPORT_LEASE_LOST" }, "the old owner cannot complete it afterwards");
  await assert.rejects(() => service.appendPrecheckRows({ jobId: created.id, leaseOwner: "crashed-worker", leaseDurationMs: 1000,
    rows: [{ rowNumber: 2, operation: "create", matchSupplierId: null, expectedSupplierVersion: null, normalizedPayload: { root: {} },
      status: "valid", errors: [], warnings: [] }] }),
  { publicCode: "SUPPLIER_IMPORT_LEASE_LOST" }, "nor add rows to it");
  assert.equal((await rows(created.id)).length, 1);
});

integrationTest("TASK-043: a precheck claim skips a job another transaction holds instead of waiting for it", async () => {
  const created = await upload(csv([{ supplierCode: `K-${randomUUID().slice(0, 6)}`, supplierName: "Locked", defaultCurrencyCode: "HKD" }]));
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let locked;
  const locking = new Promise((resolve) => { locked = resolve; });
  const holder = h.db.withTransaction(async (connection) => {
    await connection.query("SELECT id FROM supplier_import_jobs WHERE id = ? FOR UPDATE", [created.id]);
    locked();
    await held;
  });
  await locking;
  const started = Date.now();
  const claimed = await h.worker.importService.claimForPrecheck({ leaseOwner: "other", leaseDurationMs: 60_000 });
  assert.notEqual(claimed?.id, created.id);
  assert.ok(Date.now() - started < 3_000, "the claim did not wait for the lock");
  release();
  await holder;
  assert.equal((await precheck(created.id)).status, "ready");
});

integrationTest("TASK-043: a file that fails after some rows were written leaves no rows behind", async () => {
  const created = await upload(csv([{ supplierCode: `P-${randomUUID().slice(0, 6)}`, supplierName: "Partial", defaultCurrencyCode: "HKD" }]));
  const service = h.worker.importService;
  let claimed;
  for (let attempt = 0; attempt < 20 && claimed?.id !== created.id; attempt += 1) {
    claimed = await service.claimForPrecheck({ leaseOwner: "partial", leaseDurationMs: 60_000 });
    if (claimed && claimed.id !== created.id) throw new Error(`unexpected job ${claimed.id} was waiting`);
  }
  // 好似一個 500 列之後先壞嘅檔：第一批已經寫咗，之後先發現問題。
  await service.appendPrecheckRows({ jobId: created.id, leaseOwner: "partial", leaseDurationMs: 60_000, rows: [{
    rowNumber: 1, operation: "create", matchSupplierId: null, expectedSupplierVersion: null,
    normalizedPayload: { root: {} }, status: "valid", errors: [], warnings: []
  }] });
  const summary = await service.completePrecheck({ jobId: created.id, leaseOwner: "partial",
    jobLevelError: { code: "SUPPLIER_IMPORT_CSV_MALFORMED", message: "CSV 格式不符合 RFC 4180（引號或欄數不正確）" } });
  assert.deepEqual([summary.status, summary.totalCount, summary.lastErrorCode], ["failed", 0, "SUPPLIER_IMPORT_CSV_MALFORMED"]);
  assert.deepEqual(await rows(created.id), []);
});

/** 一個有指定權限嘅用戶同佢嘅 JWT（呢啲 route 係 jwt 或 jwt-password，唔使設備簽章）。 */
const PASSWORD = "Imp0rt-Pa55-T45";
async function makeUser(label, permissions, { withPassword = false } = {}) {
  const now = Date.now();
  const suffix = randomUUID().slice(0, 8);
  const [role] = await h.db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [`imp43-${label}-${suffix}`, now]);
  const roleId = Number(role.insertId);
  h.roleIds.push(roleId);
  for (const name of permissions) {
    const [[permission]] = await h.db.query("SELECT id FROM permissions WHERE name = ?", [name]);
    await h.db.execute("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)", [roleId, permission.id]);
  }
  // confirm 係 jwt-password：要真 hash，password re-auth 先驗得到。
  const passwordHash = withPassword ? await (await import("../../src/modules/user/passwordHash.js")).hashPassword(PASSWORD) : "x";
  const [user] = await h.db.execute(
    "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [`imp43-${label}-${suffix}`, passwordHash, `Import ${label}`, now, now]);
  const userId = Number(user.insertId);
  h.userIds.push(userId);
  await h.db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
  const version = await h.application.services.require("tokenRevocation").currentVersion(String(userId));
  const token = await h.jwt.issue({ roles: [`imp43-${label}-${suffix}`], permissions },
    { subject: String(userId), version, authTime: Math.floor(Date.now() / 1000) });
  return { userId, token, roleId, roleName: `imp43-${label}-${suffix}`, permissions };
}

async function httpUpload(user, content, { key = randomUUID(), mode = "create_only", type = "text/csv" } = {}) {
  const form = new FormData();
  form.append("mode", mode);
  form.append("file", new Blob([content], { type }), "suppliers.csv");
  // 同 api() 一樣：每個 IP 每秒 20 個請求，429 就照 Retry-After 等（REV-082）。
  let response;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    response = await fetch(`${h.url}/api/v1/supplier-imports/upload`, {
      method: "POST", body: form, headers: { authorization: `Bearer ${user.token}`, "idempotency-key": key }
    });
    if (response.status !== 429) break;
    await response.arrayBuffer();
    await new Promise((resolve) => { setTimeout(resolve, 1000 * Number(response.headers.get("retry-after") ?? 1)); });
  }
  const body = await response.json().catch(() => null);
  if (response.status === 201) h.jobIds.push(body.data?.id ?? body.id);
  return { status: response.status, body, job: body?.data ?? body };
}

integrationTest("TASK-043 manual-check flow over HTTP: template, mixed and Bank uploads, replay, permission and MIME", async () => {
  const manager = await makeUser("mgmt", ["supplier.mgmt"]);
  const viewer = await makeUser("view", ["supplier.view"]);

  const template = await fetch(`${h.url}/api/v1/supplier-imports/template`, { headers: { authorization: `Bearer ${manager.token}` } });
  assert.equal(template.status, 200);
  assert.match(template.headers.get("content-type"), /^text\/csv/u);
  assert.equal(template.headers.get("x-supplier-import-template-version"), "v1");
  // 睇原始 bytes：fetch 嘅 text() 會食咗 BOM。
  const templateBytes = Buffer.from(await template.arrayBuffer());
  assert.ok(templateBytes.toString("utf8").startsWith(`\uFEFF${SUPPLIER_IMPORT_COLUMN_NAMES.join(",")}\r\n`));

  const tag = randomUUID().slice(0, 6).toUpperCase();
  const mixed = csv([
    { supplierCode: `H1-${tag}`, supplierName: `Http One ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `H2-${tag}`, supplierName: `Http One ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `H3-${tag}`, supplierName: `Http Three ${tag}` }
  ]);
  const key = randomUUID();
  const first = await httpUpload(manager, mixed, { key });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.job.status, "uploaded");
  assert.equal(JSON.stringify(first.body).includes(h.worker.preparedRoot), false, "no filesystem path in the response");
  const replay = await httpUpload(manager, mixed, { key });
  assert.deepEqual([replay.status, replay.job.id], [201, first.job.id], "the same key and file replay the first job");
  const reused = await httpUpload(manager, csv([{ supplierCode: "OTHER" }]), { key });
  assert.ok(reused.status >= 400 && reused.status < 500, `the same key with another file is refused (${reused.status})`);
  const [[{ n: jobsForKey }]] = await h.db.query(
    "SELECT COUNT(*) AS n FROM supplier_import_jobs WHERE created_by = ?", [manager.userId]);
  assert.equal(Number(jobsForKey), 1, "one job, however often it was sent");

  assert.equal((await httpUpload(viewer, mixed)).status, 403, "supplier.view cannot upload");
  const wrongType = await httpUpload(manager, mixed, { type: "application/json" });
  assert.ok(wrongType.status >= 400 && wrongType.status < 500, `a non-CSV MIME type is refused (${wrongType.status})`);

  assert.equal((await precheck(first.job.id)).status, "ready_with_errors");
  assert.deepEqual((await rows(first.job.id)).map((row) => [row.row_number, row.status]),
    [[1, "valid"], [2, "warning"], [3, "invalid"]]);

  const bank = await httpUpload(manager, csv([{ supplierCode: `HB-${tag}`, accountNumber: BANK_VALUE }],
    [...SUPPLIER_IMPORT_COLUMN_NAMES, "accountNumber"]));
  assert.equal(bank.status, 400, "a Bank column is refused at upload (HD-053 A)");
  assert.equal(JSON.stringify(bank.body).includes("SUPPLIER_IMPORT_BANK_COLUMN_FORBIDDEN"), true);
  assert.equal(await rootHolds(BANK_VALUE), false);

  await h.application.services.require("logging").logger.flush?.();
  const requests = path.join(h.logRoot, "requests");
  const logged = fs.existsSync(requests)
    ? (await Promise.all((await readdir(requests)).map((name) => readFile(path.join(requests, name), "utf8")))).join("\n") : "";
  assert.equal(logged.includes(BANK_VALUE), false, "the request log never holds the uploaded content");
});

integrationTest("TASK-043 (REV-064 H-1): a stray quote fails the job as malformed and its cell text reaches no log", async () => {
  const header = SUPPLIER_IMPORT_COLUMN_NAMES.join(",");
  const cells = SUPPLIER_IMPORT_COLUMN_NAMES.map((name) => ({
    supplierCode: `Q-${randomUUID().slice(0, 6)}`, supplierName: "Quote", defaultCurrencyCode: "HKD", notes: `iban ${BANK_VALUE} "x"`
  })[name] ?? "");
  const created = await upload(Buffer.from(`${header}\r\n${cells.join(",")}\r\n`));
  const result = await precheck(created.id);
  const failed = await job(created.id);
  assert.deepEqual([result.status, failed.last_error_code], ["failed", "SUPPLIER_IMPORT_CSV_MALFORMED"]);
  assert.notEqual(failed.files_purged_at, null, "a failed precheck purges its source at once (HD-053 A)");
  assert.equal(await rootHolds(BANK_VALUE), false, "the stored file with the value in it is gone");
  assert.equal(await logsHold(BANK_VALUE), false);
});

integrationTest("TASK-043 (REV-064 H-1/H-2): a precheck that keeps failing is abandoned after three attempts", async () => {
  const created = await upload(csv([{ supplierCode: `A-${randomUUID().slice(0, 6)}`, supplierName: "Again", defaultCurrencyCode: "HKD" }]));
  const service = h.worker.importService;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claimed = await service.claimForPrecheck({ leaseOwner: `crash-${attempt}`, leaseDurationMs: 1000 });
    assert.equal(claimed?.id, created.id, `attempt ${attempt} is claimed`);
    // 每次都寫低一列先死：放棄嘅時候呢啲列（有名、聯絡資料）要一齊刪（REV-065 L-2）。
    await service.appendPrecheckRows({ jobId: created.id, leaseOwner: `crash-${attempt}`, leaseDurationMs: 1000, rows: [{
      rowNumber: 1, operation: "create", matchSupplierId: null, expectedSupplierVersion: null,
      normalizedPayload: { root: { supplierName: "Again" } }, status: "valid", errors: [], warnings: []
    }] });
    clock += 5_000;   // 每次都死咗，lease 過期
  }
  const stored = (await job(created.id)).source_stored_name;
  assert.deepEqual(await h.worker.runPrecheck(new AbortController().signal), { claimed: true, jobId: created.id, status: "failed" });
  const abandoned = await job(created.id);
  assert.deepEqual([abandoned.status, abandoned.last_error_code, abandoned.lease_until], ["failed", "SUPPLIER_IMPORT_PRECHECK_FAILED", null]);
  assert.notEqual(abandoned.completed_at, null);
  assert.notEqual(abandoned.files_purged_at, null);
  assert.deepEqual(await rows(created.id), [], "the abandoned job keeps no row payloads");
  await assert.rejects(() => stat(path.join(h.worker.preparedRoot, "source", stored)), { code: "ENOENT" }, "its source is deleted");
  const [[audit]] = await h.db.query(
    "SELECT detail FROM supplier_audit_logs WHERE target_type = 'import' AND target_id = ? AND action = 'import.precheck'", [created.id]);
  assert.equal(audit.detail.after.errorCode, "SUPPLIER_IMPORT_PRECHECK_FAILED");
});

integrationTest("TASK-043 (REV-064 L-2): every appended batch renews the precheck lease", async () => {
  const created = await upload(csv([{ supplierCode: `R-${randomUUID().slice(0, 6)}`, supplierName: "Renew", defaultCurrencyCode: "HKD" }]));
  const service = h.worker.importService;
  const claimed = await service.claimForPrecheck({ leaseOwner: "renewer", leaseDurationMs: 1000 });
  assert.equal(claimed?.id, created.id);
  const before = Number((await job(created.id)).lease_until);
  clock += 500;
  await service.appendPrecheckRows({ jobId: created.id, leaseOwner: "renewer", leaseDurationMs: 1000, rows: [{
    rowNumber: 1, operation: "create", matchSupplierId: null, expectedSupplierVersion: null,
    normalizedPayload: { root: {} }, status: "valid", errors: [], warnings: []
  }] });
  assert.equal(Number((await job(created.id)).lease_until), before + 500);
  await service.completePrecheck({ jobId: created.id, leaseOwner: "renewer" });
});

integrationTest("TASK-043 (REV-064 H-2, IMP-003): a 10,000-row file finishes precheck against 2,000 Suppliers well inside the job timeout", async (t) => {
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const now = clock;
  const seeded = Array.from({ length: 2_000 }, (_, index) => {
    const name = `Seeded ${index} Trading Company Limited ${tag}`;
    return [`SD-${tag}-${index}`, `sd-${tag.toLowerCase()}-${index}`, name, name.toLowerCase(), "HKD", "active", now, now];
  });
  await h.db.query(
    `INSERT INTO suppliers (supplier_code, supplier_code_key, supplier_name, supplier_name_key, default_currency_code,
       status, created_at, updated_at) VALUES ?`, [seeded]);
  // 真 Supplier 一定有 name grams；冇嘅話，逐列模糊比對（H-2 嘅成因）放返入去都唔會慢，測試就捉唔到（REV-065 L-1）。
  const [seededRows] = await h.db.query("SELECT id, supplier_name_key FROM suppliers WHERE supplier_code_key LIKE ?", [`sd-${tag.toLowerCase()}-%`]);
  const grams = seededRows.flatMap((row) => hashNameBigrams(row.supplier_name_key).map((hash) => [row.id, hash]));
  for (let start = 0; start < grams.length; start += 5_000) {
    await h.db.query("INSERT INTO supplier_name_grams (supplier_id, gram_hash) VALUES ?", [grams.slice(start, start + 5_000)]);
  }
  t.after(async () => {
    // `supplier_code_key LIKE` 會 full scan 兼鎖晒成張 suppliers 表，並行跑嘅其他測試檔會同佢互鎖（實測
    // supplierSettings 嘅申請 insert 俾佢鎖死）。按 id 刪都唔夠：每批佔張表三成以上時，optimizer 寧願 full scan
    // （2,000 個 id 一次、或者分批嘅第 2 批起都係，REV-071 L-3、REV-072 L-1 用 EXPLAIN 量過）。所以分批兼強制用 PRIMARY，
    // 並且驗住個 plan，唔再靠估。
    const ids = seededRows.map((row) => row.id);
    for (let start = 0; start < ids.length; start += 500) {
      const chunk = ids.slice(start, start + 500);
      await h.db.query("DELETE FROM supplier_name_grams WHERE supplier_id IN (?)", [chunk]);
      const delete_ = "DELETE /*+ INDEX(suppliers PRIMARY) */ FROM suppliers WHERE id IN (?)";
      const [[plan]] = await h.db.query(`EXPLAIN FORMAT=TRADITIONAL ${delete_}`, [chunk]);
      assert.deepEqual([plan.type, plan.key], ["range", "PRIMARY"], "the cleanup locks only the seeded rows");
      await h.db.query(delete_, [chunk]);
    }
  });
  const records = Array.from({ length: 10_000 }, (_, index) => ({
    supplierCode: `BIG-${tag}-${index}`, supplierName: `Imported ${index} Trading Company Limited ${tag}`, defaultCurrencyCode: "HKD"
  }));
  const created = await upload(csv(records));
  const started = Date.now();
  const result = await precheck(created.id);
  const elapsed = Date.now() - started;
  assert.equal(result.status, "ready");
  assert.equal(Number((await job(created.id)).total_count), 10_000);
  t.diagnostic(`10,000-row precheck against 2,000 Suppliers took ${elapsed} ms`);
  assert.ok(elapsed < 60_000, `took ${elapsed} ms; the job timeout is 150 s`);
});

/** TASK-044：叫 job API，回 `{ status, data, body }`。每個 IP 每秒 20 個請求：429 就照 Retry-After 等。 */
async function api(user, method, url, { body, key } = {}) {
  const headers = { authorization: `Bearer ${user.token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key) headers["idempotency-key"] = key;
  let response;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    response = await fetch(`${h.url}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (response.status !== 429) break;
    await response.arrayBuffer();
    await new Promise((resolve) => { setTimeout(resolve, 1000 * Number(response.headers.get("retry-after") ?? 1)); });
  }
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed, data: parsed?.data ?? parsed };
}

const errorCode = (result) => JSON.stringify(result.body).match(/"(?:code|publicCode)":"([A-Z_]+)"/u)?.[1];

async function sourceExists(jobId) {
  const { source_stored_name: name } = await job(jobId);
  return fs.existsSync(path.join(h.worker.preparedRoot, "source", name));
}

integrationTest("TC-100 (IMP-015): TASK-044 IMP-015: only the uploader lists, reads and cancels a job; the job API tells no one else it exists", async () => {
  const owner = await makeUser("own", ["supplier.mgmt"]);
  const other = await makeUser("oth", ["supplier.mgmt"]);
  const viewer = await makeUser("v44", ["supplier.view"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const created = await httpUpload(owner, csv([{ supplierCode: `O-${tag}`, supplierName: `Owner ${tag}`, defaultCurrencyCode: "HKD" }]));
  assert.equal(created.status, 201);
  const id = created.job.id;

  const mine = await api(owner, "GET", "/api/v1/supplier-imports");
  assert.deepEqual([mine.status, mine.data.items.map((item) => item.id), mine.data.total], [200, [id], 1]);
  assert.equal((await api(owner, "GET", "/api/v1/supplier-imports?status=ready")).data.total, 0, "the status filter applies");
  const theirs = await api(other, "GET", "/api/v1/supplier-imports");
  assert.deepEqual([theirs.status, theirs.data.items, theirs.data.total], [200, [], 0], "another manager's list is empty");

  const [[{ maxId }]] = await h.db.query("SELECT MAX(id) AS maxId FROM supplier_import_jobs");
  const missing = Number(maxId) + 1000;
  for (const [method, suffix, body] of [["GET", "", undefined], ["POST", "/cancel", { version: 1 }]]) {
    const foreign = await api(other, method, `/api/v1/supplier-imports/${id}${suffix}`, { body, key: randomUUID() });
    const absent = await api(other, method, `/api/v1/supplier-imports/${missing}${suffix}`, { body, key: randomUUID() });
    assert.deepEqual([foreign.status, errorCode(foreign)], [404, "SUPPLIER_IMPORT_NOT_FOUND"], `${method} ${suffix}`);
    assert.deepEqual([absent.status, errorCode(absent)], [foreign.status, errorCode(foreign)], "same answer as a job that does not exist");
    assert.equal(foreign.body?.error?.message ?? foreign.body?.message, absent.body?.error?.message ?? absent.body?.message);
    assert.equal((await api(viewer, method, `/api/v1/supplier-imports/${id}${suffix}`, { body, key: randomUUID() })).status, 403,
      "supplier.view is not enough");
  }
  assert.equal((await api(viewer, "GET", "/api/v1/supplier-imports")).status, 403);
  assert.equal((await job(id)).status, "uploaded", "nobody else changed it");
  assert.equal(await sourceExists(id), true);
  // template 仲係 template，唔係 `/:id`（handler 註冊次序）。
  assert.equal((await api(owner, "GET", "/api/v1/supplier-imports/template")).status, 200);
  const own = await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version: 1 }, key: randomUUID() });
  assert.deepEqual([own.status, own.data.status], [200, "cancelled"], "the uploader can");
});

integrationTest("TC-090 (IMP-005): TASK-044: detail pages the rows by row number, filters by status, and serves none before precheck finishes", async () => {
  const owner = await makeUser("det", ["supplier.mgmt"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const existing = await seedSupplier({ code: `D6-${tag}`, name: `Detail Six ${tag}` });
  const created = await httpUpload(owner, csv([
    { supplierCode: `D1-${tag}`, supplierName: `Detail One ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `D2-${tag}`, supplierName: `Detail Two ${tag}` },
    { supplierCode: `D3-${tag}`, supplierName: `Detail Three ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `D4-${tag}`, supplierName: `Detail Four ${tag}` },
    { supplierCode: `D5-${tag}`, supplierName: `Detail Five ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `D6-${tag}`, supplierName: `Detail Six Renamed ${tag}` }
  ]), { mode: "upsert" });
  const id = created.job.id;
  const before = await api(owner, "GET", `/api/v1/supplier-imports/${id}`);
  assert.deepEqual([before.status, before.data.job.status, before.data.rows, before.data.total], [200, "uploaded", [], 0]);

  // validating：rows 已經寫咗一批，但未完成嘅預檢一列都唔回（REV-068 I-2）。
  const service = h.worker.importService;
  const claimed = await service.claimForPrecheck({ leaseOwner: "t44", leaseDurationMs: 60_000 });
  assert.equal(claimed?.id, id, "this test's job is the only one waiting");
  await service.appendPrecheckRows({ jobId: id, leaseOwner: "t44", leaseDurationMs: 60_000, rows: [{
    rowNumber: 1, operation: "create", matchSupplierId: null, expectedSupplierVersion: null,
    normalizedPayload: { root: { supplierCode: `D1-${tag}` } }, status: "valid", errors: [], warnings: []
  }] });
  const during = await api(owner, "GET", `/api/v1/supplier-imports/${id}`);
  assert.deepEqual([during.data.job.status, during.data.rows, during.data.total], ["validating", [], 0]);
  assert.equal((await rows(id)).length, 1, "the rows exist; they are just not served");
  const busy = await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version: during.data.job.version }, key: randomUUID() });
  assert.deepEqual([busy.status, errorCode(busy)], [409, "SUPPLIER_IMPORT_NOT_CANCELLABLE"], "a prechecking job cannot be cancelled");
  clock += 120_000;
  assert.equal((await precheck(id)).status, "ready_with_errors");

  const page2 = await api(owner, "GET", `/api/v1/supplier-imports/${id}?page=2&pageSize=2`);
  assert.equal(page2.status, 200);
  assert.deepEqual([page2.data.total, page2.data.page, page2.data.pageSize, page2.data.rows.map((row) => row.rowNumber)], [6, 2, 2, [3, 4]]);
  const page3 = await api(owner, "GET", `/api/v1/supplier-imports/${id}?page=3&pageSize=2`);
  assert.deepEqual(page3.data.rows.map((row) => [row.rowNumber, row.operation, row.matchSupplierId, row.appliedSupplierId]),
    [[5, "create", null, null], [6, "update", existing, null]]);
  assert.deepEqual(page2.data.job, (await api(owner, "GET", "/api/v1/supplier-imports")).data.items[0], "list and detail agree");
  assert.deepEqual([page2.data.job.totalCount, page2.data.job.validCount, page2.data.job.invalidCount, page2.data.job.filesPurged],
    [6, 4, 2, false]);
  const invalid = await api(owner, "GET", `/api/v1/supplier-imports/${id}?rowStatus=invalid`);
  assert.deepEqual(invalid.data.rows.map((row) => [row.rowNumber, row.status, row.errors[0].field]),
    [[2, "invalid", "defaultCurrencyCode"], [4, "invalid", "defaultCurrencyCode"]]);
  assert.equal(invalid.data.total, 2);
  const fourth = await api(owner, "GET", `/api/v1/supplier-imports/${id}?rowNumber=4`);
  assert.deepEqual([fourth.data.total, fourth.data.rows.map((row) => row.rowNumber)], [1, [4]], "T46: jump to a row by number");
  const both = await api(owner, "GET", `/api/v1/supplier-imports/${id}?rowNumber=4&rowStatus=valid`);
  assert.deepEqual([both.data.total, both.data.rows], [0, []], "and the filters combine");
  assert.equal(invalid.data.rows[0].normalizedPayload.root.supplierCode, `D2-${tag}`);

  for (const query of ["pageSize=101", "pageSize=0", "page=0", "rowStatus=nope", "rowNumber=0", "extra=1"]) {
    assert.equal((await api(owner, "GET", `/api/v1/supplier-imports/${id}?${query}`)).status, 400, query);
  }
  assert.equal((await api(owner, "GET", "/api/v1/supplier-imports?status=nope")).status, 400);
  assert.equal((await api(owner, "GET", "/api/v1/supplier-imports/abc")).status, 400);
  // T45 嘅執行錯誤冇 field（rowError 只有 code 同 message）；response schema 一樣要收。
  await h.db.execute("UPDATE supplier_import_rows SET status = 'failed', errors = ? WHERE job_id = ? AND `row_number` = 1",
    [JSON.stringify([{ code: "SUPPLIER_IMPORT_ROW_FAILED", message: "匯入資料列處理失敗" }]), id]);
  const failed = await api(owner, "GET", `/api/v1/supplier-imports/${id}?rowStatus=failed`);
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.deepEqual(failed.data.rows.map((row) => [row.rowNumber, row.errors]),
    [[1, [{ code: "SUPPLIER_IMPORT_ROW_FAILED", message: "匯入資料列處理失敗" }]]]);
  const text = JSON.stringify(page2.body) + JSON.stringify(invalid.body);
  const stored = await job(id);
  for (const secret of [h.worker.preparedRoot, stored.source_stored_name, Buffer.from(stored.source_sha256).toString("hex")]) {
    assert.equal(text.includes(secret), false, "no path, stored name or hash in a response");
  }
});

integrationTest("TC-098 (IMP-013): TASK-044 (HD-058 2A/3A): cancel ends the job, deletes the source, keeps the rows and is replay-safe", async () => {
  const owner = await makeUser("can", ["supplier.mgmt"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const ready = await httpUpload(owner, csv([{ supplierCode: `C1-${tag}`, supplierName: `Cancel ${tag}`, defaultCurrencyCode: "HKD" }]));
  assert.equal((await precheck(ready.job.id)).status, "ready");
  const id = ready.job.id;
  const { version } = (await api(owner, "GET", `/api/v1/supplier-imports/${id}`)).data.job;

  const stale = await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version: version - 1 }, key: randomUUID() });
  assert.deepEqual([stale.status, errorCode(stale)], [409, "VERSION_CONFLICT"]);
  assert.equal((await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version } })).status, 400,
    "an idempotency key is required");

  const key = randomUUID();
  const cancelled = await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version }, key });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.deepEqual([cancelled.data.status, cancelled.data.filesPurged, cancelled.data.version], ["cancelled", true, version + 1]);
  assert.ok(cancelled.data.completedAt > 0);
  assert.equal(await sourceExists(id), false, "the source file is gone");
  const replay = await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version }, key });
  assert.deepEqual([replay.status, replay.data], [200, cancelled.data], "the same key replays the first answer");
  const again = await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version: version + 1 }, key: randomUUID() });
  assert.deepEqual([again.status, errorCode(again)], [409, "SUPPLIER_IMPORT_NOT_CANCELLABLE"], "a cancelled job stays cancelled");

  const detail = await api(owner, "GET", `/api/v1/supplier-imports/${id}`);
  assert.deepEqual([detail.data.job.status, detail.data.total, detail.data.rows[0].status], ["cancelled", 1, "valid"],
    "summary and rows are kept");
  assert.deepEqual(detail.data.rows[0].normalizedPayload, {}, "but not the CSV content of a job that never ran (HD-073)");
  const [audits] = await h.db.query(
    "SELECT actor_user_id, detail FROM supplier_audit_logs WHERE target_type = 'import' AND target_id = ? AND action = 'import.cancel'", [id]);
  assert.equal(audits.length, 1, "one audit row, however often it was sent");
  assert.equal(Number(audits[0].actor_user_id), owner.userId);
  assert.deepEqual(typeof audits[0].detail === "string" ? JSON.parse(audits[0].detail) : audits[0].detail,
    { before: { status: "ready" }, after: { status: "cancelled" } });

  // uploaded 都取消得，取消咗嘅 job precheck 唔會再領。
  const uploaded = await httpUpload(owner, csv([{ supplierCode: `C2-${tag}`, supplierName: `Cancel Two ${tag}`, defaultCurrencyCode: "HKD" }]));
  const early = await api(owner, "POST", `/api/v1/supplier-imports/${uploaded.job.id}/cancel`, { body: { version: 1 }, key: randomUUID() });
  assert.deepEqual([early.status, early.data.status], [200, "cancelled"]);
  assert.equal(await sourceExists(uploaded.job.id), false);
  const next = await h.worker.runPrecheck(new AbortController().signal);
  assert.notEqual(next.jobId, uploaded.job.id, "precheck never picks a cancelled job");
  const filtered = await api(owner, "GET", "/api/v1/supplier-imports?status=cancelled&pageSize=1");
  assert.deepEqual([filtered.data.total, filtered.data.items.map((item) => item.id)], [2, [uploaded.job.id]], "newest first");
  const second = await api(owner, "GET", "/api/v1/supplier-imports?status=cancelled&pageSize=1&page=2");
  assert.deepEqual(second.data.items.map((item) => item.id), [id], "page 2 is the older one");
});

integrationTest("TASK-044 (HD-058 3A): a source that cannot be deleted is logged and left for T48; the cancel still stands", async () => {
  const errors = [];
  const service = new SupplierImportService({ database: h.db, time, logger: { error: (...entry) => errors.push(entry) } });
  const created = await upload(csv([{ supplierCode: `N-${randomUUID().slice(0, 6)}`, supplierName: "No Root", defaultCurrencyCode: "HKD" }]));
  const cancelled = await service.cancel({ actorId: h.userId, claimedRoles: [], claimedPermissions: [], id: created.id, version: 1, root: null });
  assert.deepEqual([cancelled.status, cancelled.filesPurged], ["cancelled", true]);
  assert.equal(await sourceExists(created.id), true, "nothing could delete it without a root");
  assert.deepEqual(errors.map(([event, , detail]) => [event, detail.jobId, detail.code]),
    [["supplier.import.source_cleanup_failed", created.id, "SUPPLIER_IMPORT_UNAVAILABLE"]]);
  const { source_stored_name: name } = await job(created.id);
  fs.rmSync(path.join(h.worker.preparedRoot, "source", name));
});

integrationTest("TC-115 (AUTH-005): TASK-044: a manager whose permission was withdrawn after the token was issued is refused at once", async () => {
  const owner = await makeUser("stl", ["supplier.mgmt"]);
  const created = await httpUpload(owner, csv([{ supplierCode: `S-${randomUUID().slice(0, 6)}`, supplierName: "Stale", defaultCurrencyCode: "HKD" }]));
  await h.db.execute(
    "DELETE rp FROM role_permissions rp JOIN user_roles ur ON ur.role_id = rp.role_id WHERE ur.user_id = ?", [owner.userId]);
  for (const [method, url, body] of [["GET", "/api/v1/supplier-imports", undefined], ["GET", `/api/v1/supplier-imports/${created.job.id}`, undefined],
    ["POST", `/api/v1/supplier-imports/${created.job.id}/cancel`, { version: 1 }]]) {
    const refused = await api(owner, method, url, { body, key: randomUUID() });
    assert.deepEqual([refused.status, errorCode(refused)], [403, "PERMISSION_STALE"], `${method} ${url}`);
  }
  assert.equal((await job(created.job.id)).status, "uploaded", "the cancel did nothing");
  await h.db.execute("UPDATE supplier_import_jobs SET status = 'cancelled' WHERE id = ?", [created.job.id]);
});

integrationTest("TASK-044 (REV-069 M-1): cancel waits for a claim that holds the job, then refuses the job it moved on", async () => {
  const service = h.worker.importService;
  const actor = { actorId: h.userId, claimedRoles: [], claimedPermissions: [] };
  for (const [from, to] of [["uploaded", "validating"], ["queued", "running"]]) {
    const created = await upload(csv([{ supplierCode: `R-${randomUUID().slice(0, 6)}`, supplierName: "Race", defaultCurrencyCode: "HKD" }]));
    if (from === "queued") {
      await h.db.execute("UPDATE supplier_import_jobs SET status = 'queued', confirmed_by = ?, confirmed_at = ? WHERE id = ?",
        [h.userId, clock, created.id]);
    }
    let pending;
    let settled = false;
    let settledWhileHeld;
    // 一個未 commit 嘅 claim：鎖住 job、改咗狀態。Cancel 要等佢，見到新狀態就拒絕。
    await h.db.withTransaction(async (connection) => {
      await connection.query("SELECT id FROM supplier_import_jobs WHERE id = ? FOR UPDATE", [created.id]);
      await connection.execute("UPDATE supplier_import_jobs SET status = ?, lease_owner = 'race', lease_until = ? WHERE id = ?",
        [to, clock + 60_000, created.id]);
      pending = service.cancel({ ...actor, id: created.id, version: 1, root: h.worker.preparedRoot }).then(
        (value) => ({ value }), (error) => ({ error }));
      pending.then(() => { settled = true; });
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      settledWhileHeld = settled;
    });
    const outcome = await pending;
    assert.equal(settledWhileHeld, false, `${from}: cancel waited for the claim`);
    assert.equal(outcome.error?.publicCode, "SUPPLIER_IMPORT_NOT_CANCELLABLE", `${from} -> ${to}`);
    assert.equal((await job(created.id)).status, to);
    assert.equal(await sourceExists(created.id), true, "the claimed job keeps its source");
    await h.db.execute("UPDATE supplier_import_jobs SET status = 'failed', lease_owner = '', lease_until = NULL WHERE id = ?", [created.id]);
  }
});

integrationTest("TC-114 (AUTH-004): TASK-044 (REV-069 L-1): another user's cancel answers 404 at once, without waiting on a job someone holds", async () => {
  const stranger = { actorId: h.userId, claimedRoles: [], claimedPermissions: [] };
  const owner = await makeUser("lck", ["supplier.mgmt"]);
  const created = await httpUpload(owner, csv([{ supplierCode: `L-${randomUUID().slice(0, 6)}`, supplierName: "Locked", defaultCurrencyCode: "HKD" }]));
  let elapsed;
  let outcome;
  await h.db.withTransaction(async (connection) => {
    await connection.query("SELECT id FROM supplier_import_jobs WHERE id = ? FOR UPDATE", [created.job.id]);
    const started = Date.now();
    outcome = await h.worker.importService.cancel({ ...stranger, id: created.job.id, version: 1, root: h.worker.preparedRoot })
      .then((value) => ({ value }), (error) => ({ error }));
    elapsed = Date.now() - started;
  });
  assert.equal(outcome.error?.publicCode, "SUPPLIER_IMPORT_NOT_FOUND");
  assert.ok(elapsed < 1_000, `answered in ${elapsed} ms while the job was locked`);
  const own = await api(owner, "POST", `/api/v1/supplier-imports/${created.job.id}/cancel`, { body: { version: 1 }, key: randomUUID() });
  assert.equal(own.data.status, "cancelled");
});

integrationTest("TASK-044 (REV-069 L-3, HD-058 3A): the source is deleted only after the cancel commits", async () => {
  const created = await upload(csv([{ supplierCode: `T-${randomUUID().slice(0, 6)}`, supplierName: "Rolled Back", defaultCurrencyCode: "HKD" }]));
  // 成個 cancel 做完先拋：等同 commit 失敗，transaction rollback。
  const failingCommit = { withTransaction: (work) => h.db.withTransaction(async (connection) => {
    await work(connection);
    throw new Error("commit failed");
  }) };
  const service = new SupplierImportService({ database: failingCommit, time, logger: {} });
  await assert.rejects(() => service.cancel({ actorId: h.userId, claimedRoles: [], claimedPermissions: [], id: created.id, version: 1,
    root: h.worker.preparedRoot }), (error) => error.cause?.message === "commit failed" || error.message === "commit failed");
  assert.equal((await job(created.id)).status, "uploaded", "the cancel rolled back");
  assert.equal(await sourceExists(created.id), true, "so the source is still there");
  await h.db.execute("UPDATE supplier_import_jobs SET status = 'cancelled' WHERE id = ?", [created.id]);
});

/* ---------------------------------------------------------------- TASK-045 ---------------------------------------------------------------- */

const confirmJob = (user, id, body, key = randomUUID()) =>
  api(user, "POST", `/api/v1/supplier-imports/${id}/confirm`, { body: { password: PASSWORD, ...body }, key });

/**
 * 審批設定係全庫共用嘅 singleton，其他測試檔會並行讀寫佢：呢度唔 commit 改佢（見 supplierSettings 整合測試）。
 * 要「審批開啟」就用一個注入咗設定嘅 service 喺 service 層確認；HTTP 走真設定（seed 係關）。
 */
const APPROVAL_ON = Object.freeze({ value: 1, version: 7_777 });
async function confirmWithApprovalOn(user, id, input) {
  const service = new SupplierImportService({ database: h.db, time, logger: h.worker.logger, activationPolicy: async () => APPROVAL_ON });
  return service.confirm({ actorId: user.userId, claimedRoles: [user.roleName], claimedPermissions: user.permissions, id, ...input })
    .then((value) => ({ value }), (error) => ({ code: error.publicCode, status: error.statusCode }));
}

/** 上載、預檢，回 `{ id, version }`（ready 或 ready_with_errors）。 */
async function readyJob(owner, records, { mode = "create_only" } = {}) {
  const created = await httpUpload(owner, csv(records), { mode });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const result = await precheck(created.job.id);
  assert.ok(["ready", "ready_with_errors"].includes(result.status), result.status);
  return { id: created.job.id, version: Number((await job(created.job.id)).version) };
}

/** 用 app 嘅 worker（真 applyRow）做完指定 job；之後記低佢寫過嘅 Supplier 等 after() 清走。 */
async function execute(jobId) {
  let result;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    result = await h.worker.runExecution(new AbortController().signal);
    if (!result.claimed || result.jobId === jobId) break;
  }
  const [applied] = await h.db.query("SELECT applied_supplier_id AS id FROM supplier_import_rows WHERE job_id = ? AND applied_supplier_id IS NOT NULL", [jobId]);
  h.supplierIds.push(...applied.map((row) => Number(row.id)));
  return result;
}

async function rowOutcomes(jobId) {
  const [result] = await h.db.query(
    "SELECT `row_number`, status, applied_supplier_id, errors FROM supplier_import_rows WHERE job_id = ? ORDER BY `row_number`", [jobId]);
  return result.map((row) => [Number(row.row_number), row.status, row.errors.map((error) => error.code)[0] ?? null]);
}

/**
 * 一個只供測試用、已啟用嘅 currency（after() 會刪）。代碼唔可以係真 ISO 4217（開發庫可能已經有 CAD、QAR……），
 * 亦唔可以已經存在（REV-072 I-1）。
 */
async function testCurrency(name) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const code = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
    if (ISO_4217_LEGAL_TENDER_CODES.has(code)) continue;
    const [inserted] = await h.db.execute(`INSERT IGNORE INTO currencies (code, name, decimal_places, status, version, created_at, updated_at)
      VALUES (?, ?, 2, 'ACTIVE', 1, ?, ?)`, [code, name, clock, clock]);
    if (inserted.affectedRows === 1) {
      h.currencies.push(code);
      return code;
    }
  }
  throw new Error("no free test currency code");
}

const supplierByCode = async (code) => (await h.db.query("SELECT * FROM suppliers WHERE supplier_code_key = ?", [code.toLowerCase()]))[0][0];

integrationTest("TASK-045: confirm needs the uploader's password, a ready job at its version and, to activate with approval on, an eligible approver", async () => {
  const owner = await makeUser("cf", ["supplier.mgmt"], { withPassword: true });
  const outsider = await makeUser("cx", ["supplier.mgmt"], { withPassword: true });
  const approver = await makeUser("ap", ["supplier.view", "supplier.approval"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const early = await httpUpload(owner, csv([{ supplierCode: `E-${tag}`, supplierName: `Early ${tag}`, defaultCurrencyCode: "HKD" }]));
  const notYet = await confirmJob(owner, early.job.id, { version: 1, activationMode: "draft" });
  assert.deepEqual([notYet.status, errorCode(notYet)], [409, "SUPPLIER_IMPORT_NOT_CONFIRMABLE"], "an unprechecked job cannot be confirmed");
  await api(owner, "POST", `/api/v1/supplier-imports/${early.job.id}/cancel`, { body: { version: 1 }, key: randomUUID() });

  const { id, version } = await readyJob(owner, [{ supplierCode: `C-${tag}`, supplierName: `Confirm ${tag}`, defaultCurrencyCode: "HKD" }]);
  const foreign = await confirmJob(outsider, id, { version, activationMode: "draft" });
  assert.deepEqual([foreign.status, errorCode(foreign)], [404, "SUPPLIER_IMPORT_NOT_FOUND"], "only the uploader confirms (HD-060 1A)");
  const noPassword = await api(owner, "POST", `/api/v1/supplier-imports/${id}/confirm`, { body: { version, activationMode: "draft" }, key: randomUUID() });
  assert.equal(noPassword.status, 400, "the password is required");
  const wrongPassword = await confirmJob(owner, id, { version, activationMode: "draft", password: "not-it" });
  assert.deepEqual([wrongPassword.status, errorCode(wrongPassword)], [403, "PASSWORD_INVALID"]);
  const stale = await confirmJob(owner, id, { version: version - 1, activationMode: "draft" });
  assert.deepEqual([stale.status, errorCode(stale)], [409, "VERSION_CONFLICT"]);

  // 真設定（seed 係關）：唔使審批人，俾咗就拒絕。
  const [[live]] = await h.db.query("SELECT require_activation_approval AS value, version FROM supplier_settings WHERE id = 1");
  assert.equal(Number(live.value), 0, "the shared setting is off; this file never commits a change to it");
  const notRequired = await confirmJob(owner, id, { version, activationMode: "activate", approverUserId: approver.userId });
  assert.deepEqual([notRequired.status, errorCode(notRequired)], [400, "APPROVER_NOT_REQUIRED"]);
  // 審批開啟：要另一位而家有 supplier.approval 嘅用戶（BR-012）。
  for (const [approverUserId, code] of [[null, "APPROVER_REQUIRED"], [owner.userId, "APPROVER_MUST_DIFFER"],
    [outsider.userId, "APPROVER_NOT_ELIGIBLE"]]) {
    const refused = await confirmWithApprovalOn(owner, id, { version, activationMode: "activate", approverUserId });
    assert.deepEqual([refused.status, refused.code], [400, code], String(approverUserId));
  }
  assert.equal((await job(id)).status, "ready", "no refusal changed the job");

  const key = randomUUID();
  const confirmed = await confirmJob(owner, id, { version, activationMode: "activate" }, key);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual([confirmed.data.status, confirmed.data.activationMode, confirmed.data.version], ["queued", "activate", version + 1]);
  assert.ok(confirmed.data.confirmedAt > 0);
  const stored = await job(id);
  assert.deepEqual([stored.approver_user_id, stored.approval_setting_value, stored.approval_setting_version, stored.confirmed_by].map((v) => (v === null ? null : Number(v))),
    [null, 0, Number(live.version), owner.userId], "the policy and confirmer are snapshotted (AC-013)");
  const replay = await confirmJob(owner, id, { version, activationMode: "activate" }, key);
  assert.deepEqual([replay.status, replay.data], [200, confirmed.data], "the same key replays the first answer");
  const again = await confirmJob(owner, id, { version: version + 1, activationMode: "draft" });
  assert.deepEqual([again.status, errorCode(again)], [409, "SUPPLIER_IMPORT_NOT_CONFIRMABLE"]);
  const [audits] = await h.db.query("SELECT detail FROM supplier_audit_logs WHERE target_type = 'import' AND target_id = ? AND action = 'import.confirm'", [id]);
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].detail.after, { status: "queued", activationMode: "activate", approvalRequired: false,
    approverUserId: null, approvalSettingVersion: Number(live.version) });
  await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version: version + 1 }, key: randomUUID() });

  // 審批開啟嘅成功確認：snapshot 係確認嗰刻讀到嘅值同 version。
  const second = await readyJob(owner, [{ supplierCode: `C2-${tag}`, supplierName: `Confirm Two ${tag}`, defaultCurrencyCode: "HKD" }]);
  const approved = await confirmWithApprovalOn(owner, second.id, { version: second.version, activationMode: "activate", approverUserId: approver.userId });
  assert.equal(approved.value?.status, "queued", JSON.stringify(approved));
  const snap = await job(second.id);
  assert.deepEqual([snap.approver_user_id, snap.approval_setting_value, snap.approval_setting_version].map(Number), [approver.userId, 1, APPROVAL_ON.version]);
  await api(owner, "POST", `/api/v1/supplier-imports/${second.id}/cancel`, { body: { version: second.version + 1 }, key: randomUUID() });
});

integrationTest("TASK-045: a draft import writes each valid row as one Supplier aggregate with its children and audit, and skips invalid rows", async () => {
  const owner = await makeUser("dr", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [
    { supplierCode: `A1-${tag}`, supplierName: `Aggregate One ${tag}`, defaultCurrencyCode: "HKD", displayName: "Agg One",
      addressLabel: "Head office", addressPurpose: "office", addressLine1: "1 Example Road", city: "Hong Kong", countryCode: "HK",
      contactName: "Alex Chan", contactPurpose: "orders", contactEmail: `alex.${tag.toLowerCase()}@example.com`,
      identifierType: "tax", issuerCountryCode: "HK", identifierValue: `T${tag}01` },
    { supplierCode: `A2-${tag}`, supplierName: `Aggregate Two ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `A3-${tag}`, supplierName: `Aggregate Three ${tag}` }
  ]);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const result = await execute(id);
  assert.deepEqual([result.status, result.applied], ["completed_with_errors", 2]);
  assert.deepEqual(await rowOutcomes(id), [[1, "applied", null], [2, "applied", null], [3, "skipped", "SUPPLIER_IMPORT_REQUIRED_FIELD"]]);

  const one = await supplierByCode(`A1-${tag}`);
  assert.deepEqual([one.status, one.display_name, Number(one.created_by)], ["draft", "Agg One", owner.userId], "the confirmer is the actor");
  const count = async (table) => Number((await h.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE supplier_id = ?`, [one.id]))[0][0].n);
  assert.deepEqual(await Promise.all(["supplier_addresses", "supplier_address_purposes", "supplier_contacts", "supplier_contact_purposes",
    "supplier_identifiers"].map(count)), [1, 1, 1, 1, 1]);
  assert.ok(await count("supplier_name_grams") > 0, "name grams are written as by the UI");
  const [audits] = await h.db.query("SELECT action, actor_user_id FROM supplier_audit_logs WHERE supplier_id = ? ORDER BY id", [one.id]);
  assert.deepEqual(audits.map((audit) => audit.action).sort(),
    ["supplier.address.create", "supplier.contact.create", "supplier.create", "supplier.identifier.create"]);
  assert.ok(audits.every((audit) => Number(audit.actor_user_id) === owner.userId));
  const [traced] = await h.db.query("SELECT DISTINCT request_id FROM supplier_audit_logs WHERE supplier_id = ?", [one.id]);
  assert.deepEqual(traced.map((audit) => audit.request_id), [`import-${id}`], "every audit names the import job (REV-071 I-4)");
  const [[marker]] = await h.db.query("SELECT applied_supplier_id FROM supplier_import_rows WHERE job_id = ? AND `row_number` = 1", [id]);
  assert.equal(Number(marker.applied_supplier_id), Number(one.id));
  const detail = await api(owner, "GET", `/api/v1/supplier-imports/${id}`);
  assert.deepEqual([detail.data.job.status, detail.data.job.appliedCount, detail.data.job.failedCount, detail.data.job.skippedCount],
    ["completed_with_errors", 2, 0, 1]);
});

integrationTest("TC-097 (IMP-012): TASK-045 (AC-013, BR-012): activation follows the policy snapshotted at confirm; with approval it opens a request that already lists the new identifier", async () => {
  const owner = await makeUser("ac", ["supplier.mgmt"], { withPassword: true });
  const approver = await makeUser("aa", ["supplier.view", "supplier.approval"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const pendingJob = await readyJob(owner, [{ supplierCode: `P-${tag}`, supplierName: `Pending ${tag}`, defaultCurrencyCode: "HKD",
    identifierType: "business_registration", issuerCountryCode: "HK", identifierValue: `BR${tag}` }]);
  // 確認嗰刻審批係開；執行嗰陣真設定係關 —— 執行一定要跟 snapshot（唔追溯）。
  assert.equal((await confirmWithApprovalOn(owner, pendingJob.id, { version: pendingJob.version, activationMode: "activate",
    approverUserId: approver.userId })).value?.status, "queued");
  const directJob = await readyJob(owner, [{ supplierCode: `D-${tag}`, supplierName: `Direct ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmJob(owner, directJob.id, { version: directJob.version, activationMode: "activate" })).status, 200);
  await execute(pendingJob.id);
  await execute(directJob.id);

  const pending = await supplierByCode(`P-${tag}`);
  assert.equal(pending.status, "pending_approval", "approval was on at confirm, so the live setting (off) does not apply");
  const [[request]] = await h.db.query("SELECT assigned_approver_id, requested_by, status, summary FROM supplier_activation_requests WHERE supplier_id = ?", [pending.id]);
  assert.deepEqual([Number(request.assigned_approver_id), Number(request.requested_by), request.status], [approver.userId, owner.userId, "pending"]);
  assert.equal(request.summary.identifierCount, 1, "the request's snapshot includes the identifier created in the same row");
  assert.equal((await supplierByCode(`D-${tag}`)).status, "active", "approval off at confirm: active at once");
});

integrationTest("TASK-045 (HD-060 3A): an approver who lost the permission after confirm fails every activating row, and no Supplier is left", async () => {
  const owner = await makeUser("al", ["supplier.mgmt"], { withPassword: true });
  const approver = await makeUser("ag", ["supplier.view", "supplier.approval"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [{ supplierCode: `G-${tag}`, supplierName: `Gone ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmWithApprovalOn(owner, id, { version, activationMode: "activate", approverUserId: approver.userId })).value?.status, "queued");
  await h.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [approver.roleId]);
  const result = await execute(id);
  assert.equal(result.status, "completed_with_errors");
  assert.deepEqual(await rowOutcomes(id), [[1, "failed", "APPROVER_NOT_ELIGIBLE"]]);
  assert.equal(await supplierByCode(`G-${tag}`), undefined);
});

integrationTest("TASK-045: update rows change root fields only, keep blank cells, and refuse a significant change to a pending Supplier (DEF-045, HD-140 A)", async () => {
  const owner = await makeUser("up", ["supplier.mgmt"], { withPassword: true });
  const approver = await makeUser("uq", ["supplier.view", "supplier.approval"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const other = await testCurrency("T45 test currency");
  // 兩個 pending（各有申請）同一個 active Supplier，經匯入整出嚟。
  const seed = await readyJob(owner, [
    { supplierCode: `U1-${tag}`, supplierName: `Update One ${tag}`, defaultCurrencyCode: "HKD", displayName: "One", notes: "keep me" },
    { supplierCode: `U2-${tag}`, supplierName: `Update Two ${tag}`, defaultCurrencyCode: "HKD" }
  ]);
  await confirmWithApprovalOn(owner, seed.id, { version: seed.version, activationMode: "activate", approverUserId: approver.userId });
  await execute(seed.id);
  const active = await readyJob(owner, [{ supplierCode: `U3-${tag}`, supplierName: `Update Three ${tag}`, defaultCurrencyCode: "HKD", displayName: "Three" }]);
  await confirmJob(owner, active.id, { version: active.version, activationMode: "activate" });
  await execute(active.id);

  const update = await readyJob(owner, [
    // 唔顯著：申請保留。顯著欄位照填返原值（好似重新匯入匯出檔）都唔算改，要靠真 MySQL 讀到名稱先判斷得到。
    { supplierCode: `U1-${tag}`, supplierName: `Update One ${tag}`, displayName: "One", defaultCurrencyCode: "HKD", generalPhone: "+852 2000 0001" },
    { supplierCode: `U2-${tag}`, supplierName: `Update Two Renamed ${tag}` },       // 顯著：預檢拒絕，申請保留（HD-140 A）
    { supplierCode: `U3-${tag}`, defaultCurrencyCode: other }                      // 改幣別：要原因
  ], { mode: "upsert" });
  assert.equal((await confirmJob(owner, update.id, { version: update.version, activationMode: "activate" })).status, 200);
  const result = await execute(update.id);
  assert.equal(result.status, "completed_with_errors", JSON.stringify(await rowOutcomes(update.id)));
  assert.deepEqual(await rowOutcomes(update.id), [[1, "applied", null], [2, "skipped", "SUPPLIER_IMPORT_PENDING_APPROVAL"], [3, "applied", null]]);

  const one = await supplierByCode(`U1-${tag}`);
  assert.deepEqual([one.status, one.general_phone, one.notes, one.supplier_name], ["pending_approval", "+852 2000 0001", "keep me", `Update One ${tag}`],
    "blank cells keep their values; an update never changes the status");
  const [[kept]] = await h.db.query("SELECT status, supplier_version FROM supplier_activation_requests WHERE supplier_id = ?", [one.id]);
  assert.deepEqual([kept.status, Number(kept.supplier_version)], ["pending", Number(one.version)], "the request follows the new version");
  // 之前（REV-064 I-4）呢列會令申請失效、Supplier 回 draft，而設計話匯入唔改狀態；HD-140 A 改為預檢拒絕。
  const two = await supplierByCode(`U2-${tag}`);
  const [[request]] = await h.db.query("SELECT status FROM supplier_activation_requests WHERE supplier_id = ?", [two.id]);
  assert.deepEqual([two.status, two.supplier_name, request.status], ["pending_approval", `Update Two ${tag}`, "pending"],
    "a significant change to a pending Supplier is refused, so its request survives");
  const three = await supplierByCode(`U3-${tag}`);
  assert.deepEqual([three.status, three.default_currency_code, three.display_name], ["active", other, "Three"]);
  const [[audit]] = await h.db.query("SELECT reason FROM supplier_audit_logs WHERE supplier_id = ? AND action = 'supplier.update'", [three.id]);
  assert.equal(audit.reason, `CSV 匯入 #${update.id}`, "the currency change carries the import as its reason");
});

integrationTest("TC-096 (IMP-011): TASK-045: execution re-checks what precheck saw — a Code or Identifier taken since, an archived target, a moved version, a retired currency", async () => {
  const owner = await makeUser("rc", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const retired = await testCurrency("T45 retired currency");
  const archivedId = await seedSupplier({ code: `X1-${tag}`, name: `Archive Me ${tag}` });
  const movedId = await seedSupplier({ code: `X2-${tag}`, name: `Move Me ${tag}` });
  const { id, version } = await readyJob(owner, [
    { supplierCode: `X1-${tag}`, notes: "archived later" },
    { supplierCode: `X2-${tag}`, notes: "version moves" },
    { supplierCode: `N1-${tag}`, supplierName: `Code Taken ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `N2-${tag}`, supplierName: `Identifier Taken ${tag}`, defaultCurrencyCode: "HKD",
      identifierType: "tax", issuerCountryCode: "HK", identifierValue: `ID${tag}` },
    { supplierCode: `N3-${tag}`, supplierName: `Retired Currency ${tag}`, defaultCurrencyCode: retired },
    { supplierCode: `N4-${tag}`, supplierName: `Still Fine ${tag}`, defaultCurrencyCode: "HKD" }
  ], { mode: "upsert" });
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  await h.db.execute("UPDATE suppliers SET status = 'archived' WHERE id = ?", [archivedId]);
  await h.db.execute("UPDATE suppliers SET version = version + 1 WHERE id = ?", [movedId]);
  await seedSupplier({ code: `N1-${tag}`, name: `Squatter ${tag}` });
  await seedSupplier({ code: `S-${tag}`, name: `Holder ${tag}`, identifier: `ID${tag}` });
  await h.db.execute("UPDATE currencies SET status = 'INACTIVE' WHERE code = ?", [retired]);

  const result = await execute(id);
  assert.equal(result.status, "completed_with_errors");
  const outcomes = await rowOutcomes(id);
  assert.deepEqual(outcomes.map(([row, status]) => [row, status]),
    [[1, "failed"], [2, "failed"], [3, "failed"], [4, "failed"], [5, "failed"], [6, "applied"]]);
  assert.deepEqual(outcomes.slice(0, 4).map(([, , code]) => code),
    ["SUPPLIER_UPDATE_NOT_ALLOWED", "VERSION_CONFLICT", "SUPPLIER_CODE_TAKEN", "SUPPLIER_IDENTIFIER_TAKEN"]);
  assert.match(outcomes[4][2], /CURRENCY/u, "a currency retired since precheck is refused by Business Master");
  assert.equal(await supplierByCode(`N2-${tag}`), undefined, "the identifier failure rolled back the Supplier it would have joined");
});

integrationTest("TC-092 (IMP-007): TASK-045 (HD-048 4): a failure after the real Supplier write leaves no Supplier, child, name gram or audit behind", async () => {
  const owner = await makeUser("fw", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [{ supplierCode: `F-${tag}`, supplierName: `Fails Late ${tag}`, defaultCurrencyCode: "HKD",
    contactName: "Late Contact", contactPurpose: "general", identifierType: "tax", issuerCountryCode: "HK", identifierValue: `FL${tag}` }]);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const service = h.worker.importService;
  assert.equal((await service.claimForExecution({ leaseOwner: "late", leaseDurationMs: 60_000 }))?.id, id);
  let written;
  const outcome = await service.processNextRow({ jobId: id, leaseOwner: "late", leaseDurationMs: 60_000,
    applyRow: async (connection, context) => {
      written = await h.worker.applyRow(connection, context);
      throw new Error("injected after the Supplier write");
    } });
  assert.ok(written > 0, "the real writer ran");
  assert.equal(outcome.status, "failed");
  assert.equal(Number((await h.db.query("SELECT COUNT(*) AS n FROM suppliers WHERE id = ?", [written]))[0][0].n), 0);
  for (const table of ["supplier_name_grams", "supplier_contacts", "supplier_identifiers", "supplier_audit_logs"]) {
    assert.equal(Number((await h.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE supplier_id = ?`, [written]))[0][0].n), 0, table);
  }
  await service.finalizeExecution({ jobId: id, leaseOwner: "late" });
});

integrationTest("TASK-045 (HD-060 5A): a confirmer who loses supplier.mgmt stops the job; applied rows stay, the rest fail", async () => {
  const owner = await makeUser("rv", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [1, 2, 3].map((n) => ({ supplierCode: `V${n}-${tag}`, supplierName: `Revoked ${n} ${tag}`, defaultCurrencyCode: "HKD" })));
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const service = h.worker.importService;
  assert.equal((await service.claimForExecution({ leaseOwner: "rv", leaseDurationMs: 60_000 }))?.id, id);
  const first = await service.processNextRow({ jobId: id, leaseOwner: "rv", leaseDurationMs: 60_000, applyRow: h.worker.applyRow });
  assert.equal(first.status, "applied");
  h.supplierIds.push(first.appliedSupplierId);
  await h.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [owner.roleId]);
  const stopped = await service.processNextRow({ jobId: id, leaseOwner: "rv", leaseDurationMs: 60_000, applyRow: h.worker.applyRow });
  assert.equal(stopped.status, "revoked");
  assert.deepEqual(await rowOutcomes(id), [[1, "applied", null], [2, "failed", "SUPPLIER_IMPORT_AUTHORIZATION_REVOKED"],
    [3, "failed", "SUPPLIER_IMPORT_AUTHORIZATION_REVOKED"]]);
  const stored = await job(id);
  assert.deepEqual([stored.status, stored.last_error_code, Number(stored.applied_count), Number(stored.failed_count), stored.lease_owner],
    ["failed", "SUPPLIER_IMPORT_AUTHORIZATION_REVOKED", 1, 2, ""]);
  assert.equal(await supplierByCode(`V2-${tag}`), undefined);
});

/** 起一個真 worker process，做到 `point` 就 SIGKILL 自己；回佢點樣死（`run` 模式仲回佢印出嚟嘅結果）。 */
async function crashWorker(point, env = {}) {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--import", "./test-support/testEnv.js", "test-support/supplierImportCrashChild.js",
    point, path.join(h.importBase, "imports"), h.logRoot], { cwd: path.resolve(import.meta.dirname, "../.."), env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("crash worker did not die in time")); }, 60_000);
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, ...(output.trim() ? { output: JSON.parse(output.trim()) } : {}) }); });
  });
}

integrationTest("TC-094 (IMP-009): TASK-045 fault injection: a worker killed before or after a row's commit leaves both or neither, and the next worker finishes once", async () => {
  const owner = await makeUser("kl", ["supplier.mgmt"], { withPassword: true });
  for (const point of ["before", "after"]) {
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const codes = [1, 2, 3].map((n) => `K${n}-${tag}`);
    const { id, version } = await readyJob(owner, codes.map((code) => ({ supplierCode: code, supplierName: `Killed ${code}`, defaultCurrencyCode: "HKD" })));
    assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
    assert.deepEqual(await crashWorker(point), { code: null, signal: "SIGKILL" }, `${point}: the worker died by SIGKILL`);

    // Client exit does not acknowledge MySQL rollback; wait for this job's lock before testing recovery.
    await h.db.withTransaction(async (connection) => {
      await connection.query("SELECT id FROM supplier_import_jobs WHERE id = ? FOR UPDATE", [id]);
    });
    const stored = await job(id);
    assert.equal(stored.status, "running", `${point}: the dead worker still holds the lease`);
    const first = await supplierByCode(codes[0]);
    if (point === "before") {
      assert.equal(first, undefined, "killed before commit: no Supplier");
      assert.deepEqual(await rowOutcomes(id), [[1, "valid", null], [2, "valid", null], [3, "valid", null]], "and no marker");
    } else {
      assert.ok(first, "killed after commit: the Supplier is there");
      assert.deepEqual((await rowOutcomes(id))[0], [1, "applied", null], "and so is its marker");
    }
    // 下一個 worker：lease 過期之後接手（佢用測試時鐘）。
    clock = Number(stored.lease_until) + 1;
    const result = await execute(id);
    assert.deepEqual([result.status, (await rowOutcomes(id)).map(([, status]) => status)], ["completed", ["applied", "applied", "applied"]]);
    for (const code of codes) {
      assert.equal(Number((await h.db.query("SELECT COUNT(*) AS n FROM suppliers WHERE supplier_code_key = ?", [code.toLowerCase()]))[0][0].n), 1,
        `${point}: ${code} applied exactly once`);
    }
  }
});

integrationTest("TC-095 (IMP-010): TASK-045: two workers never apply a row twice — one claim wins, and a worker that lost its lease writes nothing", async () => {
  const owner = await makeUser("tw", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const codes = [1, 2, 3].map((n) => `W${n}-${tag}`);
  const { id, version } = await readyJob(owner, codes.map((code) => ({ supplierCode: code, supplierName: `Twin ${code}`, defaultCurrencyCode: "HKD" })));
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const first = h.worker.importService;
  const second = new SupplierImportService({ database: h.db, time, logger: h.worker.logger });
  const claims = await Promise.all([first, second].map((service, index) =>
    service.claimForExecution({ leaseOwner: `twin-${index}`, leaseDurationMs: 1_000 })));
  assert.equal(claims.filter((claim) => claim?.id === id).length, 1, "exactly one worker claims the job");
  const [owning, waiting] = claims[0]?.id === id ? [[first, "twin-0"], [second, "twin-1"]] : [[second, "twin-1"], [first, "twin-0"]];
  const step = ([service, leaseOwner]) => service.processNextRow({ jobId: id, leaseOwner, leaseDurationMs: 1_000, applyRow: h.worker.applyRow });
  assert.equal((await step(owning)).status, "applied");
  clock += 2_000; // 第一個 worker 停咗，lease 過期
  assert.equal((await waiting[0].claimForExecution({ leaseOwner: waiting[1], leaseDurationMs: 1_000 }))?.id, id, "the other worker takes over");
  const [stale, fresh] = await Promise.allSettled([step(owning), step(waiting)]);
  assert.equal(stale.reason?.publicCode, "SUPPLIER_IMPORT_LEASE_LOST", "the old owner cannot write");
  assert.equal(fresh.value?.status, "applied");
  while (await step(waiting)) { /* 做完 */ }
  await waiting[0].finalizeExecution({ jobId: id, leaseOwner: waiting[1] });
  const [applied] = await h.db.query("SELECT applied_supplier_id AS id FROM supplier_import_rows WHERE job_id = ?", [id]);
  h.supplierIds.push(...applied.map((row) => Number(row.id)));
  for (const code of codes) {
    assert.equal(Number((await h.db.query("SELECT COUNT(*) AS n FROM suppliers WHERE supplier_code_key = ?", [code.toLowerCase()]))[0][0].n), 1, code);
  }
});

integrationTest("TASK-045 (HD-060 5A): a confirmer whose account was deactivated after confirm writes nothing", async () => {
  const owner = await makeUser("dx", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [{ supplierCode: `DX-${tag}`, supplierName: `Deactivated ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  await h.db.execute("UPDATE users SET status = 'disabled' WHERE id = ?", [owner.userId]);
  const result = await execute(id);
  assert.equal(result.status, "failed");
  assert.deepEqual(await rowOutcomes(id), [[1, "failed", "SUPPLIER_IMPORT_AUTHORIZATION_REVOKED"]]);
  assert.equal(await supplierByCode(`DX-${tag}`), undefined);
});

integrationTest("TASK-045 (HD-048 3): each row, job lock included, finishes far inside DB_TRANSACTION_TIMEOUT_MS", async (t) => {
  const owner = await makeUser("tm", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const records = Array.from({ length: 300 }, (_, index) => ({
    supplierCode: `TM${index}-${tag}`, supplierName: `Timed ${index} Trading ${tag}`, defaultCurrencyCode: "HKD",
    addressLabel: "Office", addressPurpose: "office", addressLine1: `${index} Road`, contactName: `Contact ${index}`, contactPurpose: "orders",
    identifierType: "tax", issuerCountryCode: "HK", identifierValue: `TM${tag}${index}`
  }));
  const { id, version } = await readyJob(owner, records);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const service = h.worker.importService;
  assert.equal((await service.claimForExecution({ leaseOwner: "timer", leaseDurationMs: 600_000 }))?.id, id);
  let slowest = 0;
  const started = Date.now();
  for (;;) {
    const before = Date.now();
    const row = await service.processNextRow({ jobId: id, leaseOwner: "timer", leaseDurationMs: 600_000, applyRow: h.worker.applyRow });
    if (!row) break;
    assert.equal(row.status, "applied");
    h.supplierIds.push(row.appliedSupplierId);
    slowest = Math.max(slowest, Date.now() - before);
  }
  await service.finalizeExecution({ jobId: id, leaseOwner: "timer" });
  t.diagnostic(`300 full rows in ${Date.now() - started} ms; slowest row ${slowest} ms (DB_TRANSACTION_TIMEOUT_MS defaults to 20,000)`);
  assert.ok(slowest < 2_000, `slowest row took ${slowest} ms`);
});

integrationTest("TASK-045 (AC-013): confirm reads the policy under a share lock, so it waits for a settings write in flight", async () => {
  const owner = await makeUser("sl", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [{ supplierCode: `SL-${tag}`, supplierName: `Share Lock ${tag}`, defaultCurrencyCode: "HKD" }]);
  let pending;
  let settledWhileHeld;
  // 好似 supplierSettings 測試咁：鎖住設定行嘅 transaction 一定 rollback，其他測試檔睇唔到中間值。
  const run = async (connection) => {
    await connection.query("SELECT version FROM supplier_settings WHERE id = 1 FOR UPDATE");
    let settled = false;
    pending = confirmJob(owner, id, { version, activationMode: "draft" });
    pending.then(() => { settled = true; });
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    settledWhileHeld = settled;
    throw new Error("roll back the settings lock");
  };
  await h.db.withTransaction(run).catch((error) => {
    if (!/roll back the settings lock/u.test(`${error?.message} ${error?.cause?.message}`)) throw error;
  });
  assert.equal(settledWhileHeld, false, "confirm waited for the settings row");
  const confirmed = await pending;
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  await api(owner, "POST", `/api/v1/supplier-imports/${id}/cancel`, { body: { version: version + 1 }, key: randomUUID() });
});


integrationTest("TASK-045 (REV-071 L-1): a job whose rows are all applied completes even if the confirmer loses access before it finalizes", async () => {
  const owner = await makeUser("lf", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [{ supplierCode: `LF-${tag}`, supplierName: `Last First ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const service = h.worker.importService;
  assert.equal((await service.claimForExecution({ leaseOwner: "lf", leaseDurationMs: 60_000 }))?.id, id);
  const applied = await service.processNextRow({ jobId: id, leaseOwner: "lf", leaseDurationMs: 60_000, applyRow: h.worker.applyRow });
  h.supplierIds.push(applied.appliedSupplierId);
  await h.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [owner.roleId]);
  assert.equal(await service.processNextRow({ jobId: id, leaseOwner: "lf", leaseDurationMs: 60_000, applyRow: h.worker.applyRow }), null,
    "no row is left, so nothing is refused");
  assert.equal((await service.finalizeExecution({ jobId: id, leaseOwner: "lf" })).status, "completed");
});

integrationTest("TASK-045 (REV-071 I-2): an approver whose user was deleted after confirm fails the row as not eligible", async () => {
  const owner = await makeUser("ad", ["supplier.mgmt"], { withPassword: true });
  const approver = await makeUser("ae", ["supplier.view", "supplier.approval"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [{ supplierCode: `AD-${tag}`, supplierName: `Approver Deleted ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmWithApprovalOn(owner, id, { version, activationMode: "activate", approverUserId: approver.userId })).value?.status, "queued");
  // FK 係 ON DELETE SET NULL：刪 user 嘅效果。
  await h.db.execute("UPDATE supplier_import_jobs SET approver_user_id = NULL WHERE id = ?", [id]);
  await execute(id);
  assert.deepEqual(await rowOutcomes(id), [[1, "failed", "APPROVER_NOT_ELIGIBLE"]]);
  assert.equal(await supplierByCode(`AD-${tag}`), undefined);
});

integrationTest("TASK-045 (REV-071 I-1): a Code taken by another transaction between the check and the insert fails the row as taken", async () => {
  const owner = await makeUser("ct", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  // 另一個幣別：同幣別嘅建立會喺幣別行嘅 X 鎖排隊，race 就唔會發生。
  const otherCurrency = await testCurrency("T45 race currency");
  const code = `CT-${tag}`;
  const { id, version } = await readyJob(owner, [{ supplierCode: code, supplierName: `Code Race ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const service = h.worker.importService;
  assert.equal((await service.claimForExecution({ leaseOwner: "race", leaseDurationMs: 60_000 }))?.id, id);
  let raced = false;
  const applyRow = (connection, context) => h.worker.applyRow({
    async query(sql, ...rest) {
      const result = await connection.query(sql, ...rest);
      if (!raced && String(sql).includes("FROM suppliers WHERE supplier_code_key = ?")) {
        raced = true;
        const [racer] = await h.db.execute(
          `INSERT INTO suppliers (supplier_code, supplier_code_key, supplier_name, supplier_name_key, default_currency_code,
             status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
          [code, code.toLowerCase(), `Racer ${tag}`, `racer ${tag.toLowerCase()}`, otherCurrency, clock, clock]);
        h.supplierIds.push(Number(racer.insertId));
      }
      return result;
    },
    execute: (...args) => connection.execute(...args)
  }, context);
  const outcome = await service.processNextRow({ jobId: id, leaseOwner: "race", leaseDurationMs: 60_000, applyRow });
  assert.ok(raced, "the competing Code was committed between the check and the insert");
  assert.equal(outcome.status, "failed");
  assert.deepEqual(await rowOutcomes(id), [[1, "failed", "SUPPLIER_CODE_TAKEN"]]);
  await service.finalizeExecution({ jobId: id, leaseOwner: "race" });
});

integrationTest("TASK-045 (REV-071 L-2, HD-061 2A): a lock wait past the transaction budget leaves the row pending, and the next worker applies it once", async () => {
  const owner = await makeUser("lw", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const code = `LW-${tag}`;
  const { id, version } = await readyJob(owner, [{ supplierCode: code, supplierName: `Lock Wait ${tag}`, defaultCurrencyCode: "HKD" }]);
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  // 另一個 transaction 鎖住 HKD（Business Master 檢查幣別時要 X 鎖），鎖長過 worker 嘅 transaction 預算（1.5 秒）。
  // Worker 嘅列 transaction 逾時之後，伺服器嗰邊仲揸住 job 嘅鎖等緊，所以標 failed 嘅 transaction 都等唔到：
  // 嗰列留喺 valid，lease 過期之後由下一個 worker 接手（HD-061 2A）。
  let outcome;
  await h.db.withTransaction(async (connection) => {
    await connection.query("SELECT code FROM currencies WHERE code = 'HKD' FOR UPDATE");
    outcome = await crashWorker("run", { DB_TRANSACTION_TIMEOUT_MS: "1500" });
  });
  assert.equal(outcome.code, 0);
  assert.equal(outcome.output.code, "DATABASE_TRANSACTION_TIMEOUT", JSON.stringify(outcome.output));
  // Client exit does not acknowledge MySQL rollback; wait for this job's lock before testing recovery.
  await h.db.withTransaction(async (connection) => {
    await connection.query("SELECT id FROM supplier_import_jobs WHERE id = ? FOR UPDATE", [id]);
  });
  const waiting = await job(id);
  assert.equal(waiting.status, "running", "the job keeps its lease");
  assert.deepEqual(await rowOutcomes(id), [[1, "valid", null]], "the row is left pending, not failed");
  assert.equal(await supplierByCode(code), undefined, "and nothing was written");
  clock = Number(waiting.lease_until) + 1;
  assert.equal((await execute(id)).status, "completed");
  assert.equal(Number((await h.db.query("SELECT COUNT(*) AS n FROM suppliers WHERE supplier_code_key = ?", [code.toLowerCase()]))[0][0].n), 1);
});

/* ---------------------------------------------------------------- TASK-046 ---------------------------------------------------------------- */

async function downloadResult(user, id) {
  const response = await fetch(`${h.url}/api/v1/supplier-imports/${id}/result`, { headers: { authorization: `Bearer ${user.token}` } });
  const bytes = Buffer.from(await response.arrayBuffer());
  let body = null;
  try { body = JSON.parse(bytes.toString("utf8")); } catch { /* CSV */ }
  return { status: response.status, headers: response.headers, bytes, body };
}

integrationTest("TASK-046 (HD-063): the result CSV is built from the rows, for the uploader only, once the job has run", async () => {
  const owner = await makeUser("rs", ["supplier.mgmt"], { withPassword: true });
  const outsider = await makeUser("rx", ["supplier.mgmt"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const existing = await seedSupplier({ code: `RU-${tag}`, name: `Result Update ${tag}` });
  const idTarget = await seedSupplier({ code: `RE-${tag}`, name: `Result ID Target ${tag}` });
  await seedSupplier({ code: `RD-${tag}`, name: `Result Other Code ${tag}` });
  const { id, version } = await readyJob(owner, [
    { supplierCode: `R1-${tag}`, supplierName: `Result One ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `R2-${tag}`, supplierName: `Result Two ${tag}` },
    // 細楷：配對唔分大細楷；已寫入嘅列要顯示儲存嘅 Code（REV-074 I-1）。
    { supplierCode: `ru-${tag}`, notes: "updated by import" },
    { supplierId: "999999999", supplierCode: `RX-${tag}`, notes: "no such Supplier" },
    // ID 指住 RE，Code 寫 RD：衝突。結果要顯示用家寫嘅 RD（REV-073 I-3 嘅「CSV Code 優先」，REV-074 L-5）。
    { supplierId: String(idTarget), supplierCode: `RD-${tag}`, notes: "conflict" }
  ], { mode: "upsert" });
  const notYet = await downloadResult(owner, id);
  assert.deepEqual([notYet.status, notYet.body?.error?.code], [409, "SUPPLIER_IMPORT_RESULT_NOT_READY"], "a ready job has no result yet");
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  await execute(id);

  const foreign = await downloadResult(outsider, id);
  assert.deepEqual([foreign.status, foreign.body?.error?.code], [404, "SUPPLIER_IMPORT_NOT_FOUND"]);
  const result = await downloadResult(owner, id);
  assert.equal(result.status, 200, result.bytes.toString("utf8"));
  assert.match(result.headers.get("content-type"), /^text\/csv/u);
  assert.match(result.headers.get("content-disposition"), new RegExp(`supplier-import-${id}-result\\.csv`, "u"));
  assert.deepEqual([result.headers.get("cache-control"), result.headers.get("pragma")], ["private, no-store", "no-cache"]);
  assert.ok(result.bytes.toString("utf8").startsWith("﻿"), "a BOM, so a spreadsheet reads UTF-8");
  const { parse } = await import("csv-parse/sync");
  const records = parse(result.bytes, { bom: true, columns: true });
  const one = await supplierByCode(`R1-${tag}`);
  assert.deepEqual(records.map((record) => [record.rowNumber, record.operation, record.outcome, record.supplierCode, record.appliedSupplierId, record.errorCodes]), [
    ["1", "create", "applied", `R1-${tag}`, String(one.id), ""],
    ["2", "create", "skipped", `R2-${tag}`, "", "SUPPLIER_IMPORT_REQUIRED_FIELD"],
    ["3", "update", "applied", `RU-${tag}`, String(existing), ""],
    // REV-073 I-3：ID 搵唔到嘅更新列，都用 CSV 寫嘅 Code 認返。
    ["4", "update", "skipped", `RX-${tag}`, "", "SUPPLIER_NOT_FOUND"],
    ["5", "update", "skipped", `RD-${tag}`, "", "SUPPLIER_IMPORT_MATCH_CONFLICT"]
  ]);
  const text = result.bytes.toString("utf8");
  assert.equal(text.includes("updated by import") || text.includes(`Result One ${tag}`), false, "no payload beyond the Code");
  const summary = (await api(owner, "GET", `/api/v1/supplier-imports/${id}`)).data.job;
  assert.deepEqual([summary.appliedCount, summary.skippedCount], [records.filter((r) => r.outcome === "applied").length,
    records.filter((r) => r.outcome === "skipped").length], "the file and the summary agree (HD-049)");

  // 保留期過咗（T48 會寫 files_purged_at）：410，但摘要同逐列結果照查得到。
  await h.db.execute("UPDATE supplier_import_jobs SET files_purged_at = ? WHERE id = ?", [clock, id]);
  const expired = await downloadResult(owner, id);
  assert.deepEqual([expired.status, expired.body?.error?.code], [410, "IMPORT_FILE_EXPIRED"]);
  const after = await api(owner, "GET", `/api/v1/supplier-imports/${id}`);
  assert.deepEqual([after.status, after.data.job.filesPurged, after.data.total], [200, true, 5]);
});

integrationTest("TASK-046 (HD-063 2A): a job that failed after it started running still has a result; one that never ran does not", async () => {
  const owner = await makeUser("rf", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const { id, version } = await readyJob(owner, [1, 2].map((n) => ({ supplierCode: `RF${n}-${tag}`, supplierName: `Result Fail ${n} ${tag}`, defaultCurrencyCode: "HKD" })));
  assert.equal((await confirmJob(owner, id, { version, activationMode: "draft" })).status, 200);
  const service = h.worker.importService;
  assert.equal((await service.claimForExecution({ leaseOwner: "rf", leaseDurationMs: 60_000 }))?.id, id);
  const first = await service.processNextRow({ jobId: id, leaseOwner: "rf", leaseDurationMs: 60_000, applyRow: h.worker.applyRow });
  h.supplierIds.push(first.appliedSupplierId);
  const running = await downloadResult(owner, id);
  assert.equal(running.status, 409, "a running job has no result yet");
  await h.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [owner.roleId]);
  assert.equal((await service.processNextRow({ jobId: id, leaseOwner: "rf", leaseDurationMs: 60_000, applyRow: h.worker.applyRow })).status, "revoked");
  // 確認人冇權嗰陣佢自己落載都會被拒（PERMISSION_STALE）；畀返權限再落載，證明 failed 嘅 job 都有結果。
  const stale = await downloadResult(owner, id);
  assert.deepEqual([stale.status, stale.body?.error?.code], [403, "PERMISSION_STALE"], "a withdrawn permission is refused at once");
  const [[permission]] = await h.db.query("SELECT id FROM permissions WHERE name = 'supplier.mgmt'");
  await h.db.execute("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)", [owner.roleId, permission.id]);
  const revoked = await downloadResult(owner, id);
  assert.equal(revoked.status, 200, revoked.bytes.toString("utf8"));
  const { parse } = await import("csv-parse/sync");
  assert.deepEqual(parse(revoked.bytes, { bom: true, columns: true }).map((record) => [record.outcome, record.errorCodes]),
    [["applied", ""], ["failed", "SUPPLIER_IMPORT_AUTHORIZATION_REVOKED"]]);

  const cancelled = await readyJob(owner, [{ supplierCode: `RC-${tag}`, supplierName: `Result Cancel ${tag}`, defaultCurrencyCode: "HKD" }]);
  await api(owner, "POST", `/api/v1/supplier-imports/${cancelled.id}/cancel`, { body: { version: cancelled.version }, key: randomUUID() });
  const none = await downloadResult(owner, cancelled.id);
  assert.deepEqual([none.status, none.body?.error?.code], [409, "SUPPLIER_IMPORT_RESULT_NOT_READY"], "a cancelled job never ran, so it is not 'expired'");

  // 預檢失敗嘅 job 都係 failed，但從來冇執行過：冇結果。
  const broken = await httpUpload(owner, Buffer.concat([csv([]), Buffer.from(`RB-${tag},"broken\r\n`)]));
  assert.equal(broken.status, 201, JSON.stringify(broken.body));
  assert.equal((await precheck(broken.job.id)).status, "failed");
  const neverRan = await downloadResult(owner, broken.job.id);
  assert.deepEqual([neverRan.status, neverRan.body?.error?.code], [409, "SUPPLIER_IMPORT_RESULT_NOT_READY"], "a failed precheck has no result");
});

/* ---------------------------------------------------------------- TASK-047 ---------------------------------------------------------------- */

integrationTest("TASK-047 (HD-067 2A, HD-068 A): an exported file re-imports as upsert and changes no field, formula-guarded ones included", async () => {
  const owner = await makeUser("rt", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const id = await seedSupplier({ code: `RT-${tag}`, name: `=Round Trip ${tag}` });
  // 本身已經係 `'` 加公式字元開頭嘅值（REV-075 L-1）。
  await h.db.execute(
    "UPDATE suppliers SET display_name = '＠RT', general_phone = '+852 2123 4567', general_email = 'rt@example.com', notes = ? WHERE id = ?",
    ["'=SUM(1,2) kept literally", id]);
  const fields = (row) => [row.supplier_name, row.display_name, row.general_phone, row.general_email, row.notes, row.website,
    row.default_currency_code, row.default_payment_term_id, row.status];
  const before = fields(await supplierByCode(`RT-${tag}`));

  const exporter = new SupplierExportService({ database: h.db, time,
    businessMaster: new BusinessMasterProvider({ database: h.db, repository: new BusinessMasterRepository() }) });
  const { content } = await exporter.exportCsv({
    actorId: owner.userId, claimedRoles: [owner.roleName], claimedPermissions: owner.permissions, filters: { q: `RT-${tag}` } });
  assert.match(content, /'\+852 2123 4567/u, "the exported file carries the formula guard");
  assert.ok(content.includes("''=SUM(1,2) kept literally"), "an already-guarded-looking value gets one more apostrophe");

  const created = await httpUpload(owner, Buffer.from(content, "utf8"), { mode: "upsert" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await precheck(created.job.id)).status, "ready");
  const [[row]] = await h.db.query("SELECT operation, status, normalized_payload FROM supplier_import_rows WHERE job_id = ?", [created.job.id]);
  assert.deepEqual([row.operation, row.status, row.normalized_payload.root.generalPhone, row.normalized_payload.root.supplierName,
    row.normalized_payload.root.notes], ["update", "valid", "+852 2123 4567", `=Round Trip ${tag}`, "'=SUM(1,2) kept literally"]);

  const { version } = await job(created.job.id);
  const confirmed = await confirmJob(owner, created.job.id, { version: Number(version), activationMode: "draft" });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  await execute(created.job.id);
  assert.deepEqual(await rowOutcomes(created.job.id), [[1, "applied", null]]);
  assert.deepEqual(fields(await supplierByCode(`RT-${tag}`)), before, "every field is as it was");
});

integrationTest("TASK-047 (HD-069 L-2 A): exporting a Supplier whose currency was retired re-imports as a precheck error, not a failed write", async () => {
  const owner = await makeUser("rti", ["supplier.mgmt"], { withPassword: true });
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const currency = await testCurrency(`Retired ${tag}`);
  const id = await seedSupplier({ code: `RI-${tag}`, name: `Retired Currency ${tag}` });
  await h.db.execute("UPDATE suppliers SET default_currency_code = ? WHERE id = ?", [currency, id]);
  await h.db.execute("UPDATE currencies SET status = 'INACTIVE' WHERE code = ?", [currency]);
  const before = await supplierByCode(`RI-${tag}`);

  const exporter = new SupplierExportService({ database: h.db, time,
    businessMaster: new BusinessMasterProvider({ database: h.db, repository: new BusinessMasterRepository() }) });
  const { content } = await exporter.exportCsv({
    actorId: owner.userId, claimedRoles: [owner.roleName], claimedPermissions: owner.permissions, filters: { q: `RI-${tag}` } });
  const created = await httpUpload(owner, Buffer.from(content, "utf8"), { mode: "upsert" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await precheck(created.job.id)).status, "ready_with_errors");
  const [[row]] = await h.db.query("SELECT operation, status, errors FROM supplier_import_rows WHERE job_id = ?", [created.job.id]);
  assert.deepEqual([row.operation, row.status, row.errors.map((error) => error.code)], ["update", "invalid", ["CURRENCY_NOT_ACTIVE"]]);
  assert.equal(Number((await supplierByCode(`RI-${tag}`)).version), Number(before.version), "nothing was written");
});

/* ---------------------------------------------------------------- TASK-049 ---------------------------------------------------------------- */

/** 讀晒 log root 入面嘅檔（system 同 request log）。 */
function allLogText() {
  const texts = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else texts.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(h.logRoot);
  return texts.join("\n");
}

integrationTest("TC-091 (IMP-006): TASK-049 (SUP-CAP-05): one mixed file end to end — counts agree everywhere, and nothing leaks", async () => {
  const owner = await makeUser("e49", ["supplier.mgmt"], { withPassword: true });
  const approver = await makeUser("a49", ["supplier.view", "supplier.approval"]);
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const marker = `RAW-${randomUUID()}`;
  const existing = await seedSupplier({ code: `EU-${tag}`, name: `Existing ${tag}` });
  const before = await supplierByCode(`EU-${tag}`);

  // 新增、相同名稱（警告）、缺幣別（無效）、更新、公式名稱；marker 只喺 CSV 入面。
  const { id, version } = await readyJob(owner, [
    { supplierCode: `E1-${tag}`, supplierName: `Mixed One ${tag}`, defaultCurrencyCode: "HKD", notes: marker },
    { supplierCode: `E2-${tag}`, supplierName: `Existing ${tag}`, defaultCurrencyCode: "HKD" },
    { supplierCode: `E3-${tag}`, supplierName: `Mixed Three ${tag}` },
    { supplierCode: `EU-${tag}`, notes: "updated by T49" },
    { supplierCode: `E5-${tag}`, supplierName: `=HYPERLINK("http://evil.example") ${tag}`, defaultCurrencyCode: "HKD" }
  ], { mode: "upsert" });
  const prechecked = await job(id);
  assert.deepEqual([prechecked.status, prechecked.total_count, prechecked.valid_count, prechecked.warning_count, prechecked.invalid_count].map(String),
    ["ready_with_errors", "5", "3", "1", "1"]);

  // 審批開：啟用要交所選審批人，新增嘅列變 pending_approval（HD-063／T45）。
  const confirmed = await confirmWithApprovalOn(owner, id, { version, activationMode: "activate", approverUserId: approver.userId });
  assert.ok(confirmed.value, JSON.stringify(confirmed));
  await execute(id);
  assert.deepEqual(await rowOutcomes(id), [[1, "applied", null], [2, "applied", null], [3, "skipped", "SUPPLIER_IMPORT_REQUIRED_FIELD"],
    [4, "applied", null], [5, "applied", null]]);
  const finished = await job(id);
  assert.deepEqual([finished.status, finished.applied_count, finished.failed_count, finished.skipped_count].map(String),
    ["completed_with_errors", "4", "0", "1"]);
  assert.equal(Number(finished.applied_count) + Number(finished.failed_count) + Number(finished.skipped_count), Number(finished.total_count));
  for (const code of [`E1-${tag}`, `E2-${tag}`, `E5-${tag}`]) {
    const created = await supplierByCode(code);
    assert.equal(created.status, "pending_approval", code);
    const [[request]] = await h.db.query("SELECT assigned_approver_id FROM supplier_activation_requests WHERE supplier_id = ?", [created.id]);
    assert.equal(Number(request.assigned_approver_id), approver.userId);
  }
  const updated = await supplierByCode(`EU-${tag}`);
  assert.deepEqual([updated.notes, updated.status, updated.supplier_name], ["updated by T49", before.status, before.supplier_name]);
  assert.equal(Number(existing), Number(updated.id));
  assert.equal(await supplierByCode(`E3-${tag}`), undefined, "the invalid row wrote no Supplier, so no child or audit either (IMP-006)");

  // 結果 CSV 同逐列結果、job 統計一致（HD-049）。
  const result = await downloadResult(owner, id);
  assert.equal(result.status, 200);
  const resultRows = parse(result.bytes, { bom: true });
  assert.equal(resultRows.length, 1 + Number(finished.total_count));
  assert.deepEqual(resultRows.slice(1).map((row) => row[2]), ["applied", "applied", "skipped", "applied", "applied"]);

  // 匯出：見到新供應商，公式名稱加咗 `'`。
  const exporter = new SupplierExportService({ database: h.db, time,
    businessMaster: new BusinessMasterProvider({ database: h.db, repository: new BusinessMasterRepository() }) });
  const exported = await exporter.exportCsv({ actorId: owner.userId, claimedRoles: [owner.roleName], claimedPermissions: owner.permissions,
    filters: { q: tag } });
  const exportRows = parse(exported.content, { bom: true });
  const nameColumn = SUPPLIER_IMPORT_COLUMN_NAMES.indexOf("supplierName");
  assert.ok(exportRows.some((row) => row[nameColumn] === `'=HYPERLINK("http://evil.example") ${tag}`), "the formula name is exported guarded");

  // 取消另一個 job：立即刪來源檔、逐列 CSV 內容清走（HD-073）。
  const other = await readyJob(owner, [{ supplierCode: `EC-${tag}`, supplierName: `Cancelled ${tag}`, defaultCurrencyCode: "HKD", notes: marker }]);
  const cancelled = await api(owner, "POST", `/api/v1/supplier-imports/${other.id}/cancel`, { body: { version: other.version }, key: randomUUID() });
  assert.deepEqual([cancelled.status, cancelled.data.status, cancelled.data.filesPurged], [200, "cancelled", true]);

  // 保留期到：清檔，下載結果變 410；job、列同稽核照留（T48）。
  await h.db.execute("UPDATE supplier_import_jobs SET completed_at = ? WHERE id = ?", [Date.now() - 366 * 86_400_000, id]);
  const purge = h.application.services.require("job.supplierImportFilePurge");
  await purge.purge(new AbortController().signal);
  assert.equal((await downloadResult(owner, id)).status, 410);
  assert.equal(Number((await job(id)).total_count), 5, "the job summary stays");

  // 洩漏檢查：CSV 嘅 marker、import root 路徑同 Bank 值都唔可以喺 log、job 稽核或者結果檔出現。
  const [audits] = await h.db.query("SELECT detail, reason, target_label FROM supplier_audit_logs WHERE target_type = 'import' AND target_id IN (?, ?)",
    [id, other.id]);
  const scanned = { logs: allLogText(), audit: JSON.stringify(audits), result: result.bytes.toString("utf8") };
  // 個掃描要有嘢掃先算數：log 唔係空，marker 亦真係入咗系統（喺 Supplier 備註）。
  assert.ok(scanned.logs.includes(`"jobId":${id}`), "the logs that are scanned mention this job");
  assert.equal((await supplierByCode(`E1-${tag}`)).notes, marker, "the marker reached the Supplier, so its absence elsewhere means something");
  for (const [where, text] of Object.entries(scanned)) {
    for (const secret of [marker, h.worker.preparedRoot, BANK_VALUE]) assert.ok(!text.includes(secret), `${where} must not contain ${secret}`);
  }
  const [[rowWithMarker]] = await h.db.query("SELECT COUNT(*) AS n FROM supplier_import_rows WHERE job_id = ? AND JSON_SEARCH(normalized_payload, 'one', ?) IS NOT NULL",
    [other.id, marker]);
  assert.equal(Number(rowWithMarker.n), 0, "a cancelled job keeps no CSV content");
});

integrationTest("FR-077: re-uploading identical bytes with a new key and confirming never creates a second Supplier", async () => {
  const owner = await makeUser("same-file", ["supplier.mgmt"], { withPassword: true });
  const supplierCode = `REPLAY-${randomUUID().slice(0, 8).toUpperCase()}`;
  const content = csv([{ supplierCode, supplierName: supplierCode, defaultCurrencyCode: "HKD",
    contactName: "Replay Fixture", contactPurpose: "orders" }]);

  const first = await httpUpload(owner, content);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal((await precheck(first.job.id)).status, "ready");
  const confirm = async (id) => confirmJob(owner, id, { version: Number((await job(id)).version), activationMode: "draft" });
  const confirmed = await confirm(first.job.id);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const firstRun = await execute(first.job.id);
  assert.deepEqual([firstRun.status, firstRun.applied], ["completed", 1]);
  const original = await supplierByCode(supplierCode);
  assert.ok(original);
  const supplierState = () => h.db.query(
    `SELECT id, version,
       (SELECT COUNT(*) FROM supplier_contacts WHERE supplier_id = suppliers.id) AS contacts,
       (SELECT COUNT(*) FROM supplier_audit_logs WHERE supplier_id = suppliers.id) AS audits
     FROM suppliers WHERE supplier_code_key = ? ORDER BY id`, [supplierCode.toLowerCase()]);
  const [before] = await supplierState();
  assert.deepEqual(before.map((entry) => [Number(entry.id), Number(entry.version), Number(entry.contacts)]), [[Number(original.id), 1, 1]]);

  const second = await httpUpload(owner, content);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.notEqual(second.job.id, first.job.id);
  assert.equal((await precheck(second.job.id)).status, "ready_with_errors");
  const repeated = await confirm(second.job.id);
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  const secondRun = await execute(second.job.id);
  assert.deepEqual([secondRun.status, secondRun.applied], ["completed_with_errors", 0]);
  assert.deepEqual(await rowOutcomes(second.job.id), [[1, "skipped", "SUPPLIER_CODE_TAKEN"]]);
  assert.deepEqual((await supplierState())[0], before);
});
