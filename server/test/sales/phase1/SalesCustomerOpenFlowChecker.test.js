import assert from "node:assert/strict";
import test from "node:test";
import { salesCustomerOpenFlowChecker as checker } from "../../../src/modules/sales/SalesCustomerOpenFlowChecker.js";

function fixture(quotations = [], orders = []) {
  const results = [quotations, orders];
  return {
    async query(sql, params) {
      const table = results.length === 2 ? "sales_quotations" : "sales_orders";
      assert.deepEqual(params, [42]);
      assert.match(sql, new RegExp(`FROM ${table} WHERE customer_id = \\? GROUP BY status FOR SHARE$`, "u"));
      return [results.shift()];
    }
  };
}

test("Sales customer v2 checks quotations before orders and returns both zero counts", async () => {
  assert.ok(Object.isFrozen(checker) && Object.isFrozen(checker.documentTypes));
  assert.equal(checker.contract, "customer-open-flow-checker/v2");
  assert.equal(checker.module, "sales");
  assert.deepEqual(checker.documentTypes, ["quotation", "sales_order"]);
  assert.deepEqual(await checker.countOpenFlows(fixture(), 42), [
    { documentType: "quotation", openCount: 0 }, { documentType: "sales_order", openCount: 0 }
  ]);
});

test("Sales customer v2 classifies each stored status and sums only open documents", async () => {
  const quotations = { DRAFT: 1, ISSUED: 1, EXPIRED: 0, CONVERTED: 0, CANCELLED: 0 };
  const orders = { DRAFT: 1, CONFIRMING: 1, CONFIRMED: 1, PARTIALLY_FULFILLED: 1, COMPLETED: 0, CLOSED: 0, CANCELLED: 0 };
  for (const [index, statuses] of [quotations, orders].entries()) {
    for (const [status, expected] of Object.entries(statuses)) {
      const rows = [[], []];
      rows[index].push({ status, document_count: 1 });
      const counts = await checker.countOpenFlows(fixture(...rows), 42);
      assert.equal(counts[index].openCount, expected, status);
    }
  }
  const result = await checker.countOpenFlows(fixture([
    { status: "DRAFT", document_count: "2" }, { status: "ISSUED", document_count: 3 },
    { status: "EXPIRED", document_count: 5 }
  ], [{ status: "CONFIRMING", document_count: "4" }]), 42);
  assert.deepEqual(result, [{ documentType: "quotation", openCount: 5 }, { documentType: "sales_order", openCount: 4 }]);
});

test("Sales customer v2 rejects unknown states, invalid customer IDs and unsafe counts", async () => {
  await assert.rejects(checker.countOpenFlows(fixture(), 0), TypeError);
  for (const rows of [
    [[{ status: "CONFIRMED", document_count: 1 }], []],
    [[], [{ status: "ISSUED", document_count: 1 }]],
    [[], [{ status: "CLOSED", document_count: -1 }]],
    [[{ status: "DRAFT", document_count: Number.MAX_SAFE_INTEGER }, { status: "ISSUED", document_count: 1 }], []]
  ]) await assert.rejects(checker.countOpenFlows(fixture(...rows), 42));
});

test("Sales customer v2 propagates database lock failures without retry", async () => {
  for (const errno of [1213, 1205]) {
    const failure = Object.assign(new Error("lock conflict"), { errno });
    let calls = 0;
    const connection = { async query() { calls++; throw failure; } };
    await assert.rejects(checker.countOpenFlows(connection, 42), error => error === failure);
    assert.equal(calls, 1);
  }
});
