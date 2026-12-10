import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import { up as createTransfers } from "../../database/migrations/0064_create_inventory_transfers.js";
import { up as createCosts } from "../../database/migrations/0130_create_inventory_cost.js";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { PERMISSION_CATALOGUE } from "../../src/modules/authorization/permissionCatalogue.js";
import { readInventoryValuation } from "../../src/modules/inventory/inventoryValuation.js";
import { inventoryNativeFixture } from "../fulfillment/inventoryNativeFixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function valuationFixture(t) {
  const f = await inventoryNativeFixture(t);
  await createTransfers(f.db);
  await createCosts(f.db);
  const secondWarehouse = await f.insert(
    "INSERT INTO inventory_warehouses(warehouse_code,normalized_code,warehouse_name,created_at,updated_at) VALUES ('SECOND','second','Second',1,1)"
  );
  const secondBin = await f.insert(
    "INSERT INTO inventory_bins(warehouse_id,bin_code,normalized_code,created_at,updated_at) VALUES (?,'B','b',1,1)", [secondWarehouse]
  );
  await f.db.execute("UPDATE item_skus SET tracking_policy='batch' WHERE id=?", [f.skuId]);
  const firstLot = await f.insert(`INSERT INTO inventory_lots
    (sku_id,lot_number,normalized_lot_number,first_receipt_date,sku_code_snapshot,created_at)
    VALUES (?,'LOT-A','LOT-A','2026-10-01','SYN',1)`, [f.skuId]);
  const lot = await f.insert(`INSERT INTO inventory_lots
    (sku_id,lot_number,normalized_lot_number,first_receipt_date,sku_code_snapshot,created_at)
    VALUES (?,'=LOT','=LOT','2026-10-01','SYN',1)`, [f.skuId]);
  await f.db.execute("UPDATE inventory_stock_balances SET on_hand_quantity=1,lot_id=? WHERE id=?", [firstLot, f.balanceId]);
  await f.db.execute(`INSERT INTO inventory_stock_balances
    (warehouse_id,bin_id,sku_id,lot_id,stock_status,on_hand_quantity,created_at,updated_at)
    VALUES (?,?,?,?,'DAMAGED',1,1,1)`, [secondWarehouse, secondBin, f.skuId, lot]);
  const { operationId } = await f.operations.claim(f.db, {
    commandType: "TRANSFER_CREATE",
    source: { module: "INVENTORY", documentType: "TRANSFER", documentId: "1", eventId: "valuation-transfer" },
    payload: { source: "valuation fixture" }, actorUserId: f.actor.userId, actorLabel: "Synthetic", createdAt: 1
  });
  const transfer = await f.insert(`INSERT INTO inventory_transfers
    (transfer_number,source_warehouse_id,destination_warehouse_id,status,create_operation_id,created_at,updated_at)
    VALUES ('VAL-1',?,?,'IN_TRANSIT',?,1,1)`, [f.warehouseId, secondWarehouse, operationId]);
  await f.db.execute(`INSERT INTO inventory_transfer_lines
    (transfer_id,line_number,sku_id,lot_id,source_bin_id,dispatch_stock_status,quantity,in_transit_quantity,sku_code_snapshot,lot_number_snapshot)
    VALUES (?,1,?,?,?,'AVAILABLE',1,1,'SYN','=LOT')`, [transfer, f.skuId, lot, f.binId]);
  await f.db.execute("INSERT INTO inventory_cost_pools(sku_id,costed_quantity,value_hkd,updated_at) VALUES (?,3,'1.0000',1)", [f.skuId]);
  return f;
}

nativeTest("Inventory valuation uses company unit cost, includes transit and reconciles only without warehouse or lot filters", async t => {
  const f = await valuationFixture(t);
  const full = await readInventoryValuation(f.db, {});
  assert.deepEqual(full.items.map(({ rowType, warehouseCode, lotNumber, quantity, unitCostHkd, valueHkd }) =>
    [rowType, warehouseCode, lotNumber, quantity, unitCostHkd, valueHkd]), [
    ["ON_HAND", "SECOND", "=LOT", "1", "0.3333", "0.3333"],
    ["ON_HAND", "SYN", "LOT-A", "1", "0.3333", "0.3333"],
    ["IN_TRANSIT", null, null, "1", "0.3333", "0.3333"],
    ["ROUNDING", null, null, null, null, "0.0001"],
    ["SKU_TOTAL", null, null, "3", null, "1.0000"]
  ]);
  assert.equal(full.totalValueHkd, "1.0000");
  assert.deepEqual(await readInventoryValuation(f.db, { skuCode: "SYN", page: 2, pageSize: 2 }), {
    items: full.items.slice(2, 4), total: 5, totalValueHkd: "1.0000"
  });
  for (const filters of [{ warehouseCode: "SECOND" }, { lotNumber: "=LOT" }, { warehouseCode: "SECOND", lotNumber: "=LOT" }]) {
    assert.deepEqual(await readInventoryValuation(f.db, filters), {
      items: full.items.slice(0, 1), total: 1, totalValueHkd: "0.3333"
    });
  }
  assert.deepEqual(await readInventoryValuation(f.db, { warehouseCode: "SYN", lotNumber: "=LOT" }), {
    items: [], total: 0, totalValueHkd: "0.0000"
  });

  await f.db.execute("UPDATE inventory_cost_pools SET value_hkd='2.0000' WHERE sku_id=?", [f.skuId]);
  const negative = await readInventoryValuation(f.db, {});
  assert.equal(negative.items.find(row => row.rowType === "ROUNDING").valueHkd, "-0.0001");
  assert.equal(negative.totalValueHkd, "2.0000");

  await f.db.execute("UPDATE inventory_cost_pools SET costed_quantity=2 WHERE sku_id=?", [f.skuId]);
  await assert.rejects(readInventoryValuation(f.db, {}), { code: "INVENTORY_VALUATION_POOL_MISMATCH" });
  await assert.rejects(readInventoryValuation(f.db, { warehouseCode: "SECOND" }), { code: "INVENTORY_VALUATION_POOL_MISMATCH" });
});

nativeTest("Inventory valuation page, totals and rounding use one statement snapshot while another connection commits", async t => {
  const connections = [];
  t.after(async () => { await Promise.all(connections.map(connection => connection.end())); });
  const f = await valuationFixture(t);
  const writer = await mysql.createConnection({ ...f.options, database: f.name });
  connections.push(writer);
  const blocker = await mysql.createConnection(f.options);
  connections.push(blocker);
  const lockName = `valuation-${f.name}`;
  const [[lock]] = await blocker.execute("SELECT GET_LOCK(?,0) AS acquired", [lockName]);
  assert.equal(lock.acquired, 1);
  const readerId = f.db.threadId;
  const before = await readInventoryValuation(f.db, {});
  await writer.beginTransaction();
  await writer.execute("UPDATE inventory_stock_balances SET on_hand_quantity=2 WHERE id=?", [f.balanceId]);
  await writer.execute("UPDATE inventory_cost_pools SET costed_quantity=4,value_hkd='2.0000' WHERE sku_id=?", [f.skuId]);

  // Pause the real compiled SELECT in its final projection, after it reads its first report row.
  const reader = {
    query(sql, parameters) {
      const original = "r.row_type, r.sku_code, r.warehouse_code, r.lot_number";
      assert.ok(sql.includes(original));
      return f.db.query(sql.replace(original, `r.row_type, r.sku_code, r.warehouse_code, r.lot_number,
          CASE WHEN r.row_type = 'ON_HAND' THEN GET_LOCK(${blocker.escape(lockName)}, 8) END AS test_pause`), parameters);
    }
  };
  const observed = readInventoryValuation(reader, {});
  void observed.catch(() => {});
  try {
    const deadline = Date.now() + 4_000;
    let waiting = false;
    while (!waiting && Date.now() < deadline) {
      const [[row]] = await writer.execute("SELECT STATE FROM information_schema.PROCESSLIST WHERE ID=?", [readerId]);
      waiting = /user lock/i.test(row?.STATE ?? "");
      if (!waiting) await delay(20);
    }
    assert.equal(waiting, true, "reader must reach the barrier before committing the adjustment");
    await writer.commit();
  } finally {
    await blocker.execute("SELECT RELEASE_LOCK(?)", [lockName]);
  }

  const during = await observed;
  await f.db.execute("SELECT RELEASE_ALL_LOCKS()");
  assert.deepEqual(during, before);
  const after = await readInventoryValuation(f.db, {});
  assert.equal(after.totalValueHkd, "2.0000");
  assert.equal(after.items.find(row => row.warehouseCode === "SYN").quantity, "2");
  assert.equal(after.items.find(row => row.warehouseCode === "SECOND").valueHkd, "0.5000");
});

nativeTest("Inventory valuation HTTP enforces inventory.view and CSV matches the filtered report without executing label formulas", async t => {
  const runtime = {};
  t.after(async () => { await runtime.app?.shutdown("inventory_valuation_test_complete"); });
  const f = await valuationFixture(t);
  const bootstrap = await mysql.createConnection({ ...f.options, database: f.name, multipleStatements: true });
  try {
    for (const file of ["jwt.sql", "idempotency.sql", "scheduler.sql"]) {
      await bootstrap.query(await readFile(new URL(`../../database/framework/${file}`, import.meta.url), "utf8"));
    }
  } finally {
    await bootstrap.end();
  }
  await f.db.execute(
    `INSERT IGNORE INTO permissions (name,description,created_at) VALUES ${PERMISSION_CATALOGUE.map(() => "(?,?,1)").join(",")}`,
    PERMISSION_CATALOGUE.flatMap(({ name, description }) => [name, description])
  );
  const config = defaultConfigurationSource();
  const app = await createApplication({
    configurationSource: {
      ...config, application: { ...config.application, host: "127.0.0.1", port: 0 },
      database: { ...config.database, ...f.options, database: f.name }
    },
    handlerRegistryOptions: { moduleUrls: [new URL("../../src/handlers/inventory/reportHandlers.js", import.meta.url).href] }
  });
  runtime.app = app;
  const { url } = await app.start();
  const jwt = app.services.require("jwt");
  const subject = String(f.actor.userId);
  const issue = permissions => jwt.issue({ roles: f.actor.claimedRoles, permissions }, {
    subject, version: 0, authTime: Math.floor(Date.now() / 1000)
  });
  const denied = await issue(f.actor.claimedPermissions);
  const get = (suffix, token, query = {}) => fetch(`${url}/api/v1/inventory/valuation${suffix}?${new URLSearchParams(query)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  for (const suffix of ["", "/export"]) assert.equal((await get(suffix, denied)).status, 403);
  await f.db.execute(`INSERT INTO role_permissions(role_id,permission_id)
    SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.name=? AND p.name='inventory.view'`, [f.actor.claimedRoles[0]]);
  const viewer = await issue([...f.actor.claimedPermissions, "inventory.view"]);
  for (const suffix of ["", "/export"]) assert.equal((await get(suffix, viewer)).status, 403);
  for (const report of ["stocks", "movements"]) {
    const response = await fetch(`${url}/api/v1/inventory/reports/${report}`, {
      headers: { Authorization: `Bearer ${viewer}` }
    });
    assert.equal(response.status, 200, `${report} export must remain available with inventory.view`);
    assert.match(response.headers.get("content-disposition"), new RegExp(`inventory-${report}\\.csv`));
    await response.text();
  }
  await f.db.execute(`INSERT INTO role_permissions(role_id,permission_id)
    SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.name=? AND p.name='inventory.cost.view'`, [f.actor.claimedRoles[0]]);
  const allowed = await issue([...f.actor.claimedPermissions, "inventory.view", "inventory.cost.view"]);
  assert.equal((await get("", allowed, { pageSize: 101 })).status, 400);
  const filter = { lotNumber: "=LOT" };
  const report = await get("", allowed, filter);
  assert.equal(report.status, 200);
  assert.equal((await report.json()).data.totalValueHkd, "0.3333");
  const download = await get("/export", allowed, filter);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"), /inventory-valuation\.csv/);
  assert.deepEqual((await download.text()).trimEnd().split("\r\n"), [
    "rowType,skuCode,warehouseCode,lotNumber,quantity,unitCostHkd,valueHkd",
    "ON_HAND,SYN,SECOND,'=LOT,1,0.3333,0.3333",
    "TOTAL,,,,,,0.3333"
  ]);
  await f.db.execute("UPDATE inventory_cost_pools SET value_hkd='2.0000' WHERE sku_id=?", [f.skuId]);
  const fullCsv = await get("/export", allowed);
  assert.equal(fullCsv.status, 200);
  assert.match(await fullCsv.text(), /ROUNDING,SYN,,,,,-0\.0001\r\n/u);
  await f.db.execute("DELETE rp FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.name=? AND p.name='inventory.cost.view'", [f.actor.claimedRoles[0]]);
  for (const suffix of ["", "/export"]) assert.equal((await get(suffix, allowed)).status, 403);
});
