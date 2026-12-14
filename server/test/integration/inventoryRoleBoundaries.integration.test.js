import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { InventoryOperationService } from "../../src/modules/inventory/InventoryOperationService.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";
import { createTestDevice } from "../../test-support/testDevice.js";
import { nativeDatabase } from "../fulfillment/nativeDatabase.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const inventory = "/api/v1/inventory";
const view = "inventory.view";
const operation = "inventory.operation";
const management = "inventory.mgmt";
const adjustment = "inventory.adjust";
const migrate = fileURLToPath(new URL("../../scripts/migrate.js", import.meta.url));

function source(documentType) {
  const eventId = randomUUID();
  return { module: "INVENTORY", documentType, documentId: eventId, eventId };
}

integrationTest("Inventory role boundaries on real Warehouse, Bin, Trace and signed stock operations", async t => {
  const runtime = {};
  const f = await nativeDatabase(t, { beforeClose: () => runtime.app?.shutdown("inventory_role_boundaries") });
  await promisify(execFile)(process.execPath, [migrate], {
    env: { ...process.env, DB_NAME: f.name, DB_USER: f.options.user, DB_PASSWORD: f.options.password ?? "" }, timeout: 60_000
  });
  const config = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: {
    ...config, application: { ...config.application, host: "127.0.0.1", port: 0 },
    database: { ...config.database, ...f.options, database: f.name }
  } });
  runtime.app = app;
  const { url } = await app.start();
  const now = Date.now();
  const insert = async (table, row) => Number((await f.db.query(`INSERT INTO ${table} SET ?`, [row]))[0].insertId);
  const actor = async (name, permissions, signed = false) => {
    const role = await insert("roles", { name, created_at: now });
    for (const permission of permissions) {
      const [result] = await f.db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?",
        [role, permission]);
      assert.equal(result.affectedRows, 1, permission);
    }
    const password = randomUUID();
    const id = await insert("users", { username: name, password_hash: signed ? await hashPassword(password) : "synthetic",
      display_name: name, created_at: now, updated_at: now });
    await insert("user_roles", { user_id: id, role_id: role });
    const device = signed ? await createTestDevice() : null;
    if (device) await insert("user_devices", { user_id: id, device_id: device.deviceId, status: "approved",
      public_key: device.publicKeyDer, requested_at: now });
    const subject = String(id);
    const version = await app.services.require("tokenRevocation").currentVersion(subject);
    const token = await app.services.require("jwt").issue({ roles: [name], permissions, ...(device && { did: device.deviceId }) },
      { subject, version, authTime: Math.floor(now / 1000) });
    return { id, token, device, password };
  };
  const viewer = await actor("viewer", [view]), operator = await actor("operator", [view, operation], true);
  const manager = await actor("manager", [view, management], true), adjuster = await actor("adjuster", [view, adjustment], true);
  const allocationManager = await actor("allocation-manager", [view, operation, management]);
  const call = async (person, path, input, strong = false) => {
    const method = input ? "POST" : "GET";
    const body = input ? JSON.stringify(strong ? { ...input, password: person.password } : input) : undefined;
    const headers = person ? { Authorization: `Bearer ${person.token}` } : {};
    if (body) Object.assign(headers, { "Content-Type": "application/json", "Idempotency-Key": input.source?.eventId ?? randomUUID() });
    if (strong) Object.assign(headers, await person.device.headers({ method, path, body, token: person.token }));
    const response = await fetch(url + path, { method, headers, body });
    return { status: response.status, body: await response.json() };
  };
  const expectStatus = async (status, ...args) => {
    const result = await call(...args);
    assert.equal(result.status, status, `${args[1]} ${JSON.stringify(result.body)}`);
    if (status === 403) assert.equal(result.body.error.code, "Forbidden");
    return result.body.data;
  };

  const timestamps = { created_at: now, updated_at: now };
  const warehouse = code => insert("inventory_warehouses", { warehouse_code: code, normalized_code: code,
    warehouse_name: code, ...timestamps });
  const warehouseId = await warehouse("ROLE-A"), destinationWarehouseId = await warehouse("ROLE-B");
  const binId = await insert("inventory_bins", { warehouse_id: warehouseId, bin_code: "MAIN", normalized_code: "MAIN", ...timestamps });
  const uomId = await insert("item_uoms", { code: "ROLE-EA", name: "Each", ...timestamps });
  const itemId = await insert("items", { name: "Role matrix item", status: "active", ...timestamps });
  const skuId = await insert("item_skus", { item_id: itemId, sku_code: "ROLE-SKU", sku_name: "Role matrix SKU",
    tracking_policy: "batch_expiry", inventory_tracked: 1, purchasable: 1, sellable: 1, status: "active", ...timestamps });
  await insert("item_sku_uoms", { sku_id: skuId, uom_id: uomId, to_base_factor: 1, is_base: 1, ...timestamps });
  const day = offset => new Date(now + offset * 86_400_000).toISOString().slice(0, 10);
  const lotBalance = async (name, delta) => {
    const lotId = await insert("inventory_lots", { sku_id: skuId, lot_number: name, normalized_lot_number: name,
      expiry_date: day(delta), first_receipt_date: day(-2), sku_code_snapshot: "ROLE-SKU", created_at: now });
    const balanceId = await insert("inventory_stock_balances", { warehouse_id: warehouseId, bin_id: binId, sku_id: skuId,
      lot_id: lotId, stock_status: "AVAILABLE", on_hand_quantity: 5, fifo_anchor_date: day(-2), ...timestamps });
    return { lotId, balanceId };
  };
  const early = await lotBalance("ROLE-EARLY", 10), late = await lotBalance("ROLE-LATE", 20);
  await insert("inventory_cost_entries", { sku_id: skuId, entry_kind: "ENABLEMENT", quantity_delta: 10, value_delta_hkd: "10.0000",
    unit_cost_source: "ENABLEMENT_FILE", pool_quantity_after: 10, pool_value_after_hkd: "10.0000", posted_at: now });
  await insert("inventory_cost_pools", { sku_id: skuId, costed_quantity: 10, value_hkd: "10.0000", updated_at: now });
  await insert("inventory_stock_controls", { warehouse_id: warehouseId, sku_id: skuId, reserved_quantity: 2, ...timestamps });
  const operations = new InventoryOperationService();
  const reserved = await operations.claim(f.db, { commandType: "RESERVATION_CREATE", source: source("RESERVATION"),
    payload: { rng: "synthetic reservation" }, actorUserId: operator.id, actorLabel: "operator", createdAt: now });
  const reservationId = await insert("inventory_reservations", { create_operation_id: reserved.operationId, warehouse_id: warehouseId,
    sku_id: skuId, original_quantity: 2, outstanding_quantity: 2, purpose: "SALE", status: "ACTIVE", ...timestamps });
  await operations.complete(f.db, { operationId: reserved.operationId, resultType: "RESERVATION", resultId: String(reservationId),
    resultSummary: { reservationId }, completedAt: now });
  const warehousePath = `${inventory}/warehouses/${warehouseId}`, binPath = `${warehousePath}/bins/${binId}`;
  const transferBody = () => ({ source: source("TRANSFER"), sourceWarehouseId, destinationWarehouseId,
    lines: [{ skuId, sourceBinId: binId, lotId: early.lotId, stockStatus: "AVAILABLE", quantity: 1 }] });
  const sourceWarehouseId = warehouseId;
  const transferPath = inventory + "/transfers";
  const transfer = await expectStatus(200, operator, transferPath + "/create", transferBody());
  const updateWarehouse = { warehouseCode: "ROLE-A", warehouseName: "Reviewed warehouse", address: null, description: "Synthetic", version: 1 };
  const updateBin = { binCode: "MAIN", binName: "Reviewed bin", description: "Synthetic", version: 1 };
  const adjustBody = version => ({ source: source("ADJUSTMENT"), direction: "OUT", balanceId: early.balanceId,
    expectedBalanceVersion: version, quantity: 1, uomId, reasonCategory: "DAMAGE", reasonText: "Synthetic stock inspection" });
  const statusBody = version => ({ source: source("STATUS_TRANSFER"), sourceBalanceId: early.balanceId, destinationStatus: "QUARANTINED",
    expectedSourceVersion: version, expectedDestinationVersion: null, quantity: 1, uomId, reasonText: "Synthetic stock inspection" });
  const allocate = () => ({ source: source("ALLOCATION"), version: 1, allocations: [{ balanceId: late.balanceId, expectedVersion: 1, quantity: 1 }],
    overrideReason: "Synthetic departure from the earliest expiry" });
  const allocationPath = `${inventory}/reservations/${reservationId}/allocations/create`;
  const read = async (sql, args) => (await f.db.query(sql, args))[0];
  const snapshot = async () => ({
    warehouse: await read("SELECT * FROM inventory_warehouses WHERE id = ?", [warehouseId]),
    bin: await read("SELECT * FROM inventory_bins WHERE id = ?", [binId]),
    transfers: await read("SELECT * FROM inventory_transfers WHERE source_warehouse_id = ? ORDER BY id", [warehouseId]),
    balances: await read("SELECT * FROM inventory_stock_balances WHERE sku_id = ? ORDER BY id", [skuId]),
    movements: await read("SELECT * FROM inventory_movements WHERE sku_id = ? ORDER BY id", [skuId]),
    cost: await read("SELECT * FROM inventory_cost_pools WHERE sku_id = ?", [skuId]),
    allocations: await read("SELECT * FROM inventory_allocations WHERE reservation_id = ? ORDER BY id", [reservationId])
  });

  const adjusted = await expectStatus(200, adjuster, inventory + "/adjustments", adjustBody(1), true);
  const movementId = (await read("SELECT id FROM inventory_movements WHERE operation_request_id = ?", [adjusted.operationId]))[0].id;
  await expectStatus(401, null, inventory + "/stocks");
  await expectStatus(401, null, `${inventory}/movements/${movementId}`);
  for (const path of [warehousePath, binPath, inventory + "/lots", `${inventory}/movements/${movementId}`,
    `${inventory}/reservations/${reservationId}`, `${transferPath}/${transfer.id}`]) await expectStatus(200, viewer, path);
  const before = await snapshot();
  await expectStatus(403, viewer, transferPath + "/create", transferBody());
  await expectStatus(403, operator, warehousePath + "/update", updateWarehouse);
  await expectStatus(403, operator, binPath + "/update", updateBin);
  for (const person of [operator, manager]) {
    await expectStatus(403, person, inventory + "/adjustments", adjustBody(2), true);
    await expectStatus(403, person, inventory + "/status-transfers", statusBody(2), true);
  }
  await expectStatus(403, manager, allocationPath, allocate());
  const override = await call(allocationManager, allocationPath, allocate());
  assert.equal(override.status, 403, JSON.stringify(override.body));
  assert.equal(override.body.error.code, "FEFO_OVERRIDE_DENIED");
  for (const [name, permission, ownPage] of [
    ["sales", "sales.view", "/api/v1/sales-orders"],
    ["fulfillment", "fulfillment.view", "/api/v1/fulfillments"],
    ["purchasing", "purchasing.view", "/api/v1/purchase-orders"]
  ]) {
    const downstream = await actor(name, [permission]);
    await expectStatus(200, downstream, ownPage);
    await expectStatus(403, downstream, warehousePath);
    await expectStatus(403, downstream, transferPath + "/create", transferBody());
  }
  assert.deepEqual(await snapshot(), before);
  await expectStatus(200, manager, warehousePath + "/update", updateWarehouse);
  await expectStatus(200, manager, binPath + "/update", updateBin);
  await expectStatus(200, adjuster, inventory + "/status-transfers", statusBody(2), true);
  assert.deepEqual((await snapshot()).balances.filter(row => Number(row.lot_id) === early.lotId)
    .map(row => [row.stock_status, Number(row.on_hand_quantity)]), [["AVAILABLE", 3], ["QUARANTINED", 1]]);
  t.diagnostic("FR-082, SEC-001/002/003/004/007: native role isolation, real device proofs, FEFO denial and zero stock changes for denied operations");
});
