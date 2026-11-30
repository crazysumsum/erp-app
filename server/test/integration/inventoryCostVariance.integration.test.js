import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { up as createDevices } from "../../database/migrations/0004_add_device_binding_tables.js";
import { up as createStocktakes } from "../../database/migrations/0065_create_inventory_stocktakes.js";
import { up as createCosts } from "../../database/migrations/0130_create_inventory_cost.js";
import { InventoryPostingService } from "../../src/modules/inventory/InventoryPostingService.js";
import { InventoryStocktakeService } from "../../src/modules/inventory/InventoryStocktakeService.js";
import { normalizeAdjustmentCommand } from "../../src/modules/inventory/inventoryAdjustmentPosting.js";
import { issueInventoryHighRiskContext } from "../../src/modules/inventory/inventoryHighRiskContext.js";
import { normalizeReversalCommand } from "../../src/modules/inventory/inventoryReversalPosting.js";
import { inventoryCommandFixture } from "../../test-support/inventoryFixtures.js";
import { inventoryNativeFixture } from "../fulfillment/inventoryNativeFixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

nativeTest("Inventory adjustment, reversal and Stocktake keep cost records aligned with physical stock", async t => {
  const f = await inventoryNativeFixture(t);
  for (const migrate of [createDevices, createStocktakes, createCosts]) await migrate(f.db);
  await f.db.query(await readFile(new URL("../../database/framework/jwt.sql", import.meta.url), "utf8"));
  await f.db.query("INSERT INTO fr_schema_migrations VALUES ('migrations/0130_create_inventory_cost.js',1)");
  const actor = { ...f.actor, claimedPermissions: ["inventory.view", "inventory.adjust", "inventory.operation"] };
  await f.db.execute(`INSERT INTO role_permissions (role_id, permission_id)
    SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.name=? AND p.name IN (?,?,?)`,
  [actor.claimedRoles[0], ...actor.claimedPermissions]);
  actor.claimedPermissions.push(...f.actor.claimedPermissions);
  const deviceId = "a".repeat(64);
  const publicKey = Buffer.from("synthetic-cost-test-device");
  const device = await f.insert(
    "INSERT INTO user_devices (user_id,device_id,public_key,status,requested_at) VALUES (?,?,?,'approved',1)",
    [actor.userId, deviceId, publicKey]);
  const stock = new InventoryStocktakeService(f), posting = new InventoryPostingService(f);
  const skuId = Number(f.skuId), warehouseId = Number(f.warehouseId), binId = Number(f.binId);
  const secondBinId = Number(await f.insert(
    "INSERT INTO inventory_bins (warehouse_id,bin_code,normalized_code,created_at,updated_at) VALUES (?,'B','b',1,1)",
    [warehouseId]));
  await f.db.execute("UPDATE inventory_stock_balances SET on_hand_quantity=15 WHERE id=?", [f.balanceId]);
  await f.db.execute(`INSERT INTO inventory_stock_balances
    (warehouse_id,bin_id,sku_id,stock_status,on_hand_quantity,fifo_anchor_date,created_at,updated_at)
    VALUES (?,?,?,'AVAILABLE',5,'2026-10-01',1,1)`, [warehouseId, secondBinId, skuId]);
  await f.db.execute("INSERT INTO inventory_cost_pools (sku_id,costed_quantity,value_hkd,updated_at) VALUES (?,20,'25.0000',1)", [skuId]);
  await f.db.execute(`INSERT INTO inventory_cost_entries
    (sku_id,entry_kind,quantity_delta,value_delta_hkd,unit_cost_source,pool_quantity_after,pool_value_after_hkd,posted_at)
    VALUES (?,'ENABLEMENT',20,'25.0000','ENABLEMENT_FILE',20,'25.0000',1)`, [skuId]);

  function command(purpose, documentType, payload, permission = "inventory.adjust") {
    const eventId = randomUUID();
    return inventoryCommandFixture({ actor, authorization: { purpose, requiredCallerPermission: permission },
      source: { module: "INVENTORY", documentType, documentId: eventId, eventId }, correlationId: eventId, payload });
  }

  function proof(input, path, id) {
    const now = f.time.nowMs();
    return issueInventoryHighRiskContext({
      method: "POST", apiRoute: { path, authType: "jwt-device-password" },
      ...(id === undefined ? {} : { input: { params: { id: String(id) } } }),
      auth: { type: "jwt-device-password", claims: {
        sub: String(actor.userId), roles: actor.claimedRoles, permissions: actor.claimedPermissions,
        did: deviceId, auth_time: now / 1000, exp: now / 1000 + 900, ver: 0
      }, deviceBinding: { id: Number(device), user_id: actor.userId, device_id: deviceId, public_key: publicKey, status: "approved" } },
      get: () => String(now)
    }, input, { time: f.time, signatureMaxSkewSeconds: 60, sessionMaxAgeSeconds: 3600, clockToleranceSeconds: 0 });
  }

  async function costForOperation(operationId) {
    return (await f.db.execute(`SELECT e.id,e.movement_id,e.entry_kind,e.quantity_delta,e.value_delta_hkd,
      e.original_entry_id,e.original_value_hkd,e.unit_cost_source
      FROM inventory_cost_entries e JOIN inventory_movements m ON m.id=e.movement_id
      WHERE m.operation_request_id=? ORDER BY e.id`, [operationId]))[0];
  }

  async function assertPool(quantity, value) {
    const [[pool]] = await f.db.execute("SELECT costed_quantity,value_hkd FROM inventory_cost_pools WHERE sku_id=?", [skuId]);
    const [[physical]] = await f.db.execute("SELECT SUM(on_hand_quantity) AS total FROM inventory_stock_balances WHERE sku_id=?", [skuId]);
    assert.deepEqual([pool.costed_quantity, pool.value_hkd, Number(physical.total)], [quantity, value, quantity]);
  }

  const adjustment = normalizeAdjustmentCommand(f.db, command("adjustment.post", "ADJUSTMENT", {
    direction: "IN", warehouseId, binId, skuId, stockStatus: "AVAILABLE", expectedBalanceVersion: 1,
    reasonCategory: "COUNT_GAIN", reasonText: "Synthetic cost variance", quantity: 4, uomId: Number(f.uomId)
  }), "adjustment.post");
  const adjusted = await posting.postAdjustment(adjustment, proof(adjustment, "/api/v1/inventory/adjustments"));
  const adjustmentCosts = await costForOperation(adjusted.operationId);
  assert.deepEqual(adjustmentCosts.map(row => [row.entry_kind, row.quantity_delta, row.value_delta_hkd, row.unit_cost_source]),
    [["ADJUSTMENT_IN", 4, "5.0000", "POOL"]]);
  await assertPool(24, "30.0000");

  const [original] = adjustmentCosts;
  const reversal = normalizeReversalCommand(f.db, command("movement.reverse", "REVERSAL", {
    movementId: original.movement_id, reasonText: "Synthetic adjustment reversal",
    expectedBalances: [{ balanceId: Number(f.balanceId), expectedVersion: 2 }]
  }));
  const reversed = await posting.reverseMovement(reversal, proof(reversal, "/api/v1/inventory/movements/:id/reverse", original.movement_id));
  const reversalCosts = await costForOperation(reversed.operationId);
  assert.deepEqual(reversalCosts.map(row => [row.entry_kind, row.quantity_delta, row.value_delta_hkd, row.original_entry_id,
    row.original_value_hkd, row.unit_cost_source]), [["ADJUSTMENT_IN_REVERSAL", -4, "-5.0000", original.id, "5.0000", "ORIGINAL"]]);
  await assertPool(20, "25.0000");

  const count = (action, payload) => command(`stocktake.${action}`, "STOCKTAKE", payload, "inventory.operation");
  const draft = await stock.create(count("create", { warehouseId, binIds: [binId, secondBinId] }));
  const started = await stock.start(count("start", { stocktakeId: draft.id, expectedVersion: draft.version }));
  const [lines] = await f.db.execute("SELECT id, bin_id, version FROM inventory_stocktake_lines WHERE stocktake_id=? ORDER BY id", [draft.id]);
  assert.equal(lines.length, 2);
  await stock.saveCounts(count("count", { stocktakeId: draft.id, lines: lines.map(line => ({
    lineId: line.id, expectedVersion: line.version, countedQuantity: line.bin_id === binId ? 17 : 2
  })) }));
  const ready = await stock.ready(count("ready", { stocktakeId: draft.id, expectedVersion: started.version }));
  const post = command("stocktake.post", "STOCKTAKE", { stocktakeId: draft.id, expectedVersion: ready.version, reason: "Synthetic mixed variance" });
  const posted = await stock.post(post, proof(post, "/api/v1/inventory/stocktakes/:id/post", draft.id));
  const stocktakeCosts = await costForOperation(posted.operationId);
  assert.deepEqual(stocktakeCosts.map(row => [row.entry_kind, row.quantity_delta, row.value_delta_hkd, row.unit_cost_source]),
    [["ADJUSTMENT_IN", 2, "2.5000", "POOL"], ["ADJUSTMENT_OUT", -3, "-3.7500", "POOL"]]);
  await assertPool(19, "23.7500");
});
