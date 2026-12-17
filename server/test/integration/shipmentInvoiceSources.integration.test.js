import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { up as issueSchema } from "../../database/migrations/0097_create_shipment_issues_and_reversals.js";
import { readInvoiceSourcesInTransaction } from "../../src/modules/fulfillment/readInvoiceSourcesInTransaction.js";
import { ShipmentConfirmationService } from "../../src/modules/fulfillment/ShipmentConfirmationService.js";
import { arInvoiceService } from "../../src/handlers/ar/arSchemas.js";
import { findShipmentInvoiceClaimsInTransaction } from "../../src/modules/ar/findShipmentInvoiceClaimsInTransaction.js";
import { ShipmentReversalService } from "../../src/modules/fulfillment/ShipmentReversalService.js";
import { findShipmentReturnsInTransaction } from "../../src/modules/returns/findShipmentReturnsInTransaction.js";
import { SystemTimeService } from "../../src/services/time/SystemTimeService.js";
import { secondShipment } from "../ar/arShipmentFixture.js";
import { applyLegacyFulfillmentMigrations } from "../fulfillment/applyLegacyFulfillmentMigrations.js";
import { shipmentDraftFixture } from "../fulfillment/p1CancellationFixture.js";
import { reversalFixture, startReversal, completeReversal } from "../fulfillment/shipmentReversalFixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const rc = { isolationLevel: "READ COMMITTED" };

nativeTest("invoice sources keep exact Sales facts and use original confirmation order within a split shipment", async t => {
  const f = await shipmentDraftFixture(t);
  await issueSchema(f.db);
  const firstDraft = await f.create(f.body());
  const firstId = firstDraft.outcome.id;
  const read = shipmentIds => f.execute(() => f.database.withTransaction(
    tx => readInvoiceSourcesInTransaction(tx, { shipmentIds }), rc
  ));
  await assert.rejects(() => read([firstId]), { code: "SHIPMENT_STATE_CONFLICT" });
  await assert.rejects(() => read([firstId, firstId]), { code: "FULFILLMENT_INPUT_INVALID" });
  await assert.rejects(() => f.execute(() => f.database.withTransaction(
    tx => readInvoiceSourcesInTransaction(tx, { shipmentIds: [firstId] })
  )), error => error.cause instanceof TypeError);

  const [[order]] = await f.db.query("SELECT version,currency_code FROM sales_orders WHERE id=?", [f.s.orderId]);
  const work = await f.execute(() => f.fulfillments.create({
    eventId: randomUUID(),
    salesOrderId: f.s.orderId,
    salesOrderVersion: Number(order.version),
    lines: [{ salesOrderLineId: f.s.lineId, plannedBaseQuantity: "2" }]
  }));
  const [[balance]] = await f.db.query("SELECT version FROM inventory_stock_balances WHERE id=?", [f.balance]);
  const allocated = await f.execute(() => f.allocator.allocate(work.outcome.id, {
    eventId: randomUUID(), version: 1,
    lines: [{
      fulfillmentLineId: Number(work.fulfillment.lines[0].id), overrideReason: "",
      allocations: [{
        inventoryReservationId: Number(f.reservationId), inventoryBalanceId: Number(f.balance),
        balanceVersion: Number(balance.version), baseQuantity: "2"
      }]
    }]
  }));
  const allocation = allocated.fulfillment.allocations.items[0];
  await f.execute(() => f.picking.confirmPick(work.outcome.id, {
    eventId: randomUUID(), version: 2,
    lines: [{
      fulfillmentLineId: Number(work.fulfillment.lines[0].id), shortPickReason: "",
      allocations: [{
        fulfillmentAllocationId: Number(allocation.id),
        inventoryAllocationVersion: allocation.inventoryVersion, pickedBaseQuantity: "2"
      }]
    }]
  }));
  const secondDraft = await f.execute(() => f.service.createDraft(work.outcome.id, f.body()));
  const secondId = secondDraft.outcome.id;
  assert.ok(BigInt(secondId) > BigInt(firstId));

  const confirm = (id, shipmentDate) => f.execute(async () => {
    const confirmation = new ShipmentConfirmationService({
      ...f.options, time: { ...f.options.time, fileDate: () => shipmentDate }
    });
    const eventId = randomUUID();
    const started = await confirmation.startConfirmation(id, { eventId, version: 1 });
    const completed = await confirmation.completeConfirmation(started);
    assert.equal(completed.outcome, "SHIPPED");
    return eventId;
  });
  const earlierEvent = await confirm(secondId, "2023-11-14");
  const laterEvent = await confirm(firstId, "2023-11-15");

  const [later, earlier] = await read([secondId, firstId]);
  assert.equal(later.id, firstId);
  assert.equal(later.shipmentDate, "2023-11-15");
  assert.equal(later.confirmationEventId, laterEvent);
  assert.equal(later.salesOrderId, String(f.s.orderId));
  assert.equal(later.customerId, String(f.s.customerId));
  assert.equal(later.currencyCode, order.currency_code);
  assert.equal(later.paymentTerm, null);
  assert.equal(later.status, "SHIPPED");
  assert.equal(later.lines.length, 1);
  const [source] = later.lines;
  assert.equal(source.salesOrderLineId, String(f.s.lineId));
  assert.equal(source.unitSellingPrice, "1.0000");
  assert.equal(source.lineAmount, "5.0000");
  assert.equal(source.orderedBaseQuantity, "5");
  assert.equal(source.shippedBaseQuantity, "3");
  assert.equal(source.reversedBaseQuantity, "0");
  assert.equal(earlier.confirmationEventId, earlierEvent);
  assert.equal(earlier.shipmentDate, "2023-11-14");
  assert.deepEqual(earlier.lines[0].priorShipments, []);
  assert.deepEqual(await read([secondId]), [earlier]);
  assert.ok(source.confirmationSequence > earlier.lines[0].confirmationSequence);
  assert.deepEqual(source.priorShipments, [{
    shipmentId: secondId,
    shipmentLineId: earlier.lines[0].id,
    confirmationEventId: earlierEvent,
    confirmationSequence: earlier.lines[0].confirmationSequence,
    shippedBaseQuantity: "2"
  }]);

  // Keep the actual MySQL reads. Inject the legacy value only into the returned rows.
  const readWithFault = (shipmentIds, mutate) => f.execute(() => f.database.withTransaction(async tx => {
    const query = tx.query.bind(tx);
    const fault = t.mock.method(tx, "query", async (sql, values) => {
      const result = await query(sql, values);
      if (sql.includes("AS shipment_date")) mutate(result[0]);
      return result;
    });
    try {
      return await readInvoiceSourcesInTransaction(tx, { shipmentIds });
    } finally {
      fault.mock.restore();
    }
  }, rc));

  await assert.rejects(() => readWithFault([secondId, firstId], rows => {
    const saved = rows.find(row => String(row.shipment_id) === firstId);
    assert.ok(saved);
    saved.shipment_date = null;
  }), { code: "FULFILLMENT_DEPENDENCY_UNAVAILABLE" });

  // A missing earlier confirmation leaves a NULL sequence in the history LEFT JOIN.
  let injected = false;
  await assert.rejects(() => readWithFault([firstId], rows => {
    const prior = rows.find(row => row.confirmation_event_id === earlierEvent);
    assert.ok(prior);
    assert.equal(Number(prior.sequence_no), earlier.lines[0].confirmationSequence);
    prior.sequence_no = null;
    injected = true;
  }), { code: "FULFILLMENT_DEPENDENCY_UNAVAILABLE" });
  assert.ok(injected);
  assert.deepEqual(await read([firstId]), [later]);
});


async function invoiceReversalFixture(t) {
  const f = await reversalFixture(t, {
    archives: true,
    beforeConfirm: async ({ db, s }) => {
      await db.execute("UPDATE sales_order_lines SET unit_selling_price='1.0060',line_amount='5.0300' WHERE id=?", [s.lineId]);
      await db.execute("UPDATE sales_orders SET total_amount='5.0300' WHERE id=?", [s.orderId]);
    }
  });
  await applyLegacyFulfillmentMigrations(f.db, [92, 93, 95, 96, 97, 98, 99]);
  await f.s.insert("customer_address_purposes", { address_id: f.s.addressId, customer_id: f.s.customerId,
    purpose_code: "billing", is_default: 1, created_at: f.s.now, updated_at: f.s.now });
  const [permission] = await f.db.execute(
    "INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name='ar.invoice.mgmt'", [f.roleId]
  );
  assert.equal(permission.affectedRows, 1);
  f.claims.permissions.push("ar.invoice.mgmt");

  f.reversal = new ShipmentReversalService({ ...f.options, downstreamProviders: {
    invoicing: { findShipmentInvoiceClaimsInTransaction }, returns: { findShipmentReturnsInTransaction }
  } });
  const time = new SystemTimeService({
    config: { application: { timeZone: "Asia/Hong_Kong" } },
    options: { clock: () => new Date("2023-11-14T08:00:00Z") }
  });
  const services = { mysqldatabase: f.database, time };
  const invoices = arInvoiceService({ require: name => services[name] });
  const draftInvoice = shipmentId => f.execute(() => invoices.create({
    claims: f.claims, input: { eventId: randomUUID(), shipmentIds: [Number(shipmentId)], dueDate: "2023-12-14" }
  }));
  const invoice = async (shipmentId, quantity, amount, total) => {
    const draft = await draftInvoice(shipmentId);
    assert.equal(draft.status, "DRAFT");
    assert.equal(draft.totalAmount, total);
    const confirmed = await f.execute(() => invoices.confirm({
      claims: f.claims, invoiceId: draft.id, input: { eventId: randomUUID(), version: 1 }
    }));
    assert.equal(confirmed.status, "CONFIRMED");
    assert.ok(confirmed.number);
    const [saved] = await f.db.query(
      "SELECT CAST(l.shipment_id AS CHAR) AS shipmentId, CAST(l.quantity AS CHAR) AS quantity, l.line_amount AS amount, i.total_amount AS total, i.outstanding_amount AS outstanding " +
      "FROM ar_invoice_lines l JOIN ar_invoices i ON i.id=l.invoice_id WHERE l.invoice_id=?", [draft.id]
    );
    assert.deepEqual(saved, [{ shipmentId: String(shipmentId), quantity, amount, total, outstanding: total }]);
  };
  const ship = async quantity => {
    const id = await secondShipment(f, quantity);
    const completed = await f.execute(async () => {
      const started = await f.confirmation.startConfirmation(id, { eventId: randomUUID(), version: 1 });
      return f.confirmation.completeConfirmation(started);
    });
    assert.equal(completed.outcome, "SHIPPED");
    return id;
  };
  const reverse = async (shipmentId = f.shipmentId) => {
    const target = { ...f, shipmentId, command: { ...f.command, eventId: randomUUID() } };
    await startReversal(target);
    assert.equal((await completeReversal(target)).outcome, "REVERSED");
    await assert.rejects(() => draftInvoice(shipmentId), { code: "SHIPMENT_STATE_CONFLICT" });
  };
  return { ...f, draftInvoice, invoice, ship, reverse };
}

nativeTest("invoice amounts consume only effective shipments in the original confirmation order after reversal", async t => {
  await t.test("reverse A, then reship all three units on B", async t => {
    const f = await invoiceReversalFixture(t);
    await f.reverse();
    await f.invoice(await f.ship("3"), "3", "3.0180", "3.0200");
  });
  await t.test("ship A and B, then reverse A; B is blocked only while A is reversing", async t => {
    const f = await invoiceReversalFixture(t);
    const b = await f.ship("2");
    await startReversal(f);
    await assert.rejects(() => f.draftInvoice(b), { code: "FULFILLMENT_DEPENDENCY_UNAVAILABLE" });
    assert.equal((await completeReversal(f)).outcome, "REVERSED");
    await assert.rejects(() => f.draftInvoice(f.shipmentId), { code: "SHIPMENT_STATE_CONFLICT" });
    await f.invoice(b, "2", "2.0120", "2.0100");
  });
  await t.test("ship A and B, then reverse B; A remains invoiceable", async t => {
    const f = await invoiceReversalFixture(t);
    await f.reverse(await f.ship("2"));
    await f.invoice(f.shipmentId, "3", "3.0180", "3.0200");
  });
  await t.test("ordinary split consumes the first shipment and invoices the exact order total", async t => {
    const f = await invoiceReversalFixture(t);
    const b = await f.ship("2");
    await f.invoice(f.shipmentId, "3", "3.0180", "3.0200");
    await f.invoice(b, "2", "2.0120", "2.0100");
  });
  await t.test("partial reship consumes earlier replacement units before invoicing the remainder", async t => {
    const f = await invoiceReversalFixture(t);
    await f.reverse();
    const b = await f.ship("1");
    const c = await f.ship("4");
    await f.invoice(b, "1", "1.0060", "1.0100");
    await f.invoice(c, "4", "4.0240", "4.0200");
  });
});
