import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FulfillmentInquiryService } from "../../src/modules/fulfillment/FulfillmentInquiryService.js";
import { p1Fixture, startP1Http } from "../fulfillment/p1Fixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

nativeTest("Fulfillment detail suggests tracking only for external orders in the original read transaction", async t => {
  const f = await p1Fixture(t);
  const created = await f.create(f.body());
  const calls = [];
  const inquiry = new FulfillmentInquiryService({
    database: f.database,
    lookupTrackingNumber: async (tx, salesOrderId) => {
      calls.push({ sameTransaction: tx === f.database.context.get().databaseTransaction, salesOrderId });
      return "000123-SYN";
    }
  });
  const read = () => f.execute(() => inquiry.detail(created.outcome.id));
  assert.equal((await read()).salesOrder.suggestedTrackingNumber, null);
  assert.deepEqual(calls, []);
  await f.db.execute("UPDATE sales_orders SET external_order_id_snapshot=? WHERE id=?", ["SYN-001", f.s.orderId]);
  const detail = await read();
  assert.equal(detail.salesOrder.suggestedTrackingNumber, "000123-SYN");
  assert.deepEqual(calls, [{ sameTransaction: true, salesOrderId: String(f.s.orderId) }]);
});

nativeTest("Fulfillment detail keeps the order and logs a safe warning if tracking lookup fails", async t => {
  const f = await p1Fixture(t);
  const created = await f.create(f.body());
  await f.db.execute("UPDATE sales_orders SET external_order_id_snapshot=? WHERE id=?", ["SYN-002", f.s.orderId]);
  const warnings = [];
  const inquiry = new FulfillmentInquiryService({
    database: f.database,
    lookupTrackingNumber: async () => { throw new Error("private-provider-diagnostic"); },
    logger: { warn: (...args) => warnings.push(args) }
  });
  const detail = await f.execute(() => inquiry.detail(created.outcome.id));
  assert.equal(detail.fulfillment.id, created.outcome.id);
  assert.equal(detail.salesOrder.externalOrderId, "SYN-002");
  assert.equal(detail.salesOrder.suggestedTrackingNumber, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], "fulfillment.tracking_lookup_failed");
  assert.doesNotMatch(JSON.stringify(warnings), /private-provider-diagnostic|SYN-002/u);
});

nativeTest("Fulfillment GET resolves tracking through the registered handler only when the Sales order is linked", async t => {
  const f = await p1Fixture(t);
  const created = await f.create(f.body());
  const externalOrderId = "H261229010001-H8888881";
  await f.db.execute("UPDATE sales_orders SET external_order_id_snapshot=? WHERE id=?", [externalOrderId, f.s.orderId]);
  const request = await startP1Http(t, f);
  const read = async () => {
    const response = await request("GET", `/api/v1/fulfillments/${created.outcome.id}`);
    assert.equal(response.status, 200);
    return response.body.data.salesOrder.suggestedTrackingNumber;
  };
  assert.equal(await read(), null);

  const { insert, customerId, warehouseId, uomId, orderId, now } = f.s;
  const storeId = await insert("hktvmall_stores", {
    store_code: "SYN", store_name: "Synthetic store", customer_id: customerId, warehouse_id: warehouseId,
    auto_sku_category_id: 1, auto_sku_uom_id: uomId, crypto_context: randomUUID(), created_at: now, updated_at: now
  });
  const tracking = "000123-SYN".padEnd(32, "X");
  await insert("hktvmall_orders", {
    store_id: storeId, sub_order_number: externalOrderId, sales_order_id: orderId, tracking_id: tracking,
    status: "ORDER_CREATED", first_fetched_at: now, created_at: now, updated_at: now
  });
  assert.equal(await read(), tracking);
});
