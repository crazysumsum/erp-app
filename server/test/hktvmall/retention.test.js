import assert from "node:assert/strict";
import test from "node:test";
import { HktvmallJob } from "../../src/services/hktvmall/HktvmallJob.js";

test("HKTVmall purge drains full pages before changing tables and respects cancellation", async () => {
  const now = Date.UTC(2026, 11, 1),
    day = 86400000;
  const seen = [];
  const signal = new AbortController().signal;
  const job = new HktvmallJob();
  job.time = { nowMs: () => now };
  job.database = {
    async execute(sql, [cutoff], options) {
      assert.equal(options.signal, signal);
      assert.match(sql, / ORDER BY (called_at|fetched_at|created_at),id LIMIT 250$/);
      seen.push([sql.split(" ")[2], (now - cutoff) / day]);
      return [{ affectedRows: seen.length === 1 ? 250 : 0 }];
    }
  };
  await job.purge(signal);
  assert.deepEqual(seen, [
    ["hktvmall_api_logs", 14],
    ["hktvmall_api_logs", 14],
    ["hktvmall_order_raw", 14],
    ["hktvmall_waybills", 14],
    ["hktvmall_job_runs", 90]
  ]);
  await assert.rejects(job.purge(AbortSignal.abort()), { name: "AbortError" });
  assert.equal(seen.length, 5);
});
