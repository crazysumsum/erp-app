import assert from "node:assert/strict";
import test from "node:test";
import { PreviewItemDeactivationHandler } from "../src/handlers/item-bulk/changeItemStatusBulkHandler.js";
import { ItemAdminService } from "../src/modules/item/ItemAdminService.js";

const target = { id: 1, version: 3 };
const full = ["item.mgmt", "inventory.view", "sales.view", "fulfillment.view"];
const unknown = { message: "無法核實，請交倉務或銷售核實" };
const none = { message: "查詢時點沒有命中" };

function fixture(permissions, { transfers = [], sales = [] } = {}) {
  const probes = [];
  const database = {
    async query(sql) {
      assert.match(sql, /^SELECT /u);
      assert.doesNotMatch(sql, /FOR (UPDATE|SHARE)/u);
      if (sql.includes("FROM users")) return [[{ username: "Synthetic" }]];
      if (sql.includes("FROM roles")) return [[]];
      if (sql.includes("FROM permissions")) return [permissions.map(name => ({ name }))];
      if (sql.includes("FROM item_skus")) return [[{ ...target, status: "active", sku_id: 1, sku_code: "SKU-A" }]];
      const transfer = sql.includes("FROM inventory_transfer_lines");
      probes.push(transfer ? "transfer" : "sales");
      const numbers = transfer ? transfers : sales;
      if (numbers instanceof Error) throw numbers;
      return [numbers.map(document_number => ({ sku_id: 1, document_number }))];
    }
  };
  const service = new ItemAdminService({ database, logger: { warn() {} }, time: { nowMs: () => 100 } });
  const input = { actorId: 5, claimedPermissions: [...permissions], claimedRoles: [], targetType: "sku", targets: [target] };
  return { service, input, probes };
}

test("FR-035 B: invisible segments are constant and never queried, including partial sales privileges", async () => {
  for (const permissions of [["item.mgmt"], ["item.mgmt", "sales.view"], ["item.mgmt", "fulfillment.view"],
    ["item.mgmt", "inventory.view"], ["item.mgmt", "sales.view", "fulfillment.view"], full]) {
    const canTransfer = permissions.includes("inventory.view");
    const canSales = permissions.includes("sales.view") && permissions.includes("fulfillment.view");
    for (const hits of [true, false]) {
      const f = fixture(permissions, { transfers: hits ? ["T2", "T1"] : [], sales: hits ? ["SO2", "SO1"] : [] });
      assert.deepEqual(await f.service.previewDeactivation(f.input), {
        queriedAt: 100,
        skus: [{
          skuCode: "SKU-A",
          transfers: canTransfer ? (hits ? { numbers: ["T1", "T2"] } : none) : { message: "請交倉務核實在途調撥" },
          salesOrders: canSales ? (hits ? { numbers: ["SO1", "SO2"] } : none) : { message: "請交銷售核實尚未出貨的分配" }
        }]
      });
      assert.deepEqual(f.probes, [...(canTransfer ? ["transfer"] : []), ...(canSales ? ["sales"] : [])]);
    }
  }
});

test("FR-035 B: unavailable tables, failed probes and unlinked allocations cannot produce a false negative", async () => {
  const f = fixture(full, { transfers: Object.assign(new Error("private"), { code: "ER_NO_SUCH_TABLE" }), sales: [null, "SO1"] });
  const { skus } = await f.service.previewDeactivation(f.input);
  assert.deepEqual(skus, [{ skuCode: "SKU-A", transfers: unknown, salesOrders: { ...unknown, numbers: ["SO1"] } }]);
  const other = fixture(full, { sales: new Error("private") });
  assert.deepEqual((await other.service.previewDeactivation(other.input)).skus, [{ skuCode: "SKU-A", transfers: none, salesOrders: unknown }]);
});

test("FR-035 B: require current item.mgmt and reject an entire stale batch before document probes", async () => {
  const denied = fixture(["item.view"]);
  await assert.rejects(denied.service.previewDeactivation(denied.input), { statusCode: 403 });
  const f = fixture(full);
  await assert.rejects(f.service.previewDeactivation({ ...f.input, claimedPermissions: ["item.mgmt"] }), { publicCode: "PERMISSION_STALE" });
  await assert.rejects(f.service.previewDeactivation({ ...f.input, targets: [target, { id: 2, version: 1 }] }), { publicCode: "VERSION_CONFLICT" });
  assert.deepEqual(f.probes, []);
});

test("FR-035 B: require fresh POST reads without an event or idempotent replay", () => {
  const { api } = PreviewItemDeactivationHandler;
  assert.equal(api.method, "POST");
  assert.equal(api.path, "/api/v1/item-bulk/status/deactivation-preview");
  assert.deepEqual(api.authorizationPolicies[0].options.permissions, ["item.mgmt"]);
  assert.equal(api.idempotency, undefined);
  assert.equal(api.requestSchema.body.additionalProperties, false);
  assert.deepEqual(Object.keys(api.requestSchema.body.properties), ["targetType", "targets"]);
  assert.equal(api.requestSchema.body.properties.targets.maxItems, 100);
});
