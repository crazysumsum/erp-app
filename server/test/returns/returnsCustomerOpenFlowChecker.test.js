import assert from "node:assert/strict";
import test from "node:test";
import { returnsCustomerOpenFlowChecker as checker } from "../../src/modules/returns/ReturnsCustomerOpenFlowChecker.js";

test("returns v2 counts only draft customer returns and reports zero for history or no rows", async () => {
  assert.ok(Object.isFrozen(checker));
  assert.equal(checker.contract, "customer-open-flow-checker/v2");
  assert.equal(checker.module, "returns");
  assert.deepEqual(checker.documentTypes, ["customer_return"]);
  assert.ok(Object.isFrozen(checker.documentTypes));

  const history = [{ status: "POSTED", total: 2 }, { status: "CANCELLED", total: 1 }];
  for (const [rows, openCount] of [[[], 0], [history, 0], [[...history, { status: "DRAFT", total: "3" }], 3]]) {
    let calls = 0;
    const connection = {
      async query(sql, params) {
        calls++;
        assert.match(sql, /FROM customer_returns\s+WHERE customer_id = \?\s+GROUP BY status FOR SHARE$/u);
        assert.deepEqual(params, [42]);
        return [rows];
      }
    };
    assert.deepEqual(await checker.countOpenFlows(connection, 42), [{ documentType: "customer_return", openCount }]);
    assert.equal(calls, 1);
  }
});

test("returns v2 rejects unclassified statuses and propagates lock errors without retry", async () => {
  const rows = [{ status: "DRAFT", total: 1 }, { status: "UNKNOWN", total: 1 }];
  await assert.rejects(checker.countOpenFlows({ query: async () => [rows] }, 42), /Unexpected customer return status/u);
  for (const errno of [1213, 1205]) {
    const error = Object.assign(new Error("Lock conflict"), { errno });
    let calls = 0;
    const connection = { async query() { calls++; throw error; } };
    await assert.rejects(checker.countOpenFlows(connection, 42), caught => caught === error);
    assert.equal(calls, 1);
  }
});

test("returns v2 rejects invalid customer IDs before querying and invalid grouped counts", async () => {
  const unused = { query: () => assert.fail("invalid customer ID reached the database") };
  for (const id of [0, "42", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(checker.countOpenFlows(unused, id), TypeError);
  }
  for (const total of [0, "1e2", "9007199254740992", null]) {
    const connection = { query: async () => [[{ status: "DRAFT", total }]] };
    await assert.rejects(checker.countOpenFlows(connection, 42), /Invalid customer return count/u);
  }
});
