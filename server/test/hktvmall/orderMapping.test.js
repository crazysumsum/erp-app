import assert from "node:assert/strict";
import test from "node:test";
import { pullWindow } from "../../src/modules/hktvmall/orderSchedule.js";
import { hktvmallConfig } from "../../config/hktvmall.js";
import { hongKongTime, platformTime, mergeEntries } from "../../src/modules/hktvmall/orderMapping.js";
import { advanceOrder } from "../../src/modules/hktvmall/orderIntake.js";

test("HKTVmall preserves Hong Kong dates and combines discounted lines using exact decimal rounding", () => {
  assert.equal(hongKongTime(Date.UTC(2026, 11, 31, 16)), "2027-01-01 00:00:00");
  assert.equal(platformTime("2026-12-01 01:02:03.0"), Date.UTC(2026, 10, 30, 17, 2, 3));
  for (const invalid of ["2026-02-29 01:02:03", "2026-12-01", "bad", null]) assert.equal(platformTime(invalid), null);
  const entry = { skuId: "H8888881_S_A", quantity: "2", totalPrice: "0.01" };
  const result = mergeEntries([entry, { ...entry, quantity: "1", totalPrice: "0.01" }]);
  assert.deepEqual(result, { total: "0.0200", lines: [{ entry, quantity: "3", unitSellingPrice: "0.0067" }] });
  assert.equal(mergeEntries([{ ...entry, quantity: "8" }]).lines[0].unitSellingPrice, "0.0013");
  for (const item of [
    { quantity: "0" },
    { quantity: "1.1" },
    { totalPrice: "-1" },
    { skuId: "" },
    { totalPrice: "0.00001" }
  ])
    assert.throws(() => mergeEntries([{ ...entry, ...item }]));
});

test("HKTVmall retains the attempt and original identity for technical retries and inaccessible results", async () => {
  const saved = [],
    keys = [];
  const order = {
    id: 5,
    status: "DETAIL_FETCHED",
    attempt_no: 2,
    sub_order_number: "H261112000001-H8888881",
    platform_order_at: 1234567890
  };
  const store = { id: 7, version: 1 };
  const entry = { skuId: "H8888881_S_1", quantity: "1", totalPrice: "5" };
  const worker = {
    time: { nowMs: () => 1234567890 },
    database: {
      async query() {
        return [
          [{ payload: { consignmentEntries: [entry] }, warehouse_code: "MAIN", term: "NET30", version: 1, is_enabled: 1 }]
        ];
      },
      async execute(sql, args) {
        saved.push(args);
      }
    },
    items: {
      async ensureHktvmallSku() {
        return { skuCode: entry.skuId, salesUomCode: "EA" };
      }
    },
    sales: {
      contextFor: (serviceId) => ({ code: "HKTVMALL", serviceId }),
      async submit(input) {
        assert.equal(input.order.paymentTermCode, "NET30");
        assert.equal(input.channelIdentity.serviceId, "hktvmall:7");
        keys.push(input.idempotencyKey);
        return { outcome: "TECHNICAL_RETRY" };
      },
      async getResult() {
        return null;
      }
    }
  };
  const invoke = () => advanceOrder(worker, store, order, new AbortController().signal);
  await invoke();
  await invoke();
  assert.deepEqual(keys, Array(2).fill("hktvmall:H261112000001-H8888881:2"));
  assert.equal(saved[0][0], "DETAIL_FETCHED");
  assert.equal(saved[0][1], "TECHNICAL_RETRY");
  worker.items.ensureHktvmallSku = () => {
    throw new Error("never expose this message");
  };
  await invoke();
  assert.equal(saved[2][1], "TECHNICAL_RETRY");
  assert.ok(!JSON.stringify(saved).includes("never expose"));
  order.status = "SUBMITTED";
  await invoke();
  assert.equal(saved[3][0], "SUBMITTED");
  assert.equal(saved[3][1], "RESULT_UNAVAILABLE");
});

test("HKTVmall automatic scheduling requires exact opt-in and bounds catch-up to the lookup horizon", () => {
  for (const flag of [undefined, "1", "TRUE", "true ", "", "false", "true"]) {
    assert.equal(hktvmallConfig({ HKTVMALL_AUTO_PULL_ENABLED: flag }).autoPullEnabled, flag === "true");
  }
  const minute = 60000,
    day = 1440 * minute,
    now = Date.UTC(2026, 11, 29);
  assert.deepEqual(pullWindow(now, null), { from: now - 180 * minute, to: now, clipped: false });
  assert.equal(pullWindow(now, now - minute).from, now - 180 * minute);
  assert.equal(pullWindow(now, now - 200 * minute).from, now - 210 * minute);
  assert.deepEqual(pullWindow(now, now - 100 * day), { from: now - 90 * day, to: now - 89 * day, clipped: true });
});
