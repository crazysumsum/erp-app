import assert from "node:assert/strict";
import test from "node:test";
import { shipmentDraftFixture } from "../fulfillment/p1CancellationFixture.js";
import { startP1Http } from "../fulfillment/p1Fixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

nativeTest("Fulfillment and shipment views retain the exact Sales external order ID alongside the ERP number", async t => {
  const f = await shipmentDraftFixture(t);
  const externalOrderId = "0007-合成<&>-".padEnd(190, "X");
  await f.db.execute("UPDATE sales_orders SET external_order_id_snapshot=? WHERE id=?", [externalOrderId, f.s.orderId]);
  const draft = await f.create(f.body());
  const request = await startP1Http(t, f);
  const work = `/api/v1/fulfillments/${f.created.outcome.id}`;
  const shipments = "/api/v1/shipments";
  async function read(path) {
    const denied = await request("GET", path, undefined, { auth: "denied" });
    assert.equal(denied.status, 403);
    assert.ok(!JSON.stringify(denied.body).includes(externalOrderId));
    const result = await request("GET", path);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.data;
  }

  const detail = await read(work);
  const pick = await read(work + "/pick-list");
  const list = await read(shipments + "?salesOrderId=" + f.s.orderId);
  const { shipment } = await read(shipments + "/" + draft.outcome.id);
  assert.deepEqual(list.items.map(item => item.id), [draft.outcome.id]);
  assert.equal(detail.fulfillment.salesOrderNumber, f.before.order.sales_order_number);
  assert.equal(detail.salesOrder.externalOrderId, externalOrderId);
  for (const row of [pick, list.items[0], shipment]) {
    assert.deepEqual(row.salesOrder, {
      id: String(f.s.orderId), number: f.before.order.sales_order_number, externalOrderId
    });
  }
});
