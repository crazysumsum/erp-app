import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FulfillmentQueueService } from "../../src/modules/fulfillment/FulfillmentQueueService.js";
import { p1Fixture, startP1Http } from "../fulfillment/p1Fixture.js";
import { cancellationFacts, cancellationFixture, shipmentDraftFixture, shipmentDraftFacts } from "../fulfillment/p1CancellationFixture.js";
import { seedAdditionalConfirmedSalesOrder } from "../sales/phase4/salesFulfillmentFixtures.js";
import { facts, reversalFixture, startReversal } from "../fulfillment/shipmentReversalFixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

nativeTest("B6 FR-001/002 view-only Queue reports partial shipment, active work and backorder", async t => {
  const f = await reversalFixture(t);
  const order = f.before.order, updatedAt = f.time.nowMs() + 1;
  await f.db.execute("UPDATE sales_order_lines SET ordered_quantity=6,ordered_base_quantity=6,line_amount=6,backordered_base_quantity=1 WHERE id=?", [f.s.lineId]);
  await f.db.execute("UPDATE sales_orders SET total_amount=6,has_backorder=1,backorder_line_count=1,requested_delivery_date='2023-11-17',updated_at=? WHERE id=?", [updatedAt, f.s.orderId]);
  const [[{ version }]] = await f.db.query("SELECT version FROM sales_orders WHERE id=?", [f.s.orderId]);
  await f.execute(() => f.fulfillments.create({
    eventId: randomUUID(), salesOrderId: f.s.orderId, salesOrderVersion: Number(version),
    lines: [{ salesOrderLineId: f.s.lineId, plannedBaseQuantity: "1" }]
  }));
  await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name<>'fulfillment.view'", [f.roleId]);
  f.claims.permissions = ["fulfillment.view"];
  const { items } = await f.execute(() => new FulfillmentQueueService({ database: f.database }).list({}));
  assert.equal(items.length, 1);
  const [{ lines, ...header }] = items;
  assert.deepEqual(header, {
    id: String(f.s.orderId), salesOrderNumber: order.sales_order_number, salesOrderStatus: "PARTIALLY_FULFILLED", version: Number(version),
    customerId: String(f.s.customerId), customerCode: order.customer_code_snapshot, customerName: order.customer_name_snapshot,
    warehouseId: String(f.s.warehouseId), warehouseCode: order.warehouse_code_snapshot, warehouseName: order.warehouse_name_snapshot,
    orderDate: "2023-11-14", requestedDeliveryDate: "2023-11-17", updatedAt, hasBackorder: true, hasActiveWork: true
  });
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.deepEqual([line.orderedBaseQuantity, line.reservedOutstandingBaseQuantity, line.activeClaimedBaseQuantity,
    line.fulfillableBaseQuantity, line.backorderedBaseQuantity, line.fulfilledBaseQuantity], ["6", "2", "1", "1", "1", "3"]);
});

nativeTest("B6 FR-004 direct Create rejects unavailable SO states and pure backorder", async t => {
  const f = await p1Fixture(t);
  for (const status of ["CANCELLED", "CLOSED", "COMPLETED", "CONFIRMING", "CONFIRMED"]) {
    await f.db.execute("UPDATE sales_orders SET status=? WHERE id=?", [status, f.s.orderId]);
    if (status === "CONFIRMED") {
      await f.db.execute("DELETE FROM sales_order_line_reservations WHERE id=?", [f.mappingId]);
      await f.db.execute("UPDATE sales_order_lines SET reserved_outstanding_base_quantity=0,backordered_base_quantity=1 WHERE id=?", [f.s.lineId]);
      await f.db.execute("UPDATE sales_orders SET has_backorder=1,backorder_line_count=1 WHERE id=?", [f.s.orderId]);
    }
    const before = await cancellationFacts(f);
    await assert.rejects(() => f.create(f.body()), { code: "SALES_FULFILLMENT_CONTRACT_MISMATCH" }, status);
    assert.deepEqual(await cancellationFacts(f), before, status);
  }
});

for (const [state, picked] of [["PICKING", null], ["PICKED", "5"]]) {
  nativeTest("B6 FR-031/063 SEC-012 cancellation reason and retained history from " + state, async t => {
    const f = await cancellationFixture(t, { picked });
    const request = await startP1Http(t, f);
    const id = f.created.outcome.id, path = "/api/v1/fulfillments/" + id + "/cancel";
    const before = await cancellationFacts(f);
    assert.equal(before.fulfillments[0].status, state);
    for (const reason of [undefined, "", "   "]) {
      const response = await request("POST", path, { ...f.body(), reason });
      assert.equal(response.status, 400, JSON.stringify(response.body));
      assert.deepEqual(await cancellationFacts(f), before);
    }
    const command = f.body();
    const response = await request("POST", path, command);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const after = await cancellationFacts(f);
    const audit = after.fulfillment_audit_logs.find(row => row.event_id === command.eventId && row.action === "CANCEL");
    const operation = after.fulfillment_operation_requests.find(row => row.event_id === command.eventId);
    const [root] = after.fulfillments;
    assert.equal(root.cancel_reason, command.reason);
    assert.equal(root.status, "CANCELLED");
    assert.equal(String(audit.target_id), id);
    assert.equal(Number(audit.actor_user_id), f.userId);
    assert.equal(Number(audit.occurred_at), Number(root.cancelled_at));
    assert.ok(Number(audit.occurred_at) > 0 && audit.correlation_id);
    assert.equal(audit.correlation_id, operation.correlation_id);
    assert.equal(operation.status, "SUCCEEDED");
    assert.equal(Number(after.inventory_stock_balances[0].allocated_quantity), 0);
    assert.equal(Number(after.fulfillment_line_reservation_claims[0].active_claimed_quantity), 0);
    if (state === "PICKED") {
      assert.deepEqual(after.shipments, []);
      const replacement = await f.execute(() => f.fulfillments.create({
        eventId: randomUUID(), salesOrderId: f.s.orderId, salesOrderVersion: 1,
        lines: [{ salesOrderLineId: f.s.lineId, plannedBaseQuantity: "5" }]
      }));
      assert.notEqual(replacement.outcome.id, id);
      assert.equal(replacement.outcome.status, "DRAFT");
      const rebuilt = await cancellationFacts(f);
      assert.equal(Number(rebuilt.fulfillment_line_reservation_claims.find(row => String(row.fulfillment_id) === replacement.outcome.id).active_claimed_quantity), 5);
      for (const table of ["fulfillment_lines", "fulfillment_allocations", "fulfillment_line_reservation_claims", "fulfillment_status_history"]) {
        assert.deepEqual(rebuilt[table].filter(row => String(row.fulfillment_id) === id), after[table], table);
      }
    }
  });
}

for (const table of ["shipments", "fulfillments"]) {
  nativeTest("B6 FR-070 Reversal rejects defensive mirror for " + table, async t => {
    const f = await reversalFixture(t, { archives: true });
    const batch = await f.s.insert("sales_archive_batches", {
      batch_number: "B6-MIRROR", period_key: "202610", cutoff_at: f.s.now, status: "RUNNING", started_at: f.s.now, updated_at: f.s.now
    });
    const before = await facts(f);
    const [source] = before[table];
    await f.s.insert(table + "_archive", { ...source, archive_batch_id: batch, archived_at: f.s.now, row_hash: "a".repeat(64) });
    await assert.rejects(() => startReversal(f), { code: "FULFILLMENT_SOURCE_CONFLICT" });
    assert.deepEqual(await facts(f), before);
  });
}

nativeTest("B6 FR-041 Draft rejects a foreign, inactive or non-shipping contact without substitution", async t => {
  const f = await shipmentDraftFixture(t);
  const { s: other } = await seedAdditionalConfirmedSalesOrder(f.db, 1, f.label);
  assert.notEqual(other.customerId, f.s.customerId);
  const timestamps = { created_at: f.s.now, updated_at: f.s.now };
  async function contact(customerId, status, shipping, preferred = false) {
    const id = await f.s.insert("customer_contacts", { customer_id: customerId, name: "Synthetic contact " + randomUUID(), status, ...timestamps });
    if (shipping) await f.s.insert("customer_contact_purposes", {
      contact_id: id, customer_id: customerId, purpose_code: "shipping", is_default: Number(preferred), ...timestamps
    });
    return id;
  }
  const valid = await contact(f.s.customerId, "active", true, true);
  const before = await shipmentDraftFacts(f);
  for (const id of [await contact(other.customerId, "active", true), await contact(f.s.customerId, "inactive", true), await contact(f.s.customerId, "active", false)]) {
    await assert.rejects(() => f.create({ ...f.body(), shippingContactId: id, shippingContactVersion: 1 }), { code: "SHIPPING_ADDRESS_UNAVAILABLE" });
    assert.deepEqual(await shipmentDraftFacts(f), before);
  }
  await f.create({ ...f.body(), shippingContactId: valid, shippingContactVersion: 1 });
  assert.equal(Number((await shipmentDraftFacts(f)).shipments[0].shipping_contact_id), Number(valid));
});
