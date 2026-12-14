import { randomUUID } from "node:crypto";
import { applyLegacyFulfillmentMigrations } from "../fulfillment/applyLegacyFulfillmentMigrations.js";

export function migrateArShipmentFixture(db) {
  return applyLegacyFulfillmentMigrations(db, [92, 93, 95, 96, 98]);
}

/** 同一訂單行仍可出貨的數量：另一張履約、揀貨及出貨草稿（與 Fulfillment reader 的測試同一做法）。 */
export async function secondShipment(f, quantity = "2") {
  const [[order]] = await f.db.query("SELECT version FROM sales_orders WHERE id = ?", [f.s.orderId]);
  const work = await f.execute(() => f.fulfillments.create({ eventId: randomUUID(), salesOrderId: f.s.orderId, salesOrderVersion: Number(order.version),
    lines: [{ salesOrderLineId: f.s.lineId, plannedBaseQuantity: quantity }] }));
  const [[balance]] = await f.db.query("SELECT version FROM inventory_stock_balances WHERE id = ?", [f.balance]);
  const line = Number(work.fulfillment.lines[0].id);
  const allocated = await f.execute(() => f.allocator.allocate(work.outcome.id, { eventId: randomUUID(), version: 1, lines: [{ fulfillmentLineId: line, overrideReason: "",
    allocations: [{ inventoryReservationId: Number(f.reservationId), inventoryBalanceId: Number(f.balance), balanceVersion: Number(balance.version), baseQuantity: quantity }] }] }));
  const allocation = allocated.fulfillment.allocations.items[0];
  await f.execute(() => f.picking.confirmPick(work.outcome.id, { eventId: randomUUID(), version: 2, lines: [{ fulfillmentLineId: line, shortPickReason: "",
    allocations: [{ fulfillmentAllocationId: Number(allocation.id), inventoryAllocationVersion: allocation.inventoryVersion, pickedBaseQuantity: quantity }] }] }));
  return (await f.execute(() => f.service.createDraft(work.outcome.id, f.body()))).outcome.id;
}
