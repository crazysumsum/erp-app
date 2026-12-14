import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import { parse } from "csv-parse/sync";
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
  return { ...f, firstLot, lot, secondWarehouse, secondBin };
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

async function assertQuantityReports(f, get, today, t) {
  const { skuId, lot, firstLot, secondWarehouse, secondBin } = f;
  const day = offset => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  await f.db.execute("UPDATE inventory_lots SET expiry_date = ? WHERE id = ?", [day(2), lot]);
  await f.db.execute("UPDATE inventory_lots SET expiry_date = ? WHERE id = ?", [day(3), firstLot]);
  await f.db.execute("UPDATE item_skus SET sku_name = '=Literal' WHERE id = ?", [skuId]);
  await f.db.execute(`INSERT INTO inventory_stock_balances
    (warehouse_id, bin_id, sku_id, lot_id, stock_status, on_hand_quantity, fifo_anchor_date, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'AVAILABLE', 7, '2026-10-01', 1, 1), (?, ?, ?, ?, 'QUARANTINED', 2, NULL, 1, 1)`,
  [secondWarehouse, secondBin, skuId, lot, secondWarehouse, secondBin, skuId, lot]);
  await f.reservation("reports");
  const postedAt = Date.parse("2026-10-21T16:59:00Z");
  const insertMovement = async (timestamp, qty, sourceId) => {
    const { operationId } = await f.operations.claim(f.db, {
      commandType: "ADJUSTMENT_POST", source: { module: "INVENTORY", documentType: "ADJUSTMENT",
        documentId: sourceId, lineId: "1", eventId: randomUUID() },
      payload: { qty }, actorUserId: f.actor.userId, actorLabel: "Synthetic", createdAt: timestamp
    });
    const movementId = await f.insert(`INSERT INTO inventory_movements
      (movement_group_id,operation_request_id,movement_type,location_kind,warehouse_id,bin_id,sku_id,lot_id,stock_status,
       direction,quantity,balance_before,balance_after,balance_version_after,sku_code_snapshot,sku_name_snapshot,
       warehouse_code_snapshot,bin_code_snapshot,lot_number_snapshot,expiry_date_snapshot,posted_at,posted_by_label)
      VALUES (?,?,'ADJUSTMENT','BIN',?,?,?,?,'DAMAGED','IN',?,0,?,1,'SYN','=Literal','SECOND','B','=LOT',?,?,'Synthetic')`,
    [randomUUID(), operationId, secondWarehouse, secondBin, skuId, lot, qty, qty, day(2), timestamp]);
    await f.operations.complete(f.db, { operationId, resultType: "MOVEMENT_GROUP", resultId: movementId,
      resultSummary: { movementId }, completedAt: timestamp });
    return movementId;
  };
  const movementId = await insertMovement(postedAt, 1, "REPORT-1");
  await insertMovement(postedAt + 86_400_000, 3, "REPORT-2");
  const json = async (path, query) => {
    const response = await get(path, query);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.data;
  };
  const csv = async (path, query) => {
    const response = await get(`/reports/${path}`, query);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition"), new RegExp(`inventory-${path}\\.csv`));
    return parse(await response.text(), { bom: true });
  };
  const stockFilter = { warehouseId: secondWarehouse, binId: secondBin, skuId, lot: "=LOT", expiryTo: day(2), status: "DAMAGED" };
  const stock = await json("/stocks", { ...stockFilter, pageSize: 1 });
  assert.equal(stock.total, 1);
  assert.deepEqual((await json("/stocks", { ...stockFilter, pageSize: 1, page: 2 })).items, []);
  assert.equal((await json("/stocks", { ...stockFilter, status: "ALL" })).total, 3);
  assert.equal((await json("/stocks", { ...stockFilter, expiryTo: day(1) })).total, 0);
  const [bucket] = stock.items;
  assert.deepEqual(Object.keys(bucket).sort(), ["allocated", "balanceId", "baseUom", "bin", "bucketFree", "isExpired",
    "lot", "onHand", "sku", "stockStatus", "version", "warehouse"]);
  assert.deepEqual([bucket.sku.name, bucket.lot.number, bucket.stockStatus, bucket.onHand], ["=Literal", "=LOT", "DAMAGED", 1]);
  assert.deepEqual(await csv("stocks", stockFilter), [
    ["warehouseCode", "binCode", "skuCode", "skuName", "lotNumber", "expiryDate", "stockStatus", "baseUomCode", "onHand", "allocated", "bucketFree"],
    ["SECOND", "B", "SYN", "'=Literal", "'=LOT", day(2), "DAMAGED", "EA", "1", "0", String(bucket.bucketFree)]
  ]);
  const lots = await json("/lots", { skuId, expiryState: "WITHIN_DAYS", withinDays: 2 });
  assert.deepEqual(lots.items.map(row => [row.lotNumber, row.expiryDate, row.remainingLifeDays,
    row.availableOnHand, row.quarantined, row.damaged, row.totalOnHand]), [["=LOT", day(2), 2, 7, 2, 1, 10]]);
  assert.equal((await json("/lots", { skuId, expiryState: "WITHIN_DAYS", withinDays: 3 })).total, 2);
  const movementFilter = { skuId, warehouseId: secondWarehouse, lotId: lot, postedFrom: postedAt, postedTo: postedAt };
  const movements = await json("/movements", movementFilter);
  assert.deepEqual(movements.items.map(row => [row.movementId, row.stockStatus, row.quantity, row.postedAt, row.sku.name]),
    [[Number(movementId), "DAMAGED", 1, postedAt, "=Literal"]]);
  assert.deepEqual(Object.keys(movements.items[0]).sort(), ["balanceAfter", "balanceBefore", "balanceVersionAfter", "bin",
    "direction", "groupId", "locationKind", "lot", "movementId", "movementType", "operationId", "postedAt", "postedBy",
    "quantity", "sku", "source", "stockStatus", "warehouse"]);
  assert.deepEqual(await csv("movements", movementFilter), [
    ["movementId", "postedAtUtc", "movementType", "locationKind", "warehouseCode", "binCode", "skuCode", "skuName",
      "lotNumber", "expiryDate", "stockStatus", "direction", "baseQuantity", "balanceBefore", "balanceAfter",
      "sourceModule", "sourceDocumentType", "sourceDocumentId", "sourceLineId"],
    [movementId, "2026-10-21T16:59:00.000Z", "ADJUSTMENT", "BIN", "SECOND", "B", "SYN", "'=Literal", "'=LOT",
      day(2), "DAMAGED", "IN", "1", "0", "1", "INVENTORY", "ADJUSTMENT", "REPORT-1", "1"]
  ]);
  for (const path of ["/movements", "/reports/movements"]) {
    const reversed = await get(path, { postedFrom: postedAt + 1, postedTo: postedAt });
    assert.equal(reversed.status, 400);
    assert.equal((await reversed.json()).error.details.field, "postedFrom");
  }
  for (const path of ["/stocks", "/lots", "/movements", "/reservations"]) {
    const first = await json(path);
    assert.equal(first.page, 1);
    assert.equal(first.pageSize, 20);
    assert.ok(first.items.length > 0);
    const max = await json(path, { pageSize: 100 });
    assert.deepEqual(max, { ...first, pageSize: 100 });
    const oversized = await get(path, { pageSize: 101 });
    assert.equal(oversized.status, 400);
    assert.match((await oversized.json()).error.code, /VALIDATION|INVALID/u);
  }
  const [privateFields] = await f.db.query(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name IN ('inventory_stock_balances','inventory_lots','inventory_movements',
      'inventory_operation_requests','inventory_reservations','inventory_transfers')
      AND column_name REGEXP '(^|_)(credential|password|jwt|token|bank|iban|swift|payment|forecast)(_|$)'`);
  assert.deepEqual(privateFields, []);
  t.diagnostic("FR-111/115/116/117, SEC-009/014, NFR-002/013: native stock and movement CSV round-trip, lot boundary, paging and disclosure");
}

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
    handlerRegistryOptions: { moduleUrls: ["reportHandlers", "inquiryHandlers", "reservationInquiryHandlers"].map(name =>
      new URL(`../../src/handlers/inventory/${name}.js`, import.meta.url).href) }
  });
  runtime.app = app;
  const { url } = await app.start();
  const jwt = app.services.require("jwt");
  const subject = String(f.actor.userId);
  const issue = permissions => jwt.issue({ roles: f.actor.claimedRoles, permissions }, {
    subject, version: 0, authTime: Math.floor(Date.now() / 1000)
  });
  const denied = await issue(f.actor.claimedPermissions);
  const inventoryGet = (path, token, query = {}) => fetch(`${url}/api/v1/inventory${path}?${new URLSearchParams(query)}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  for (const path of ["/stocks", "/movements/1"]) assert.equal((await inventoryGet(path)).status, 401);
  for (const path of ["/reports/stocks", "/reports/movements"]) assert.equal((await inventoryGet(path, denied)).status, 403);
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
  const time = app.services.require("time");
  await assertQuantityReports(f, (path, query) => inventoryGet(path, viewer, query), time.fileDate(time.at(time.nowMs())), t);
});
