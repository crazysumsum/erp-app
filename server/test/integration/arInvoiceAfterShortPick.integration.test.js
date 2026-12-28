import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { up as seedArPermissions } from "../../database/migrations/0122_seed_ar_permissions.js";
import { up as createArTables } from "../../database/migrations/0123_create_ar_tables.js";
import { up as addInvoiceLineSalesUom } from "../../database/migrations/0124_add_ar_invoice_line_sales_uom.js";
import { ArInvoiceService } from "../../src/modules/ar/ArInvoiceService.js";
import { ArCommandRunner } from "../../src/modules/ar/arCommand.js";
import { BusinessMasterProvider } from "../../src/modules/businessMaster/BusinessMasterProvider.js";
import { BusinessMasterRepository } from "../../src/modules/businessMaster/BusinessMasterRepository.js";
import { CustomerLookupService } from "../../src/modules/customer/CustomerLookupService.js";
import { FulfillmentAllocationService } from "../../src/modules/fulfillment/FulfillmentAllocationService.js";
import { FulfillmentPickingService } from "../../src/modules/fulfillment/FulfillmentPickingService.js";
import { ShipmentConfirmationService } from "../../src/modules/fulfillment/ShipmentConfirmationService.js";
import { readInvoiceSourcesInTransaction } from "../../src/modules/fulfillment/readInvoiceSourcesInTransaction.js";
import { shipmentTwoLineFixture } from "../fulfillment/p1CancellationFixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

nativeTest("整行短揀後補出貨，按同一訂單行的正數出貨開票", async (t) => {
  const realPick = FulfillmentPickingService.prototype.confirmPick;
  // 只更改共用 fixture 組出的輸入；短揀及出貨仍由正式服務寫入。
  const shortPick = t.mock.method(FulfillmentPickingService.prototype, "confirmPick", function (id, body) {
    const command = structuredClone(body);
    assert.equal(command.lines.length, 2);
    command.lines[1].allocations[0].pickedBaseQuantity = "0";
    command.lines[1].shortPickReason = "Synthetic complete short pick";
    return realPick.call(this, id, command);
  });
  let f;
  try { f = await shipmentTwoLineFixture(t); } finally { shortPick.mock.restore(); }
  const source = f.sources[1];
  assert.equal((await f.confirm()).outcome, "SHIPPED");
  const [[old]] = await f.db.query(
    "SELECT shipped_base_quantity FROM shipment_lines WHERE shipment_id = ? AND sales_order_line_id = ?",
    [f.draft.outcome.id, source.salesOrderLineId]);
  assert.equal(String(old.shipped_base_quantity), "0");

  const [[order]] = await f.db.query("SELECT version FROM sales_orders WHERE id = ?", [f.s.orderId]);
  const work = await f.execute(() => f.fulfillments.create({ eventId: randomUUID(), salesOrderId: f.s.orderId, salesOrderVersion: Number(order.version),
    lines: [{ salesOrderLineId: source.salesOrderLineId, plannedBaseQuantity: "2" }] }));
  const [[balance]] = await f.db.query("SELECT version FROM inventory_stock_balances WHERE id = ?", [source.balanceId]);
  const lineId = Number(work.fulfillment.lines[0].id), allocator = new FulfillmentAllocationService(f.options);
  const allocated = await f.execute(() => allocator.allocate(work.outcome.id, { eventId: randomUUID(), version: 1, lines: [{
    fulfillmentLineId: lineId, overrideReason: "", allocations: [{ inventoryReservationId: Number(source.reservationId),
      inventoryBalanceId: Number(source.balanceId), balanceVersion: Number(balance.version), baseQuantity: "2" }] }] }));
  const allocation = allocated.fulfillment.allocations.items[0], picking = new FulfillmentPickingService(f.options);
  await f.execute(() => picking.confirmPick(work.outcome.id, { eventId: randomUUID(), version: 2, lines: [{
    fulfillmentLineId: lineId, shortPickReason: "", allocations: [{ fulfillmentAllocationId: Number(allocation.id),
      inventoryAllocationVersion: allocation.inventoryVersion, pickedBaseQuantity: "2" }] }] }));
  const draft = await f.execute(() => f.shipments.createDraft(work.outcome.id, {
    eventId: randomUUID(), shippingAddressId: f.s.addressId, shippingAddressVersion: 2 }));
  const confirmation = new ShipmentConfirmationService(f.options), shipmentId = draft.outcome.id;
  const shipped = await f.execute(async () => confirmation.completeConfirmation(
    await confirmation.startConfirmation(shipmentId, { eventId: randomUUID(), version: 1 })));
  assert.equal(shipped.outcome, "SHIPPED");
  const [readSource] = await f.execute(() => f.database.withTransaction(
    (tx) => readInvoiceSourcesInTransaction(tx, { shipmentIds: [shipmentId] }), { isolationLevel: "READ COMMITTED" }));
  assert.deepEqual(readSource.lines[0].priorShipments.map((prior) => [prior.shipmentId, prior.shippedBaseQuantity]), [[f.draft.outcome.id, "0"]]);

  await seedArPermissions(f.db);
  await createArTables(f.db);
  await addInvoiceLineSalesUom(f.db);
  await f.db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ur.role_id, p.id FROM user_roles ur JOIN permissions p ON p.name = ? WHERE ur.user_id = ?",
    ["ar.invoice.mgmt", f.userId]);
  const claims = { ...f.claims, permissions: [...f.claims.permissions, "ar.invoice.mgmt"] };
  const time = { ...f.options.time, at: (ms) => new Date(ms) };
  const invoices = new ArInvoiceService({ commands: new ArCommandRunner({ database: f.database, time }), time,
    readInvoiceSources: readInvoiceSourcesInTransaction, customers: (database) => new CustomerLookupService({ database }),
    businessMaster: new BusinessMasterProvider({ database: f.database, repository: new BusinessMasterRepository() }) });
  const invoice = await f.execute(() => invoices.create({ claims, input: { eventId: randomUUID(), shipmentIds: [Number(shipmentId)], dueDate: "2023-12-14" } }));
  assert.deepEqual([invoice.status, invoice.totalAmount], ["DRAFT", "2.0000"]);
  const [lines] = await f.db.query("SELECT shipment_id, sales_order_line_id, quantity, line_amount FROM ar_invoice_lines WHERE invoice_id = ?", [invoice.id]);
  assert.deepEqual(lines.map((line) => [String(line.shipment_id), String(line.sales_order_line_id), String(line.quantity), line.line_amount]),
    [[shipmentId, String(source.salesOrderLineId), "2", "2.0000"]]);
});
