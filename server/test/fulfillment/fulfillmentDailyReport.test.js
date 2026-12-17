import assert from "node:assert/strict";
import test from "node:test";
import { dailyReport } from "../../scripts/fulfillmentDailyReport.js";

const at = Date.parse("2026-12-31T16:00:00Z");
const config = { queryTimeoutMs: 8000, transactionTimeoutMs: 20000 };

function database({ difference = false, recovery = [], failure = false } = {}) {
  const pages = [];
  return {
    pages,
    async query({ sql, timeout }, params) {
      assert.ok(timeout > 0 && timeout <= config.queryTimeoutMs);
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
