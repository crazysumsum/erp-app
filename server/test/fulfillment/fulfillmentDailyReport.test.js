import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import test from "node:test";
import { dailyReport, exitCodeFor, runDailyReport } from "../../scripts/fulfillmentDailyReport.js";

const at = Date.parse("2026-12-31T16:00:00Z");
const config = { queryTimeoutMs: 8000, transactionTimeoutMs: 20000 };

function database({ difference = false, recovery = [], failure = false, limit = config.queryTimeoutMs } = {}) {
  const pages = [];
  return {
    pages,
    async query({ sql, timeout }, params) {
      assert.ok(timeout > 0 && timeout <= limit);
      if (sql.includes("GROUP BY code")) {
        if (failure) throw new Error("synthetic private exception");
        return [recovery];
      }
      if (params.length === 4) {
        pages.push(params);
        return [difference && pages.length === 1 ? [{ document_id: "99" }] : []];
      }
      if (params.length === 1) return [[{ batch_total: 1, shipment_id: "private-id", expected_qty: 123 }]];
      return [[]];
    }
  };
}

test("Daily report checks the previous Hong Kong day across New Year and keeps empty totals", async () => {
  const db = database();
  const result = await dailyReport(db, config, at);
  const page = [Date.parse("2026-12-30T16:00:00Z"), at, "0", 100];
  assert.deepEqual(db.pages, [page, page]);
  assert.equal(exitCodeFor(result.status), 0);
  assert.deepEqual(result, {
    version: 1, day: "2026-12-31", startedAt: at, status: "CLEAR",
    shipments: 0, movements: 0, differences: 0, recovery: {}
  });
});

test("Daily report flags either check and never emits document examples or unknown codes", async () => {
  const result = await dailyReport(database({ difference: true }), config, at);
  assert.deepEqual(result, {
    version: 1, day: "2026-12-31", startedAt: at, status: "DIFFERENCES",
    shipments: 1, movements: 0, differences: 1, recovery: {}
  });
  assert.equal(exitCodeFor(result.status), 2);
  const recovery = [{ code: "MISSING_EVENT", total: "2" }];
  const mismatched = await dailyReport(database({ recovery }), config, at);
  assert.equal(mismatched.status, "DIFFERENCES");
  assert.deepEqual(mismatched.recovery, { MISSING_EVENT: 2 });
  for (const row of [{ code: "unexpected", total: 1 }, { code: "MISSING_EVENT", total: null }]) {
    await assert.rejects(dailyReport(database({ recovery: [row] }), config, at));
  }
});

test("Daily report does not return partial totals if the second read fails", async () => {
  await assert.rejects(dailyReport(database({ difference: true, failure: true }), config, at),
    /synthetic private exception/u);
});

function environment(t) {
  const dir = mkdtempSync(join(tmpdir(), "daily-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    APP_TIME_ZONE: "Asia/Hong_Kong", DB_HOST: "192.0.2.1", DB_NAME: "synthetic",
    RECON_DB_USER: "test_reader", DB_SSL_ENABLED: "true", DB_SSL_CA: "synthetic-ca",
    DB_SSL_REJECT_UNAUTHORIZED: "true", CREDENTIALS_DIRECTORY: dir
  };
}

test("Daily report refuses missing, exposed or malformed credentials and transport overrides before connecting", async t => {
  const env = environment(t);
  const file = join(env.CREDENTIALS_DIRECTORY, "reconciliation-password");
  let connects = 0;
  const refused = async (values = {}, args = []) => {
    const report = await runDailyReport({ ...env, ...values }, args, () => { connects++; });
    assert.equal(report.status, "INCOMPLETE");
    assert.equal(connects, 0);
  };
  await refused();
  for (const value of ["", "a".repeat(1025), "a\n", "b\r", "c\0", Buffer.of(255), "private"]) {
    writeFileSync(file, value, { mode: 0o600 });
    if (value === "private") chmodSync(file, 0o644);
    await refused();
  }
  chmodSync(file, 0o600);
  for (const override of [{ DB_USER: "other" }, { DB_PASSWORD: "synthetic" }, { DB_SOCKET_PATH: "/tmp/a" },
    { RECON_DB_USER: "" }, { DB_HOST: "" }, { DB_NAME: "" }, { DB_SSL_ENABLED: "false" },
    { DB_SSL_CA: "" }, { DB_SSL_REJECT_UNAUTHORIZED: "false" }, { APP_TIME_ZONE: "UTC" }]) {
    await refused(override);
  }
  await refused({}, ["2026-01-01"]);
  rmSync(file);
  writeFileSync(join(env.CREDENTIALS_DIRECTORY, "other"), "private", { mode: 0o600 });
  symlinkSync("other", file);
  await refused();
});

test("Daily report uses only the job credential over TLS and discards a failed connection", async t => {
  const env = environment(t);
  writeFileSync(join(env.CREDENTIALS_DIRECTORY, "reconciliation-password"), " synthetic ", { mode: 0o600 });
  let options, ended = false, destroyed = false;
  const db = { ...database({ difference: true, limit: 20000 }), end() { ended = true; }, destroy() { destroyed = true; } };
  const report = await runDailyReport(env, [], async value => { options = value; return db; });
  assert.equal(report.status, "DIFFERENCES");
  assert.equal(options.password, " synthetic ");
  assert.equal(options.user, env.RECON_DB_USER);
  assert.deepEqual(options.ssl, { ca: env.DB_SSL_CA, rejectUnauthorized: true });
  assert.equal(ended, true);
  assert.equal(destroyed, false);
  const failure = await runDailyReport(env, [], async () => ({ ...db, ...database({ failure: true, limit: 20000 }) }));
  assert.equal(destroyed, true);
  assert.equal(failure.status, "INCOMPLETE");
  assert.equal(exitCodeFor(failure.status), 1);
  assert.deepEqual(Object.keys(failure).sort(), ["day", "startedAt", "status", "version"]);
});

test("Daily report CLI emits one sanitized incomplete record and exits 1 on credential failure", async t => {
  const script = fileURLToPath(new URL("../../scripts/fulfillmentDailyReport.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script], { env: environment(t) }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr, "");
    const report = JSON.parse(error.stdout);
    assert.match(report.day, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok(Number.isSafeInteger(report.startedAt));
    assert.deepEqual(report, { version: 1, day: report.day, startedAt: report.startedAt, status: "INCOMPLETE" });
    return true;
  });
});
