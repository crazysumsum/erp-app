import assert from "node:assert/strict";
import test from "node:test";
import { ItemAdminService } from "../src/modules/item/ItemAdminService.js";

test("Direct activation checks every selected UOM against its current status", async () => {
  const writes = [];
  const tx = {
    async query(sql) {
      if (sql.includes("FROM users")) return [[{ username: "synthetic" }]];
      if (sql.includes("FROM roles")) return [[]];
      if (sql.includes("FROM permissions")) return [[{ name: "item.mgmt" }]];
      if (sql.includes("FROM item_categories")) return [[{ id: 1, status: "active", childCount: 0 }]];
      assert.match(sql, /FROM item_uoms/);
      return [[{ id: 1, status: "active" }, { id: 2, status: sql.includes("FOR SHARE") ? "inactive" : "active" }]];
    },
    async execute(sql) {
      writes.push(sql);
      return [{ insertId: writes.length }];
    }
  };
  const service = new ItemAdminService({
    database: { withTransaction: work => work(tx) }, logger: {}, time: { nowMs: () => 1 }
  });
  service.getItem = async () => ({ status: "active" });
  await assert.rejects(service.createItem({
    actorId: 1, claimedRoles: [], claimedPermissions: ["item.mgmt"],
    item: { name: "Test", productType: "standard", categoryId: 1 },
    skus: [{
      skuCode: "UOM-TEST", skuName: "Test", suggestedPriceAmount: "5.0000",
      uoms: [{ uomId: 1, isBase: true, toBaseFactor: 1 }, { uomId: 2, toBaseFactor: 12 }]
    }],
    activate: true, activationReason: "Test activation"
  }), { statusCode: 409, publicCode: "ITEM_CATALOG_DEPENDENCY_INACTIVE", publicDetails: { type: "uom", id: 2 } });
  assert.ok(!writes.some(sql => /UPDATE |INSERT INTO item_audit_logs/.test(sql)));
});
