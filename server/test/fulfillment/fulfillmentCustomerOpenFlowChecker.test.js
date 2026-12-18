import assert from "node:assert/strict";
import test from "node:test";
import { fulfillmentCustomerOpenFlowChecker as checker } from "../../src/modules/fulfillment/FulfillmentCustomerOpenFlowChecker.js";
import { FULFILLMENT_STATUSES, SHIPMENT_STATUSES } from "../../src/modules/fulfillment/fulfillmentConstants.js";

function transaction(fulfillments, shipments) {
  return {
    calls: [],
    async query(sql, params) {
      this.calls.push({ sql, params });
      return [this.calls.length === 1 ? fulfillments : shipments];
    }
  };
}

const group = (status, count = 1) => ({ status, reference_count: count });
const counts = (fulfillment, shipment) => [
  { documentType: "fulfillment", openCount: fulfillment },
  { documentType: "shipment", openCount: shipment }
];

test("Customer archive counts only open Fulfillment and Shipment states, including pending reversal", async () => {
  const historical = ["SHIPPED", "CANCELLED", "REVERSED"];
  const openFulfillments = ["DRAFT", "PICKING", "PICKED"];
  const openShipments = ["DRAFT", "SHIPPING", "REVERSING"];
  assert.deepEqual(new Set(FULFILLMENT_STATUSES), new Set([...openFulfillments, ...historical]));
  assert.deepEqual(new Set(SHIPMENT_STATUSES), new Set([...openShipments, ...historical]));
  for (const status of openFulfillments) {
    assert.deepEqual(await checker.countOpenFlows(transaction([group(status)], []), 41), counts(1, 0));
  }
  for (const status of openShipments) {
    assert.deepEqual(await checker.countOpenFlows(transaction([], [group(status)]), 41), counts(0, 1));
  }
  const history = historical.map(status => group(status, 9));
  const tx = transaction([...history, ...openFulfillments.map(status => group(status, "2"))],
    [...history, ...openShipments.map(status => group(status, 3))]);
  assert.deepEqual(await checker.countOpenFlows(tx, 41), counts(6, 9));
  assert.deepEqual(await checker.countOpenFlows(transaction(history, history), 41), counts(0, 0));
});

test("Customer archive uses the supplied connection and locks fulfillments before shipments for one customer", async () => {
  assert.ok(Object.isFrozen(checker) && Object.isFrozen(checker.documentTypes));
  assert.equal(checker.contract, "customer-open-flow-checker/v2");
  assert.equal(checker.module, "fulfillment");
  assert.deepEqual(checker.documentTypes, ["fulfillment", "shipment"]);
  const tx = transaction([], []);
  assert.deepEqual(await checker.countOpenFlows(tx, 41), counts(0, 0));
  assert.deepEqual(tx.calls, ["fulfillments", "shipments"].map(table => ({
    sql: `SELECT status, COUNT(*) AS reference_count FROM ${table} WHERE customer_id = ? GROUP BY status FOR SHARE`,
    params: [41]
  })));
});

test("Customer archive rejects unknown states, invalid counts and unsafe customer identifiers", async () => {
  for (const row of [group("SHIPPING"), group("DRAFT", null), group("DRAFT", -1),
    group("SHIPPED", "1.5"), group("DRAFT", "9007199254740992")]) {
    await assert.rejects(checker.countOpenFlows(transaction([row], []), 41));
  }
  await assert.rejects(checker.countOpenFlows(transaction([group("DRAFT")], [group("PICKED")]), 41));
  await assert.rejects(checker.countOpenFlows(transaction([group("DRAFT", Number.MAX_SAFE_INTEGER), group("PICKED")], []), 41));
  const tx = transaction([], []);
  await assert.rejects(checker.countOpenFlows(tx, 0));
  assert.equal(tx.calls.length, 0);
});

test("Customer archive propagates the original lock error without retrying or returning partial counts", async () => {
  for (const errno of [1205, 1213]) {
    const conflict = Object.assign(new Error("lock conflict"), { errno });
    let calls = 0;
    const tx = { async query() {
      if (++calls === 1) return [[group("DRAFT")]];
      throw conflict;
    } };
    await assert.rejects(checker.countOpenFlows(tx, 41), error => error === conflict);
    assert.equal(calls, 2);
  }
});
