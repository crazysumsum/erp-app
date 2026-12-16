import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { SalesImportMetrics, reportCompletion, reportPrecheck, reportRetries } from "../../../src/modules/sales/salesImportMetrics.js";
import { migrationFixture } from "../phase1/fixtures.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

function recorder() {
  const events = [];
  const write = level => (event, message, fields) => events.push({ level, event, fields });
  return { events, info: write("info"), error: write("error") };
}

test("Sales import queue samples at most once per minute and alerts only past ten minutes", async () => {
  const logger = recorder(), signal = new AbortController().signal;
  let now = 600001, polls = 0;
  const metrics = new SalesImportMetrics({ query(sql, params, options) {
    polls++;
    assert.equal(options.signal, signal);
    return [[{ depth: "2", oldest: "1", standard_oldest: null }]];
  } }, { nowMs: () => now }, logger);
  await metrics.sample(signal);
  now += 59999;
  await metrics.sample(signal);
  assert.equal(polls, 1);
  assert.deepEqual(logger.events, [{ level: "info", event: "sales.import_queue", fields: { depth: 2, oldestAgeMs: 600000 } }]);
  now++;
  await metrics.sample(signal);
  assert.equal(polls, 2);
  assert.deepEqual(logger.events.at(-1), { level: "error", event: "sales.import_queue_overdue", fields: { depth: 2, oldestAgeMs: 660000 } });
});

test("Sales import standard batch deadline also covers finalization with no queued orders", async () => {
  const logger = recorder(), signal = new AbortController().signal;
  let now = 1800001;
  const metrics = new SalesImportMetrics({ query: () => [[{ depth: 0, oldest: null, standard_oldest: 1 }]] },
    { nowMs: () => now }, logger);
  await metrics.sample(signal);
  now += 60000;
  await metrics.sample(signal);
  assert.deepEqual(logger.events.filter(e => e.level === "error"), [
    { level: "error", event: "sales.import_batch_overdue", fields: { phase: "active", durationMs: 1860000 } }
  ]);
});

test("Sales import observation failure is safe, throttled and distinct from an empty queue", async () => {
  const logger = recorder(), controller = new AbortController();
  let now = 100000, calls = 0;
  const metrics = new SalesImportMetrics({ query() { calls++; throw new Error("synthetic sensitive query"); } },
    { nowMs: () => now }, logger);
  await metrics.sample(controller.signal);
  await metrics.sample(controller.signal);
  controller.abort();
  now += 60000;
  await metrics.sample(controller.signal);
  assert.equal(calls, 1);
  assert.deepEqual(logger.events, [{ level: "error", event: "sales.import_metrics_unavailable", fields: {} }]);
});

test("Sales import precheck and retry metrics expose only totals and exclude first attempts", async () => {
  const logger = recorder();
  await reportPrecheck(logger, { valid_count: "1", invalid_count: "2", duplicate_count: "3", customer: "private" });
  await reportRetries(logger, [{ attempt_count: 0 }]);
  await reportRetries(logger, [{ attempt_count: 0 }, { attempt_count: 2, id: 42 }]);
  assert.deepEqual(logger.events, [
    { level: "info", event: "sales.import_prechecked", fields: { valid: 1, invalid: 2, duplicate: 3 } },
    { level: "info", event: "sales.import_retries", fields: { retries: 1 } }
  ]);
  await reportPrecheck({ info() { throw new Error("logger down"); } }, {});
});

test("Sales import completion checks the standard deadline even between samples using counters alone", async () => {
  const logger = recorder();
  const counts = { source_count: 10000, success_count: 9997, failed_count: 1, invalid_count: 1, duplicate_count: 1, sku: "private" };
  await reportCompletion(logger, { ...counts, source_count: 9999, success_count: 9996 }, 1800001);
  await reportCompletion(logger, counts, 1800000);
  await reportCompletion(logger, counts, 1800001);
  assert.equal(logger.events.length, 4);
  assert.deepEqual(logger.events[2], { level: "info", event: "sales.import_completed",
    fields: { accepted: 10000, succeeded: 9997, failed: 1, invalid: 1, duplicate: 1, durationMs: 1800001 } });
  assert.deepEqual(logger.events[3], { level: "error", event: "sales.import_batch_overdue",
    fields: { phase: "completed", durationMs: 1800001 } });
});

integrationTest("Sales import native queue counts only pending CSV sources from confirmation time", async t => {
  const f = await migrationFixture(t, []);
  const logger = recorder();
  const job = await f.insert("sales_import_jobs", {
    batch_number: randomUUID().slice(0, 25), template_version: "1.0", original_file_name: "synthetic.csv",
    file_sha256: randomBytes(32), file_size_bytes: 1, status: "PROCESSING", source_order_count: 3,
    created_at: f.now - 900000, updated_at: f.now, confirmed_at: f.now - 5000
  });
  for (const status of ["QUEUED", "PROCESSING", "FAILED"]) {
    await f.insert("sales_intake_orders", {
      import_job_id: job, source_type: "CSV", source_order_key: status, source_order_key_hash: randomBytes(32),
      channel_code: "SYNTHETIC", external_order_id: randomUUID(), external_order_id_hash: randomBytes(32),
      schema_version: "1.0", payload_hash: "a".repeat(64), first_row_no: 1, last_row_no: 1, line_count: 1,
      processing_event_id: randomUUID(), status, created_at: f.now - 900000, updated_at: f.now
    });
  }
  let now = f.now;
  const metrics = new SalesImportMetrics(f.db, { nowMs: () => now }, logger);
  const signal = new AbortController().signal;
  await metrics.sample(signal);
  assert.deepEqual(logger.events[0].fields, { depth: 2, oldestAgeMs: 5000 });
  await f.db.execute("UPDATE sales_import_jobs SET status='READY',confirmed_at=NULL WHERE id=?", [job]);
  now += 60000;
  await metrics.sample(signal);
  assert.deepEqual(logger.events[1].fields, { depth: 0, oldestAgeMs: 0 });
});
