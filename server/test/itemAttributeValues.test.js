import assert from "node:assert/strict";
import test from "node:test";
import { RequestValidator } from "../src/framework/validation/requestValidator.js";
import { ITEM_UPDATE_REQUEST_SCHEMA, ITEM_ACTIVATE_REQUEST_SCHEMA } from "../src/handlers/items/itemSchemas.js";
import { applyItemAttributeChanges } from "../src/modules/item/itemAttributeValues.js";

test("FR-025 only update accepts attribute changes and preserves typed values without coercion", () => {
  const validate = new RequestValidator().compile({ body: ITEM_UPDATE_REQUEST_SCHEMA }, "updateItem");
  const attributeChanges = [null, false, 0, "01.50", "false", 12].map((value, i) => ({ attributeId: i + 1, value }));
  const req = { body: { name: "商品", version: 1, attributeChanges: structuredClone(attributeChanges) } };
  validate(req);
  assert.deepEqual(req.input.body.attributeChanges, attributeChanges);
  assert.equal(ITEM_ACTIVATE_REQUEST_SCHEMA.properties.attributeChanges, undefined);
  assert.throws(() => validate({ body: { name: "商品", version: 1, attributeChanges: [{ attributeId: 1 }] } }),
    { code: "REQUEST_VALIDATION_FAILED" });
});

function fixture(rows, options = []) {
  const writes = [];
  const detail = {};
  const connection = {
    query: async (sql, params) => {
      if (sql.includes("FROM item_attribute_options")) {
        assert.match(sql, /attribute_id = \? AND id = \? AND status = 'active' FOR SHARE/);
        return [options.filter(o => o.attributeId === params[0] && o.id === params[1])];
      }
      assert.match(sql, /ca.category_id = \? AND d.is_variant = 0 AND d.status = 'active'/);
      assert.deepEqual(params.slice(0, 2), [7, 2]);
      return [rows];
    },
    execute: async (sql, params) => writes.push({ sql, params })
  };
  const apply = (changes, overrides = {}) => applyItemAttributeChanges(connection, {
    itemId: 7, categoryId: 2, active: true, actorId: 8, nowMs: 123, changes, detail, ...overrides
  });
  return { apply, writes, detail };
}

test("FR-025 six typed writes use one value column each and preserve precise decimals and false in audit", async () => {
  const types = ["text", "long_text", "decimal", "boolean", "date", "single_option"];
  const values = ["摘要", "第一行\n第二行", "-12345678901234.123456", false, 0, 11];
  const rows = types.map((data_type, i) => ({ id: i + 1, name: data_type, data_type, value_boolean: 1 }));
  const { apply, writes, detail } = fixture(rows, [{ attributeId: 6, id: 11 }]);
  await apply(values.map((value, i) => ({ attributeId: i + 1, value })).reverse());
  assert.deepEqual(writes.map(w => w.params.slice(2, 7)), [
    [null, "摘要", null, null, null], [null, "第一行\n第二行", null, null, null],
    [null, null, values[2], null, null], [null, null, null, false, null],
    [null, null, null, null, 0], [11, null, null, null, null]
  ]);
  assert.deepEqual(detail["屬性 #4（boolean）"], { before: true, after: false });
});

const invalid = { code: "ATTRIBUTE_VALUE_INVALID" };
test("FR-025 rejects malformed values and options from another attribute", async () => {
  for (const [data_type, value] of [
    ["text", " "], ["long_text", "字".repeat(21846)], ["boolean", "false"], ["date", -1],
    ["decimal", 2], ["decimal", "1e3"], ["decimal", "1.0000001"], ["decimal", "123456789012345"],
    ["single_option", "1"], ["single_option", 1]
  ]) {
    const { apply, writes } = fixture([{ id: 1, data_type }], [{ attributeId: 2, id: 1 }]);
    await assert.rejects(apply([{ attributeId: 1, value }]), invalid);
    assert.equal(writes.length, 0);
  }
});

test("FR-025 rejects missing category, ineligible, malformed and duplicate IDs", async () => {
  const change = { attributeId: 1, value: "新值" };
  const { apply, writes } = fixture([]);
  await assert.rejects(apply([change]), invalid);
  await assert.rejects(apply([change], { categoryId: null }), invalid);
  await assert.rejects(apply([change, change]), invalid);
  await assert.rejects(apply([{ ...change, attributeId: "1" }]), invalid);
  assert.equal(writes.length, 0);
});

test("FR-025 explicit null clears only the selected value and protects active required fields", async () => {
  const { apply, writes, detail } = fixture([{ id: 5, name: "成分", data_type: "text", required_for_activation: 1, value_text: "水" }]);
  const changes = [{ attributeId: 5, value: null }];
  await assert.rejects(apply(changes), invalid);
  assert.equal(writes.length, 0);
  await apply(changes, { active: false });
  assert.match(writes[0].sql, /DELETE FROM item_attribute_values/);
  assert.deepEqual(writes[0].params, [7, 5]);
  assert.deepEqual(detail["屬性 #5（成分）"], { before: "水", after: null });
});
