import assert from "node:assert/strict";
import test from "node:test";
import { arCustomerOpenFlowChecker as checker } from "../../src/modules/ar/ArCustomerOpenFlowChecker.js";

const types = ["credit_note", "invoice", "receipt", "refund"];
const row = (status, unsettled, count) => ({ status, unsettled, reference_count: count });

test("AR archive v2 locks all four types in order and counts only drafts and unsettled confirmed balances", async () => {
  assert.ok(Object.isFrozen(checker) && Object.isFrozen(checker.documentTypes));
  assert.equal(checker.contract, "customer-open-flow-checker/v2");
  assert.equal(checker.module, "ar");
  assert.deepEqual(checker.documentTypes, types);
  const calls = [];
  const connection = { async query(sql, params) {
    const type = types[calls.length];
    calls.push(type);
    assert.deepEqual(params, [17]);
    assert.ok(sql.includes("FROM ar_" + type + "s WHERE customer_id = ?"));
    assert.match(sql, /GROUP BY status, unsettled FOR SHARE$/u);
    const predicate = type === "invoice" ? "outstanding_amount > 0" : type === "refund" ? "0" : "available_amount > 0";
    assert.ok(sql.includes("(" + predicate + ") AS unsettled"));
    const rows = [row("DRAFT", 0, "1"), row("CONFIRMED", 0, 2), row("VOID", 0, 4), row("CANCELLED", 1, 8)];
    if (type !== "refund") rows.push(row("CONFIRMED", 1, 16));
    return [rows];
  } };
  assert.deepEqual(await checker.countOpenFlows(connection, 17), types.map(documentType =>
    ({ documentType, openCount: documentType === "refund" ? 1 : 17 })));
  assert.deepEqual(calls, types);
  assert.deepEqual(await checker.countOpenFlows({ query: async () => [[]] }, 17),
    types.map(documentType => ({ documentType, openCount: 0 })));
});

test("AR archive fails closed on unknown status, invalid groups and count overflow", async () => {
  for (const rows of [
    [row("UNKNOWN", 0, 1)], [row("CONFIRMED", null, 2)], [row("DRAFT", 0, -1)],
    [row("VOID", 0, null)], [row("DRAFT", 1, 1.5)], [row("DRAFT", 0, Number.MAX_SAFE_INTEGER), row("CONFIRMED", 1, 1)]
  ]) {
    await assert.rejects(checker.countOpenFlows({ query: async () => [rows] }, 17), /AR/u);
  }
});

test("AR archive propagates lock conflicts without retrying", async () => {
  for (const [errno, code] of [[1213, "ER_LOCK_DEADLOCK"], [1205, "ER_LOCK_WAIT_TIMEOUT"]]) {
    const failure = Object.assign(new Error(code), { errno, code });
    let calls = 0;
    const connection = { async query() { calls++; throw failure; } };
    await assert.rejects(checker.countOpenFlows(connection, 17), error => error === failure);
    assert.equal(calls, 1);
  }
});
