import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { facts } from "../fulfillment/shipmentReversalFixture.js";
import { seedAdditionalConfirmedSalesOrder } from "../sales/phase4/salesFulfillmentFixtures.js";
import { expiryShipmentFixture } from "../fulfillment/expiryShipmentFixture.js";
import { startP1Http } from "../fulfillment/p1Fixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function preparePicked(t, options) {
  const f = await expiryShipmentFixture(t);
  const request = await startP1Http(t, f, options);
  const fulfillmentPath = `/api/v1/fulfillments/${f.fulfillmentId}`;
  const expectedDates = { DATED: f.expiryDate, UNDATED: null };
  const checkDates = rows => {
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.binCode, row.expiryDate])), expectedDates);
  };
  const allocate = await request("POST", `${fulfillmentPath}/allocate`, f.allocation);

  // The original regression happened after commit. Continue from a fresh read without resending Allocate.
  const [[committed]] = await f.db.query("SELECT status, version FROM fulfillments WHERE id=?", [f.fulfillmentId]);
  assert.equal(committed.status, "PICKING");
  assert.equal(Number(committed.version), 2);
  const detail = await request("GET", fulfillmentPath);
  assert.deepEqual([allocate.status, detail.status], [200, 200], JSON.stringify([allocate.body, detail.body]));
  checkDates(allocate.body.data.fulfillment.allocations.items);
  const read = detail.body.data.fulfillment;
  checkDates(read.allocations.items);

  const pick = await request("POST", `${fulfillmentPath}/pick-confirm`, {
    eventId: randomUUID(), version: read.version,
    lines: read.allocations.items.map(row => ({
      fulfillmentLineId: Number(row.fulfillmentLineId), shortPickReason: "",
      allocations: [{ fulfillmentAllocationId: Number(row.id), inventoryAllocationVersion: row.inventoryVersion, pickedBaseQuantity: "2" }]
    }))
  });
  assert.equal(pick.status, 200, JSON.stringify(pick.body));
  assert.equal(pick.body.data.outcome.status, "PICKED");
  checkDates(pick.body.data.fulfillment.allocations.items);
  return { f, request, fulfillmentPath, checkDates };
}

nativeTest("UAT-004 keeps dated and undated batches readable through allocation, picking and shipment", async t => {
  const requestLogDirectory = await mkdtemp(join(tmpdir(), "fulfillment-ship-log-"));
  t.after(() => rm(requestLogDirectory, { recursive: true, force: true }));
  const { f, request, fulfillmentPath, checkDates } = await preparePicked(t, { requestLogDirectory });
  const pickList = await request("GET", `${fulfillmentPath}/pick-list`);
  assert.equal(pickList.status, 200);
  checkDates(pickList.body.data.rows);
  await changeMasters(f, "picked");
  const savedPick = await request("GET", fulfillmentPath + "/pick-list");
  assert.equal(savedPick.status, 200);
  assert.deepEqual(savedPick.body.data, { ...pickList.body.data, generatedAt: savedPick.body.data.generatedAt });

  const timestamps = { created_at: f.s.now, updated_at: f.s.now };
  const contact = await f.s.insert("customer_contacts", { customer_id: f.s.customerId, name: "Dispatch contact", ...timestamps });
  await f.s.insert("customer_contact_purposes", {
    contact_id: contact, customer_id: f.s.customerId, purpose_code: "shipping", is_default: 1, ...timestamps
  });

  const draft = await request("POST", `${fulfillmentPath}/shipments/create`, {
    eventId: randomUUID(), shippingAddressId: f.s.addressId, shippingAddressVersion: 1,
    shippingContactId: contact, shippingContactVersion: 1
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const shipmentPath = `/api/v1/shipments/${draft.body.data.outcome.id}`;
  const eventId = randomUUID();
  const confirm = await request("POST", shipmentPath + "/confirm", { eventId, version: 1 });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  assert.equal(confirm.body.data.outcome, "SHIPPED");
  checkDates(confirm.body.data.shipment.issues.items);
  const shipment = await request("GET", shipmentPath);
  assert.equal(shipment.status, 200);
  checkDates(shipment.body.data.shipment.issues.items);
  const print = await request("GET", `${shipmentPath}/delivery-note`);
  assert.equal(print.status, 200);
  checkDates(print.body.data.rows);
  const [balances] = await f.db.query("SELECT on_hand_quantity, allocated_quantity FROM inventory_stock_balances ORDER BY id");
  assert.deepEqual(balances.map(row => [Number(row.on_hand_quantity), Number(row.allocated_quantity)]), [[3, 0], [3, 0]]);
  await verifyShipment(f, confirm.body, eventId, requestLogDirectory);
  await changeMasters(f, "shipped");
  await f.db.execute("UPDATE customer_contacts SET name='Updated contact',version=version+1 WHERE id=?", [contact]);
  await f.db.execute("UPDATE customer_addresses SET address_line1='Updated street',version=version+1 WHERE id=?", [f.s.addressId]);
  const saved = await request("GET", shipmentPath + "/delivery-note");
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.data, { ...print.body.data, generatedAt: saved.body.data.generatedAt });

  const before = await facts(f);
  const update = { eventId: randomUUID(), version: 3, shippingAddressId: f.s.addressId, shippingAddressVersion: 2, notes: "Forbidden edit" };
  for (const [method, suffix, body, status] of [
    ["POST", "/update", update, 409], ["POST", "/cancel", { eventId: randomUUID(), version: 3 }, 409],
    // The dispatcher conceals unregistered routes with a generic 401.
    ["DELETE", "", undefined, 401]
  ]) {
    const denied = await request(method, shipmentPath + suffix, body);
    assert.equal(denied.status, status, JSON.stringify(denied.body));
    assert.equal(denied.body.error.code, method === "POST" ? "FULFILLMENT_STATE_CONFLICT" : "Unauthorized Access");
    assert.deepEqual(await facts(f), before);
  }
});

async function changeMasters(f, stage) {
  await f.db.execute("UPDATE customers SET legal_name=? WHERE id=?", [stage + " buyer", f.s.customerId]);
  await f.db.execute("UPDATE item_skus SET sku_name=? WHERE id=?", [stage + " SKU", f.s.skuId]);
  await f.db.execute("UPDATE item_uoms SET code=? WHERE id=?", [stage + "-unit", f.s.uomId]);
  await f.db.execute("UPDATE inventory_warehouses SET warehouse_name=?,warehouse_code=? WHERE id=?", [stage + " warehouse", stage + "-wh", f.s.warehouseId]);
}

async function verifyShipment(f, { meta, data }, eventId, directory) {
  const logs = [];
  for (const file of await readdir(directory)) {
    const lines = (await readFile(join(directory, file), "utf8")).trim().split("\n");
    logs.push(...lines.map(line => JSON.parse(line)));
  }
  const entries = logs.filter(entry => entry.event === "http.request.completed" && entry.context.requestId === meta.requestId);
  assert.equal(entries.length, 1);
  const [{ context }] = entries;
  assert.ok(meta.requestId);
  assert.equal(context.method, "POST");
  assert.equal(context.url, "/api/v1/shipments/" + data.shipment.id + "/confirm");
  assert.equal(context.input.body, "[NOT_LOGGED]");
  assert.deepEqual(context.output, { statusCode: 200, body: "[NOT_LOGGED]" });
  assert.doesNotMatch(JSON.stringify(context), /authorization|bearer|Dispatch contact|Synthetic only|picked buyer/iu);

  const db = await facts(f);
  const [ship] = db.shipments;
  assert.equal(data.shipment.confirmationEventId, eventId);
  assert.equal(data.shipment.fulfillmentId, f.fulfillmentId);
  assert.equal(data.salesOrder.id, String(f.s.orderId));
  assert.equal(String(ship.id), data.shipment.id);
  assert.equal(String(ship.sales_order_id), data.salesOrder.id);
  assert.equal(String(ship.fulfillment_id), f.fulfillmentId);
  assert.equal(ship.confirmation_event_id, eventId);
  assert.equal(ship.address_line1_snapshot, "Synthetic only");
  assert.equal(ship.contact_name_snapshot, "Dispatch contact");
  assert.equal(ship.customer_name_snapshot, "picked buyer");
  assert.equal(ship.customer_code_snapshot, f.before.order.customer_code_snapshot);
  assert.equal(Number(ship.shipped_by), f.userId);
  assert.ok(Number(ship.shipped_at) > 0);
  const history = db.shipment_status_history.find(row => row.event_id === eventId && row.to_status === "SHIPPED");
  assert.equal(history.occurred_at, ship.shipped_at);
  assert.equal(history.actor_user_id, ship.shipped_by);
  const operation = db.fulfillment_operation_requests.find(row => row.event_id === eventId);
  assert.equal(operation.status, "SUCCEEDED");
  assert.ok(ship.correlation_id);
  assert.equal(operation.correlation_id, ship.correlation_id);
  const audits = db.fulfillment_audit_logs.filter(row => row.action === "SHIP" && row.event_id === eventId && row.occurred_at === ship.shipped_at);
  assert.deepEqual(audits.map(row => [row.target_type, String(row.target_id)]), [["FULFILLMENT", f.fulfillmentId], ["SHIPMENT", data.shipment.id]]);
  for (const audit of audits) {
    assert.equal(audit.actor_user_id, ship.shipped_by);
    assert.equal(audit.correlation_id, ship.correlation_id);
    const summary = typeof audit.after_summary === "string" ? JSON.parse(audit.after_summary) : audit.after_summary;
    assert.equal(summary.status, "SHIPPED");
    assert.deepEqual(Object.keys(summary).sort(), ["fulfillmentId", "rowCount", "shipmentId", "status", "version"]);
  }

  const [rows] = await f.db.query(
    "SELECT i.*, DATE_FORMAT(i.expiry_date_snapshot,'%Y-%m-%d') AS expiry, l.sku_name_snapshot, l.sku_code_snapshot AS line_code, " +
    "l.base_uom_code_snapshot AS line_uom, s.sku_code, o.source_event_id, o.source_document_id " +
    "FROM shipment_issue_details i JOIN shipment_lines l ON l.id=i.shipment_line_id JOIN item_skus s ON s.id=l.sku_id " +
    "JOIN inventory_movements m ON m.id=i.inventory_movement_id AND m.movement_type='ISSUE' " +
    "JOIN inventory_operation_requests o ON o.id=m.operation_request_id AND o.id=i.inventory_operation_id ORDER BY i.shipment_line_id"
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => String(row.inventory_movement_id)), data.inventoryMovementIds);
  assert.deepEqual(rows.map(row => [row.bin_code_snapshot, row.lot_number_snapshot, row.expiry]), [["DATED", "DATED", f.expiryDate], ["UNDATED", "UNDATED", null]]);
  for (const row of rows) {
    assert.equal(row.source_event_id, eventId);
    assert.equal(row.source_document_id, data.shipment.id);
    assert.equal(row.warehouse_code_snapshot, "picked-wh");
    assert.equal(row.stock_status_snapshot, "AVAILABLE");
    assert.equal(row.sku_code_snapshot, row.sku_code);
    assert.equal(row.line_code, row.sku_code);
    assert.equal(row.line_uom, "picked-unit");
    assert.equal(row.base_uom_code_snapshot, row.line_uom);
  }
  assert.equal(rows[0].sku_name_snapshot, "picked SKU");
}

const changes = {
  cancelled: f => f.db.execute("UPDATE sales_orders SET status='CANCELLED' WHERE id=?", [f.s.orderId]),
  closed: f => f.db.execute("UPDATE sales_orders SET status='CLOSED' WHERE id=?", [f.s.orderId]),
  customer: async f => {
    const { s } = await seedAdditionalConfirmedSalesOrder(f.db, 1, f.label);
    return f.db.execute("UPDATE sales_orders SET customer_id=? WHERE id=?", [s.customerId, f.s.orderId]);
  },
  warehouse: async f => {
    const { s } = await seedAdditionalConfirmedSalesOrder(f.db, 1, f.label);
    return f.db.execute("UPDATE sales_orders SET fulfillment_warehouse_id=? WHERE id=?", [s.warehouseId, f.s.orderId]);
  },
  inactive: f => f.db.execute("UPDATE inventory_warehouses SET status='INACTIVE' WHERE id=?", [f.s.warehouseId]),
  archivedSku: f => f.db.execute("UPDATE item_skus SET status='archived' WHERE id=?", [f.s.skuId]),
  lot: async f => {
    const lotId = await f.s.insert("inventory_lots", {
      sku_id: f.s.skuId, lot_number: "OTHER", normalized_lot_number: "other",
      expiry_date: f.expiryDate, first_receipt_date: "2023-11-01", sku_code_snapshot: "SYN", created_at: f.s.now
    });
    return f.db.execute("UPDATE inventory_stock_balances SET lot_id=? WHERE sku_id=?", [lotId, f.s.skuId]);
  },
  expired: f => f.db.execute("UPDATE inventory_lots SET expiry_date='2023-11-02' WHERE sku_id=?", [f.s.skuId]),
  damaged: f => f.db.execute("UPDATE inventory_stock_balances SET stock_status='DAMAGED' WHERE sku_id=?", [f.s.skuId])
};

for (const [name, change] of Object.entries(changes)) {
  // 這六種不一致只能由直接改 DB 造成，產品不可達。保留原事件待查，不當作永久業務拒絕。
  const inconsistent = ["cancelled", "closed", "customer", "warehouse", "lot", "damaged"].includes(name);
  const scope = inconsistent ? "direct DB only, unreachable via product" : "business rejection";
  nativeTest("B6 FR-048/049 Confirm rechecks " + name + " after Draft without owner effects (" + scope + ")", async t => {
    const { f, request, fulfillmentPath } = await preparePicked(t);
    const draft = await request("POST", fulfillmentPath + "/shipments/create", {
      eventId: randomUUID(), shippingAddressId: f.s.addressId, shippingAddressVersion: 1
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const [changed] = await change(f);
    assert.equal(changed.changedRows, 1);
    const before = await facts(f);
    const eventId = randomUUID();
    const confirm = () => request("POST", "/api/v1/shipments/" + draft.body.data.outcome.id + "/confirm", { eventId, version: 1 });
    const response = await confirm();
    const after = await facts(f);
    for (const table of Object.keys(before).filter(key => !["shipments", "shipment_status_history", "fulfillment_operation_requests", "fulfillment_audit_logs"].includes(key))) {
      assert.deepEqual(after[table], before[table], table);
    }
    const operations = after.fulfillment_operation_requests.filter(row => row.event_id === eventId);
    assert.equal(operations.length, 1);
    if (inconsistent) {
      assert.equal(response.status, 202, JSON.stringify(response.body));
      const { data } = response.body;
      assert.equal(data.outcome, "SHIPPING");
      assert.equal(data.eventId, eventId);
      assert.equal(after.shipments[0].status, "SHIPPING");
      assert.equal(after.shipments[0].confirmation_event_id, eventId);
      assert.equal(operations[0].status, "IN_PROGRESS");
      assert.equal(operations[0].correlation_id, data.correlationId);
      assert.equal(operations[0].result_json, null);
      assert.ok(after.shipment_status_history.every(row => row.to_status !== "SHIPPED"));
      const audits = after.fulfillment_audit_logs.filter(row => row.event_id === eventId);
      assert.equal(audits.length, 1);
      assert.equal(audits[0].action, "SHIP");
      const summary = audits[0].after_summary;
      assert.equal((typeof summary === "string" ? JSON.parse(summary) : summary).status, "SHIPPING");
      assert.equal(data.statusUrl, "/api/v1/fulfillment-operations/by-event/" + eventId);
      const mismatchedOwner = name === "customer" || name === "warehouse";
      if (mismatchedOwner) {
        const sealed = await request("GET", data.statusUrl);
        assert.equal(sealed.status, 503);
        assert.equal(sealed.body.error.code, "FULFILLMENT_DEPENDENCY_UNAVAILABLE");
        assert.ok(!sealed.body.data);
        assert.doesNotMatch(JSON.stringify(sealed.body), /customerId|warehouseId|operationId|IN_PROGRESS/iu);
      }
      const replay = await confirm();
      assert.equal(replay.status, 202, JSON.stringify(replay.body));
      assert.deepEqual(replay.body.data, data);
      assert.deepEqual(await facts(f), after);
      if (mismatchedOwner) {
        // Restore only the corrupted SO identity; lookup must resolve the same pending event.
        const column = name === "customer" ? "customer_id" : "fulfillment_warehouse_id";
        const [restored] = await f.db.execute("UPDATE sales_orders SET " + column + "=? WHERE id=?", [f.before.order[column], f.s.orderId]);
        assert.equal(restored.changedRows, 1);
      }
      const lookup = await request("GET", data.statusUrl);
      assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
      assert.equal(lookup.body.data.eventId, eventId);
      assert.equal(lookup.body.data.status, "IN_PROGRESS");
      assert.equal(lookup.body.data.operationId, data.operationId);
      assert.equal(lookup.body.data.result, null);
      assert.equal(lookup.body.data.correlationId, data.correlationId);
      return;
    }
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(after.shipments[0].status, "DRAFT");
    assert.equal(operations[0].status, "FAILED");
  });
}
