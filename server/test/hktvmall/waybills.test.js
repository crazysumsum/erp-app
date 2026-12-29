import assert from "node:assert/strict";
import test from "node:test";
import { pullWaybills } from "../../src/modules/hktvmall/waybills.js";

test("HKTVmall stops an automatic waybill page normally at the call limit", async () => {
  const page = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, sub_order_number: "TEST-" + i, tracking_id: "T" + i }));
  const pull = {
    run: { id: 1, trigger_type: "AUTO", job_type: "WAYBILL_PULL", created_at: Date.now() },
    store: { id: 1 },
    calls: 199,
    found: 0,
    failed: 0,
    database: {
      async query(sql, [, after]) {
        assert.equal(after, 0);
        return [page];
      },
      execute: async () => {}
    },
    async request(api, body) {
      assert.equal(api, "PRINT_WAYBILL");
      assert.equal(body.waybill, "T0");
      this.calls++;
      return { outcome: "SUCCESS" };
    }
  };
  await pullWaybills(pull);
  assert.equal(pull.calls, 200);
  assert.equal(pull.found, 1);
  assert.equal(pull.succeeded, 1);
  assert.equal(pull.failed, 0);
});
