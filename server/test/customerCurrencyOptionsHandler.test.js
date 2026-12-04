import assert from "node:assert/strict";
import test from "node:test";
import { ListCustomerCurrencyOptionsHandler } from "../src/handlers/customer-lookups/listCustomerCurrencyOptionsHandler.js";

test("Customer currency options use only customer.view and expose active picker fields", async () => {
  const { api } = ListCustomerCurrencyOptionsHandler;
  assert.equal(api.path, "/api/v1/customer-lookups/currencies");
  assert.deepEqual(api.authorizationPolicies[0].options.permissions, ["customer.view"]);
  for (const schema of Object.values(api.requestSchema)) {
    assert.deepEqual(schema.properties, {});
    assert.equal(schema.additionalProperties, false);
  }
  const calls = [];
  const database = { async query(sql, params) {
    calls.push(params);
    assert.match(sql, /WHERE status = \?/);
    if (sql.includes("COUNT(*)")) return [[{ total: 1 }]];
    return [[{ code: "HKD", name: "Hong Kong Dollar", decimal_places: 2, status: "ACTIVE", version: 1, created_at: 1, updated_at: 2 }]];
  } };
  const handler = new ListCustomerCurrencyOptionsHandler({ require: (key) => key === "mysqldatabase" ? database : undefined });
  assert.deepEqual((await handler.execute()).data, { items: [{ code: "HKD", name: "Hong Kong Dollar", decimalPlaces: 2, status: "ACTIVE", version: 1 }] });
  assert.deepEqual(calls, [["ACTIVE"], ["ACTIVE", 100, 0]]);
});
