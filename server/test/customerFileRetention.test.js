import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { previewCustomerFileRetention, previewMonthlyRetentionBatch } from "../src/services/customerImport/CustomerFileRetention.js";

const day = 86_400_000;
const nowMs = 1_800_000_000_000;
const completed = nowMs - 400 * day;
const imported = {
  id: 1, status: "completed", completed_at: completed, files_purged_at: null, lease_owner: "", lease_until: null,
  source_storage_status: "active", result_storage_status: "active", result_stored_name: "private", result_sha256: "hash"
};
const exported = { id: 2, status: "completed", result_storage_status: "active", result_sha256: "hash", completed_at: completed, expires_at: nowMs };

// Exercise the SELECT against synthetic rows without a persistent schema or a live database.
async function preview(imports, exports, resultRetentionDays = 400) {
  const db = new DatabaseSync(":memory:");
  try {
    const database = {
      async query(sql, params) {
        assert.match(sql, /^SELECT\b/iu);
        const data = [];
        function fixture(name, base, rows) {
          const columns = Object.keys(base);
          const values = rows.map(row => {
            const record = { ...base, ...row, id: BigInt(row.id ?? base.id) };
            data.push(...columns.map(key => record[key]));
            return "(" + columns.map(() => "?").join(",") + ")";
          });
          return `${name}(${columns.join(",")}) AS (VALUES ${values.join(",")})`;
        }
        const source = fixture("customer_import_jobs", imported, imports);
        const result = fixture("customer_export_jobs", exported, exports);
        return [db.prepare(`WITH ${source}, ${result} ${sql}`).all(...data, ...params)];
      }
    };
    return await previewCustomerFileRetention({ database, nowMs, resultRetentionDays });
  } finally {
    db.close();
  }
}

test("Customer retention includes active import files at the configured deadline, not a millisecond before", async () => {
  const files = await preview([{}, { id: 3, completed_at: completed + 1 },
    { id: 4, status: "cancelled", result_storage_status: null }], [{ expires_at: null }]);
  assert.deepEqual(files, [
    { jobId: "1", kind: "import-source", expiresAt: nowMs },
    { jobId: "1", kind: "import-result", expiresAt: nowMs },
    { jobId: "4", kind: "import-source", expiresAt: nowMs }
  ]);
});

test("Customer retention excludes unfinished, leased, purged and unavailable import files", async () => {
  assert.deepEqual(await preview([
    { status: "running" }, { completed_at: null }, { lease_until: nowMs + 1 }, { lease_owner: "worker" },
    { files_purged_at: nowMs }, { source_storage_status: "purged", result_storage_status: "storage_error" }
  ], [{ status: "processing" }]), []);
});

test("Customer retention lists expired exports as retained with only job ID, kind and time", async () => {
  const files = await preview([{ status: "ready" }], [
    {}, { expires_at: nowMs + 1 }, { result_storage_status: "purged" }, { result_sha256: null }
  ]);
  assert.deepEqual(files, [{ jobId: "2", kind: "export-retained", expiresAt: nowMs }]);
});

test("Customer retention enforces 365 days for both imports and exports even with an early expiry", async () => {
  const boundary = nowMs - 365 * day;
  const rows = [{ completed_at: boundary }, { id: 3, completed_at: boundary + 1 }, { id: 4, completed_at: null }];
  assert.deepEqual(await preview(rows, rows.map(row => ({ ...row, expires_at: nowMs - day })), 30), [
    { jobId: "1", kind: "import-source", expiresAt: nowMs },
    { jobId: "1", kind: "import-result", expiresAt: nowMs },
    { jobId: "2", kind: "export-retained", expiresAt: nowMs }
  ]);
});

test("Monthly Customer review binds only ordered metadata and the Hong Kong month, never a delete grant", async () => {
  const row = { jobId: "7", hasSource: 1, expiresAt: nowMs, storedName: "private" };
  const database = { async query(sql) { assert.match(sql, /^SELECT\b/iu); return [[row]]; } };
  const run = date => previewMonthlyRetentionBatch({ database, resultRetentionDays: 365, nowMs: Date.parse(date) });
  const first = await run("2027-03-31T15:59:59.999Z");
  assert.deepEqual(first, {
    mode: "preview-only", reviewMonth: "2027-03", sha256: first.sha256,
    files: [{ jobId: "7", kind: "import-source", expiresAt: nowMs }]
  });
  assert.match(first.sha256, /^[a-f0-9]{64}$/u);
  const next = await run("2027-03-31T16:00:00Z");
  assert.equal(next.reviewMonth, "2027-04");
  assert.notEqual(next.sha256, first.sha256);
  assert.equal((await run("2027-04-01T10:00:00Z")).sha256, next.sha256);
  row.hasResult = 1;
  assert.notEqual((await run("2027-04-01T10:00:00Z")).sha256, next.sha256);
});
