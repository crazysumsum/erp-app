import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { up as installCost } from "../../database/migrations/0130_create_inventory_cost.js";
import { InventoryInquiryService } from "../../src/modules/inventory/InventoryInquiryService.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { salesFulfillmentFixture } from "../sales/phase4/salesFulfillmentFixtures.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const root = "/api/v1/inventory";

function source(documentType) {
  const eventId = randomUUID();
  return { module: "INVENTORY", documentType, documentId: eventId, eventId };
}

async function fixture(t, handlers, permissions, { costed = false } = {}) {
  const f = await salesFulfillmentFixture(t, 5, { preflightConfiguration: true });
  const { db, s, f: { applicationSource, cleanup } } = f;
  const logs = await mkdtemp(path.join(tmpdir(), "inventory-must-"));
  t.after(() => rm(logs, { recursive: true, force: true }));

  for (const permission of permissions) {
    const [grant] = await db.execute(
      "INSERT INTO role_permissions(role_id, permission_id) SELECT ?, id FROM permissions WHERE name=?",
      [f.roleId, permission]
    );
    assert.equal(grant.affectedRows, 1);
  }
  await db.execute("UPDATE item_skus SET inventory_tracked=1, sellable=1 WHERE id=?", [s.skuId]);
  await db.execute("UPDATE inventory_warehouses SET normalized_code=UPPER(warehouse_code) WHERE id=?",
    [s.warehouseId]);
  const bins = [];
  for (const code of ["A", "B"]) {
    bins.push(await s.insert("inventory_bins", { warehouse_id: s.warehouseId, bin_code: code,
      normalized_code: code, status: "ACTIVE", created_at: s.now, updated_at: s.now }));
  }
  if (costed) {
    await installCost(db);
    await db.execute("INSERT INTO fr_schema_migrations(name, applied_at) VALUES (?, ?)",
      ["migrations/0130_create_inventory_cost.js", Date.now()]);
  }
  const logging = { ...applicationSource.logging, loggers: Object.fromEntries(
    Object.entries(applicationSource.logging.loggers)
      .map(([name, config]) => [name, { ...config, directory: path.join(logs, name) }])
  ) };
  const app = await createApplication({ configurationSource: { ...applicationSource, logging },
    handlerRegistryOptions: { moduleUrls: handlers.map(filename =>
      new URL(`../../src/handlers/inventory/${filename}.js`, import.meta.url).href) } });
  const nativeShutdown = cleanup.shutdown;
  cleanup.shutdown = async () => {
    try { await app.shutdown("inventory_must_evidence_complete"); } finally { await nativeShutdown(); }
  };
  const { url } = await app.start();
  const subject = String(f.userId);
  const version = await app.services.require("tokenRevocation").currentVersion(subject);
  const token = await app.services.require("jwt").issue(
    { roles: [f.label], permissions: [...f.permissions, ...permissions] },
    { subject, version, authTime: Math.floor(Date.now() / 1000) }
  );
  async function post(route, body, key = randomUUID()) {
    const multipart = body instanceof FormData;
    const response = await fetch(url + root + route, { method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key,
        ...(multipart ? {} : { "Content-Type": "application/json" }) },
      body: multipart ? body : JSON.stringify(body) });
    return { status: response.status, requestId: response.headers.get("x-request-id"),
      body: await response.json() };
  }
  return { ...f, app, bins, post, token, url };
}

async function snapshot(db, includeTransfers = false) {
  const tables = ["inventory_stock_balances", "inventory_stock_controls", "inventory_reservations",
    "inventory_allocations", "inventory_movements", "inventory_operation_requests"];
  if (includeTransfers) tables.push("inventory_transfers", "inventory_transfer_lines");
  const rows = {};
  for (const table of tables) {
    [rows[table]] = await db.query(`SELECT * FROM ${table} ORDER BY id`);
  }
  [rows.successfulAudit] = await db.query("SELECT * FROM inventory_audit_logs WHERE outcome='SUCCEEDED' ORDER BY id");
  return rows;
}

async function signedActor(f, permissions) {
  const { app, db, s } = f;
  const name = "opening_" + randomUUID().slice(0, 12);
  const password = randomBytes(32).toString("hex");
  const actorId = await s.insert("users", { username: name, password_hash: await hashPassword(password),
    display_name: "Synthetic", created_at: s.now, updated_at: s.now });
  const roleId = await s.insert("roles", { name, created_at: s.now });
  await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [actorId, roleId]);
  for (const permission of permissions) {
    const [grant] = await db.execute("INSERT INTO role_permissions(role_id, permission_id) SELECT ?, id FROM permissions WHERE name=?",
      [roleId, permission]);
    assert.equal(grant.affectedRows, 1);
  }
  const device = app.services.require("deviceBinding");
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicDer = publicKey.export({ type: "spki", format: "der" });
  const did = device.deviceIdFor(publicDer);
  await db.execute("INSERT INTO user_devices (user_id, device_id, public_key, status, requested_at) VALUES (?, ?, ?, 'approved', ?)",
    [actorId, did, publicDer, Date.now()]);
  const subject = String(actorId);
  const jwtVersion = await app.services.require("tokenRevocation").currentVersion(subject);
  const token = app.services.require("jwt").issue({ roles: [name], permissions, did },
    { subject, version: jwtVersion, authTime: Math.floor(Date.now() / 1000) });
  const credential = (route, body) => {
    const nonce = randomUUID(), timestamp = Date.now();
    const input = device.signingInput({ accessTokenHash: device.accessTokenHash(token),
      bodyHash: device.bodyHash(Buffer.from(JSON.stringify(body))), deviceId: did, method: "POST", nonce, path: route, timestamp });
    return { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": randomUUID(), "X-Device-Id": did,
      "X-Device-Nonce": nonce, "X-Device-Timestamp": String(timestamp),
      "X-Device-Signature": sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
  };
  const send = async (route, body, headers = credential(route, body)) => {
    const response = await fetch(f.url + route, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, requestId: response.headers.get("x-request-id"), body: await response.json() };
  };
  return { actorId, password, credential, send };
}

function offsetDate(date, days) {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

nativeTest("Inventory rules: real Item ATP, allocation eligibility, and atomic multi-line Issue", async t => {
  const f = await fixture(t, ["reservationHandlers", "allocationHandlers", "postingHandlers"],
    ["inventory.view", "inventory.operation", "inventory.fefo.override"]);
  const { s, db, bins } = f;
  await db.execute("UPDATE item_skus SET tracking_policy='batch_expiry', shelf_life_days=60, min_sale_life_days=2 WHERE id=?", [s.skuId]);
  const [[profile]] = await db.query("SELECT tracking_policy, min_sale_life_days FROM item_skus WHERE id=?", [s.skuId]);
  assert.deepEqual(profile, { tracking_policy: "batch_expiry", min_sale_life_days: 2 });
  const date = f.app.services.require("time").fileDate();
  const foreignWarehouse = await s.insert("inventory_warehouses", {
    warehouse_code: "FOREIGN", normalized_code: "FOREIGN", warehouse_name: "Synthetic foreign warehouse", created_at: s.now, updated_at: s.now
  });
  const foreignBin = await s.insert("inventory_bins", {
    warehouse_id: foreignWarehouse, bin_code: "A", normalized_code: "A", created_at: s.now, updated_at: s.now
  });
  const [first, second, expired, short, damaged, quarantined, foreign] = await (async () => {
    const balances = [];
    for (const [code, stockStatus, quantity, remaining, warehouseId, binId] of [
      ["FIRST", "AVAILABLE", 2, 2, s.warehouseId, bins[0]],
      ["SECOND", "AVAILABLE", 3, 3, s.warehouseId, bins[1]],
      ["EXPIRED", "AVAILABLE", 4, -1, s.warehouseId, bins[0]],
      ["SHORT", "AVAILABLE", 4, 1, s.warehouseId, bins[0]],
      ["DAMAGED", "DAMAGED", 4, 20, s.warehouseId, bins[0]],
      ["QUARANTINED", "QUARANTINED", 4, 20, s.warehouseId, bins[0]],
      ["FOREIGN", "AVAILABLE", 4, 20, foreignWarehouse, foreignBin]
    ]) {
      const lotId = await s.insert("inventory_lots", { sku_id: s.skuId, lot_number: code,
        normalized_lot_number: code, expiry_date: offsetDate(date, remaining), first_receipt_date: offsetDate(date, -2),
        sku_code_snapshot: "SYNTHETIC", created_at: s.now });
      balances.push(await s.insert("inventory_stock_balances", { warehouse_id: warehouseId, bin_id: binId,
        sku_id: s.skuId, lot_id: lotId, stock_status: stockStatus, on_hand_quantity: quantity,
        fifo_anchor_date: offsetDate(date, -2), created_at: s.now, updated_at: s.now }));
    }
    return balances;
  })();
  const reserve = quantity => f.post("/reservations/create", { source: source("RESERVATION"),
    skuId: s.skuId, warehouseId: s.warehouseId, quantity, purpose: "SALE", minimumRemainingDays: 0 });
  const before = await snapshot(db);
  const shortage = await reserve(7);
  assert.deepEqual([shortage.status, shortage.body.error?.code], [409, "INSUFFICIENT_ATP"]);
  assert.deepEqual(shortage.body.error.details, { requested: 7, eligibleOnHand: 5, reserved: 0, rawAtp: 5, atp: 5, uncoveredReserved: 0 });
  assert.deepEqual(await snapshot(db), before);
  const accepted = await reserve(5);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const reservation = accepted.body.data;
  assert.deepEqual([reservation.minimumRemainingDays, reservation.outstandingQuantity], [2, 5]);
  const allocate = (allocations, overrideReason) => f.post(`/reservations/${reservation.id}/allocations/create`,
    { source: source("ALLOCATION"), version: reservation.version, allocations, ...(overrideReason ? { overrideReason } : {}) });
  const reserved = await snapshot(db);
  for (const [label, balanceId] of Object.entries({ expired, short, damaged, quarantined, foreign })) {
    const wrong = await allocate([{ balanceId, expectedVersion: 1, quantity: 1 }], "Synthetic alternative selection");
    assert.deepEqual([wrong.status, wrong.body.error?.code, wrong.body.error?.details?.balanceId],
      [409, "ALLOCATION_INSUFFICIENT", balanceId], label);
    assert.deepEqual(await snapshot(db), reserved, label);
  }
  const tooMuch = await allocate([{ balanceId: first, expectedVersion: 1, quantity: 3 }], "Synthetic alternative selection");
  assert.deepEqual([tooMuch.status, tooMuch.body.error?.code], [409, "ALLOCATION_INSUFFICIENT"]);
  assert.deepEqual(await snapshot(db), reserved);
  const allocated = await allocate([{ balanceId: first, expectedVersion: 1, quantity: 2 },
    { balanceId: second, expectedVersion: 1, quantity: 3 }]);
  assert.equal(allocated.status, 200, JSON.stringify(allocated.body));
  const held = allocated.body.data;
  assert.deepEqual(held.allocations.map(row => [row.balanceId, row.quantity]), [[first, 2], [second, 3]]);
  const lines = held.allocations.map(row => ({ allocationId: row.id, expectedVersion: row.version,
    balanceId: row.balanceId, expectedBalanceVersion: row.balanceVersion, quantity: 1 }));
  const issue = linesToIssue => f.post("/issues",
    { source: source("ISSUE"), reservationId: reservation.id, version: held.version, lines: linesToIssue });
  const heldSnapshot = await snapshot(db);
  const excess = await issue([lines[0], { ...lines[1], quantity: 4 }]);
  assert.deepEqual([excess.status, excess.body.error?.code], [409, "ALLOCATION_INSUFFICIENT"]);
  assert.deepEqual(await snapshot(db), heldSnapshot);
  await db.execute("UPDATE inventory_bins SET status='INACTIVE' WHERE id=?", [bins[1]]);
  const inactiveBefore = await snapshot(db);
  const inactive = await issue(lines);
  assert.deepEqual([inactive.status, inactive.body.error?.code], [400, "BIN_INVALID"]);
  assert.deepEqual(await snapshot(db), inactiveBefore);
  await db.execute("UPDATE inventory_bins SET status='ACTIVE' WHERE id=?", [bins[1]]);
  for (const status of ["DAMAGED", "QUARANTINED"]) {
    // Deliberately vary the persisted Bucket after allocation to exercise the Issue recheck.
    await db.execute("UPDATE inventory_stock_balances SET stock_status=? WHERE id=?", [status, second]);
    const changed = await snapshot(db);
    const rejected = await issue(lines);
    assert.deepEqual([rejected.status, rejected.body.error?.code], [409, "STOCK_STATUS_INELIGIBLE"], status);
    assert.deepEqual(await snapshot(db), changed, status);
  }
  await db.execute("UPDATE inventory_stock_balances SET stock_status='AVAILABLE' WHERE id=?", [second]);

  const time = f.app.services.require("time");
  const formatBusinessDate = time.fileDate;
  const midnight = Date.parse(offsetDate(date, 1) + "T00:00:00+08:00");
  assert.equal(time.timeZone, "Asia/Hong_Kong");
  try {
    time.fileDate = () => formatBusinessDate.call(time, new Date(midnight - 1));
    assert.equal(time.fileDate(), date);
    time.fileDate = () => formatBusinessDate.call(time, new Date(midnight));
    assert.equal(time.fileDate(), offsetDate(date, 1));
    const aged = await issue(lines);
    assert.deepEqual([aged.status, aged.body.error?.code], [409, "LOT_MINIMUM_LIFE_FAILED"]);
    assert.deepEqual(await snapshot(db), heldSnapshot);
  } finally {
    time.fileDate = formatBusinessDate;
  }
  const posted = await issue(lines);
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.deepEqual([posted.body.data.quantity, posted.body.data.lines.length], [2, 2]);
  const postedSnapshot = await snapshot(db);
  assert.equal(postedSnapshot.inventory_movements.length - heldSnapshot.inventory_movements.length, 2);
  assert.equal(Number(postedSnapshot.inventory_stock_controls[0].reserved_quantity), 3);

  const replacementLot = await s.insert("inventory_lots", { sku_id: s.skuId, lot_number: "REALLOCATE",
    normalized_lot_number: "REALLOCATE", expiry_date: offsetDate(date, 7), first_receipt_date: offsetDate(date, -2),
    sku_code_snapshot: "SYNTHETIC", created_at: s.now });
  const replacement = await s.insert("inventory_stock_balances", { warehouse_id: s.warehouseId, bin_id: bins[0],
    sku_id: s.skuId, lot_id: replacementLot, stock_status: "AVAILABLE", on_hand_quantity: 2,
    fifo_anchor_date: offsetDate(date, -2), created_at: s.now, updated_at: s.now });
  const allocationRoute = `/reservations/${reservation.id}/allocations`;
  for (const [sql, id, changed, originalValue, denial] of [
    ["UPDATE inventory_bins SET status=? WHERE id=?", bins[1], "INACTIVE", "ACTIVE", [400, "BIN_INVALID"]],
    ["UPDATE inventory_stock_balances SET stock_status=? WHERE id=?", second, "DAMAGED", "AVAILABLE", [409, "STOCK_STATUS_INELIGIBLE"]]
  ]) {
    await db.execute(sql, [changed, id]);
    const [[current]] = await db.query(`SELECT a.id,a.version,b.id AS balanceId,b.version AS balanceVersion,r.version AS reservationVersion
      FROM inventory_allocations a JOIN inventory_stock_balances b ON b.id=a.stock_balance_id
      JOIN inventory_reservations r ON r.id=a.reservation_id WHERE a.id=?`, [lines[1].allocationId]);
    const [[next]] = await db.query("SELECT version FROM inventory_stock_balances WHERE id=?", [replacement]);
    const commitIssue = (version, line) => f.post("/issues", { source: source("ISSUE"), reservationId: reservation.id, version,
      lines: [{ allocationId: line.id, expectedVersion: line.version, balanceId: line.balanceId,
        expectedBalanceVersion: line.balanceVersion, quantity: 1 }] });
    const afterChange = await snapshot(db);
    const oldIssue = await commitIssue(current.reservationVersion, current);
    assert.deepEqual([oldIssue.status, oldIssue.body.error?.code], denial);
    assert.deepEqual(await snapshot(db), afterChange);

    const reallocated = await f.post(allocationRoute + "/reallocate", { source: source("ALLOCATION"),
      version: current.reservationVersion, releases: [{ allocationId: current.id, expectedVersion: current.version, quantity: 1 }],
      allocations: [{ balanceId: replacement, expectedVersion: next.version, quantity: 1 }] });
    assert.equal(reallocated.status, 200, JSON.stringify(reallocated.body));
    const resumed = await commitIssue(reallocated.body.data.version, reallocated.body.data.allocations[0]);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.data.lines[0].balanceId, replacement);
    await db.execute(sql, [originalValue, id]);
  }
});

nativeTest("Inventory expiry: same Lot crosses the Hong Kong day boundary in Reserve, Allocate and Issue", async t => {
  const f = await fixture(t, ["reservationHandlers", "allocationHandlers", "postingHandlers"], ["inventory.view", "inventory.operation"]);
  const { s, db, bins } = f;
  await db.execute("UPDATE item_skus SET tracking_policy='batch_expiry', shelf_life_days=60, min_sale_life_days=0 WHERE id=?", [s.skuId]);
  const time = f.app.services.require("time");
  const realFileDate = time.fileDate;
  const finalDay = time.fileDate();
  const midnight = Date.parse(offsetDate(finalDay, 1) + "T00:00:00+08:00");
  assert.equal(time.timeZone, "Asia/Hong_Kong");
  time.fileDate = () => realFileDate.call(time, new Date(midnight - 1));
  t.after(() => { time.fileDate = realFileDate; });
  assert.equal(time.fileDate(), finalDay);
  const lot = async (code, expiryDate) => s.insert("inventory_lots", { sku_id: s.skuId, lot_number: code,
    normalized_lot_number: code, expiry_date: expiryDate, first_receipt_date: offsetDate(finalDay, -2),
    sku_code_snapshot: "SYNTHETIC", created_at: s.now });
  const soon = await lot("END-TODAY", finalDay);
  const bucket = (lotId, binId, quantity) => s.insert("inventory_stock_balances", { warehouse_id: s.warehouseId, bin_id: binId,
    sku_id: s.skuId, lot_id: lotId, stock_status: "AVAILABLE", on_hand_quantity: quantity, fifo_anchor_date: offsetDate(finalDay, -2),
    created_at: s.now, updated_at: s.now });
  const first = await bucket(soon, bins[0], 3);
  const reserve = quantity => f.post("/reservations/create", { source: source("RESERVATION"),
    skuId: s.skuId, warehouseId: s.warehouseId, quantity, purpose: "SALE", minimumRemainingDays: 0 });
  const active = await reserve(3);
  assert.equal(active.status, 200, JSON.stringify(active.body));
  const reserved = active.body.data;
  const allocationRoute = `/reservations/${reserved.id}/allocations`;
  const held = await f.post(allocationRoute + "/create", { source: source("ALLOCATION"),
    version: reserved.version, allocations: [{ balanceId: first, expectedVersion: 1, quantity: 2 }] });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  const initial = held.body.data.allocations[0];
  const issue = (version, line) => f.post("/issues", { source: source("ISSUE"), reservationId: reserved.id, version,
    lines: [{ allocationId: line.id, expectedVersion: line.version, balanceId: line.balanceId,
      expectedBalanceVersion: line.balanceVersion, quantity: 1 }] });
  const posted = await issue(held.body.data.version, initial);
  assert.equal(posted.status, 200, JSON.stringify(posted.body));

  time.fileDate = () => realFileDate.call(time, new Date(midnight));
  assert.equal(time.fileDate(), offsetDate(finalDay, 1));
  const expiredState = await snapshot(db);
  const deniedReserve = await reserve(1);
  assert.deepEqual([deniedReserve.status, deniedReserve.body.error?.code, deniedReserve.body.error?.details?.eligibleOnHand],
    [409, "INSUFFICIENT_ATP", 0]);
  assert.deepEqual(await snapshot(db), expiredState);
  const [[current]] = await db.query("SELECT a.id,a.version,b.id AS balanceId,b.version AS balanceVersion,r.version AS reservationVersion FROM inventory_allocations a JOIN inventory_stock_balances b ON b.id=a.stock_balance_id JOIN inventory_reservations r ON r.id=a.reservation_id WHERE a.id=?", [initial.id]);
  const deniedAllocate = await f.post(allocationRoute + "/create", { source: source("ALLOCATION"),
    version: current.reservationVersion, allocations: [{ balanceId: first, expectedVersion: current.balanceVersion, quantity: 1 }] });
  assert.deepEqual([deniedAllocate.status, deniedAllocate.body.error?.code], [409, "ALLOCATION_INSUFFICIENT"]);
  assert.deepEqual(await snapshot(db), expiredState);
  const deniedIssue = await issue(current.reservationVersion, current);
  assert.deepEqual([deniedIssue.status, deniedIssue.body.error?.code], [409, "LOT_EXPIRED"]);
  assert.deepEqual(await snapshot(db), expiredState);

  const replacement = await bucket(await lot("REPLACEMENT", offsetDate(finalDay, 7)), bins[1], 2);
  const reallocated = await f.post(allocationRoute + "/reallocate", { source: source("ALLOCATION"),
    version: current.reservationVersion, releases: [{ allocationId: current.id, expectedVersion: current.version,
      quantity: 1 }],
    allocations: [{ balanceId: replacement, expectedVersion: 1, quantity: 1 }] });
  assert.equal(reallocated.status, 200, JSON.stringify(reallocated.body));
  const resumed = await issue(reallocated.body.data.version, reallocated.body.data.allocations[0]);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.data.lines[0].balanceId, replacement);
});

nativeTest("Inventory transfer: recheck Draft source dimensions and keep full dispatch quantity in transit", async t => {
  const f = await fixture(t, ["transferHandlers", "reservationHandlers", "allocationHandlers", "postingHandlers"],
    ["inventory.view", "inventory.operation"]);
  const { s, db, bins } = f;
  const destinationWarehouseId = await s.insert("inventory_warehouses", {
    warehouse_code: "DEST", normalized_code: "DEST", warehouse_name: "Synthetic destination", created_at: s.now, updated_at: s.now
  });
  const destinationBinId = await s.insert("inventory_bins", { warehouse_id: destinationWarehouseId, bin_code: "A",
    normalized_code: "A", created_at: s.now, updated_at: s.now });
  await db.execute("UPDATE item_skus SET tracking_policy='batch_expiry', shelf_life_days=60 WHERE id=?", [s.skuId]);
  const date = f.app.services.require("time").fileDate();
  const future = days => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
  const lotIds = [];
  const balances = [];
  for (const [index, quantity] of [2, 3].entries()) {
    const lotId = await s.insert("inventory_lots", { sku_id: s.skuId, lot_number: "LOT" + index,
      normalized_lot_number: "LOT" + index, expiry_date: future(30), first_receipt_date: date,
      sku_code_snapshot: "SYNTHETIC", created_at: s.now });
    lotIds.push(lotId);
    balances.push(await s.insert("inventory_stock_balances", { warehouse_id: s.warehouseId, sku_id: s.skuId,
      bin_id: bins[index], lot_id: lotId, stock_status: "AVAILABLE", on_hand_quantity: quantity,
      fifo_anchor_date: date, created_at: s.now, updated_at: s.now }));
  }
  await s.insert("inventory_stock_controls", { warehouse_id: s.warehouseId, sku_id: s.skuId, reserved_quantity: 5,
    created_at: s.now, updated_at: s.now });
  const cancel = await f.post(`/reservations/${f.reservationId}/cancel`, { source: source("RESERVATION"), version: 1 });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const lines = lotIds.map((lotId, index) => ({ skuId: s.skuId, lotId, sourceBinId: bins[index],
    stockStatus: "AVAILABLE", quantity: index + 2 }));
  const create = () => f.post("/transfers/create", { source: source("TRANSFER"), sourceWarehouseId: s.warehouseId, destinationWarehouseId, lines });
  const created = await create();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const other = await create();
  assert.equal(other.status, 200, JSON.stringify(other.body));
  const draft = created.body.data;
  const [[foreignLine]] = await db.query("SELECT id,version FROM inventory_transfer_lines WHERE transfer_id=? ORDER BY id LIMIT 1",
    [other.body.data.id]);
  const path = "/transfers/" + draft.id;
  const initial = await snapshot(db, true);
  const foreignUpdate = await f.post(path + "/update", { source: source("TRANSFER"), version: draft.version,
    sourceWarehouseId: s.warehouseId, destinationWarehouseId,
    lines: [{ ...lines[0], id: foreignLine.id, expectedVersion: foreignLine.version }, lines[1]] });
  assert.deepEqual([foreignUpdate.status, foreignUpdate.body.error?.code], [404, "INVENTORY_RESOURCE_NOT_FOUND"]);
  assert.deepEqual(await snapshot(db, true), initial);

  const dispatch = extra => f.post(path + "/dispatch", { source: source("TRANSFER"), version: draft.version, ...extra });
  const [[ownLine]] = await db.query("SELECT id FROM inventory_transfer_lines WHERE transfer_id=? ORDER BY id LIMIT 1", [draft.id]);
  for (const extra of [{ lines: [{ id: ownLine.id, quantity: 2 }] }, { quantity: 1 }]) {
    const partial = await dispatch(extra);
    assert.deepEqual([partial.status, partial.body.error?.code], [400, "REQUEST_VALIDATION_FAILED"]);
    assert.deepEqual(await snapshot(db, true), initial);
  }
  for (const { sql, values, revert, expected } of [
    { sql: "UPDATE inventory_bins SET status=? WHERE id=?", values: ["INACTIVE", bins[1]], revert: ["ACTIVE", bins[1]], expected: [400, "BIN_INVALID"] },
    { sql: "UPDATE item_skus SET inventory_tracked=? WHERE id=?", values: [0, s.skuId], revert: [1, s.skuId], expected: [400, "SKU_NOT_INVENTORY_TRACKED"] },
    { sql: "UPDATE inventory_lots SET expiry_date=? WHERE id=?", values: [future(31), lotIds[1]], revert: [future(30), lotIds[1]], expected: [409, "LOT_DATA_CONFLICT"] },
    { sql: "UPDATE inventory_stock_balances SET stock_status=? WHERE id=?", values: ["DAMAGED", balances[1]], revert: ["AVAILABLE", balances[1]], expected: [409, "INSUFFICIENT_STOCK"] }
  ]) {
    await db.execute(sql, values);
    const staged = await snapshot(db, true);
    const rejected = await dispatch();
    assert.deepEqual([rejected.status, rejected.body.error?.code], expected, JSON.stringify(rejected.body));
    assert.deepEqual(await snapshot(db, true), staged);
    await db.execute(sql, revert);
  }
  const committed = await dispatch();
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual([committed.body.data.status, committed.body.data.rowCount], ["IN_TRANSIT", 2]);
  const transit = await snapshot(db, true);
  const ownLines = transit.inventory_transfer_lines.filter(row => row.transfer_id === draft.id);
  assert.deepEqual(ownLines.map(row => Number(row.in_transit_quantity)), [2, 3]);
  assert.deepEqual(transit.inventory_stock_balances.map(row => Number(row.on_hand_quantity)), [0, 0]);
  assert.deepEqual(transit.inventory_movements.filter(row => row.location_kind === "IN_TRANSIT").map(row =>
    [row.warehouse_id, row.bin_id, row.direction, Number(row.quantity)]),
    [[destinationWarehouseId, null, "IN", 2], [destinationWarehouseId, null, "IN", 3]]);
  for (const warehouseId of [s.warehouseId, destinationWarehouseId]) {
    const reserved = await f.post("/reservations/create", { source: source("RESERVATION"), skuId: s.skuId,
      warehouseId, quantity: 1, purpose: "SALE", minimumRemainingDays: 0 });
    assert.deepEqual([reserved.status, reserved.body.error?.code, reserved.body.error?.details?.eligibleOnHand],
      [409, "INSUFFICIENT_ATP", 0]);
    assert.deepEqual(await snapshot(db, true), transit);
  }
  const signer = await signedActor(f, ["inventory.view", "inventory.adjust"]);
  const movement = transit.inventory_movements.find(row => row.location_kind === "BIN");
  const reversal = await signer.send(root + "/movements/" + movement.id + "/reverse", {
    source: source("REVERSAL"), password: signer.password, reasonText: "Synthetic correction attempt",
    expectedBalances: [{ balanceId: balances[0], expectedVersion: 2 }]
  });
  assert.deepEqual([reversal.status, reversal.body.error?.code], [409, "MOVEMENT_TYPE_NOT_REVERSIBLE"]);
  assert.deepEqual(await snapshot(db, true), transit);

  // Add unrelated physical stock only after proving that transit contributes no ATP.
  const spare = await s.insert("inventory_stock_balances", { warehouse_id: destinationWarehouseId, bin_id: destinationBinId,
    sku_id: s.skuId, lot_id: lotIds[0], stock_status: "AVAILABLE", on_hand_quantity: 2,
    fifo_anchor_date: date, created_at: s.now, updated_at: s.now });
  const reserveDestination = () => f.post("/reservations/create", { source: source("RESERVATION"), skuId: s.skuId,
    warehouseId: destinationWarehouseId, quantity: 1, purpose: "SALE", minimumRemainingDays: 0 });
  const orders = [];
  for (let i = 0; i < 2; i++) {
    const opened = await reserveDestination();
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    orders.push(opened.body.data);
  }
  const reservationRoute = "/reservations/" + orders[0].id + "/allocations/create";
  const offsite = await snapshot(db, true);
  const deniedAllocate = await f.post(reservationRoute, { source: source("ALLOCATION"), version: orders[0].version,
    allocations: [{ balanceId: balances[0], expectedVersion: 2, quantity: 1 }] });
  assert.deepEqual([deniedAllocate.status, deniedAllocate.body.error?.code], [409, "ALLOCATION_INSUFFICIENT"]);
  assert.deepEqual(await snapshot(db, true), offsite);
  const allocated = await f.post(reservationRoute, { source: source("ALLOCATION"), version: orders[0].version,
    allocations: [{ balanceId: spare, expectedVersion: 1, quantity: 1 }] });
  assert.equal(allocated.status, 200, JSON.stringify(allocated.body));
  const allocation = allocated.body.data.allocations[0];
  const issue = (reservationId, version, balanceId) => f.post("/issues", { source: source("ISSUE"), reservationId, version,
    lines: [{ allocationId: allocation.id, expectedVersion: allocation.version, balanceId,
      expectedBalanceVersion: allocation.balanceVersion, quantity: 1 }] });
  const beforeIssue = await snapshot(db, true);
  for (const [scope, version, balanceId] of [[orders[0].id, allocated.body.data.version, balances[0]], [orders[1].id, orders[1].version, spare]]) {
    const deniedIssue = await issue(scope, version, balanceId);
    assert.deepEqual([deniedIssue.status, deniedIssue.body.error?.code], [409, "ALLOCATION_STATE_CONFLICT"]);
    assert.deepEqual(await snapshot(db, true), beforeIssue);
  }
  const issued = await issue(orders[0].id, allocated.body.data.version, spare);
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.deepEqual((await snapshot(db, true)).inventory_transfer_lines, transit.inventory_transfer_lines);
  const received = await f.post(path + "/receive", { source: source("TRANSFER"), version: committed.body.data.version,
    lines: ownLines.map(row => ({ id: row.id, quantity: Number(row.quantity), destinationBinId })) });
  assert.equal(received.status, 200, JSON.stringify(received.body));
  const after = await snapshot(db, true);
  assert.deepEqual(after.inventory_transfer_lines.filter(row => row.transfer_id === draft.id).map(row => Number(row.in_transit_quantity)), [0, 0]);
  assert.deepEqual(after.inventory_stock_balances.filter(row => row.bin_id === destinationBinId).map(row => Number(row.on_hand_quantity)), [3, 3]);
});

nativeTest("Inventory status transfer: Reserved protection, expired restoration and conflicting versions", async t => {
  const f = await fixture(t, ["postingHandlers", "reservationHandlers", "allocationHandlers"],
    ["inventory.view", "inventory.operation"]);
  const { s, db, bins } = f;
  await db.execute("UPDATE item_skus SET tracking_policy='batch_expiry', shelf_life_days=60 WHERE id=?", [s.skuId]);
  const date = f.app.services.require("time").fileDate();
  const shifted = days => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
  const lot = async (code, days) => s.insert("inventory_lots", { sku_id: s.skuId, lot_number: code,
    normalized_lot_number: code, expiry_date: shifted(days), first_receipt_date: shifted(-3),
    sku_code_snapshot: "SYNTHETIC", created_at: s.now });
  const fresh = await lot("FRESH", 20), expired = await lot("EXPIRED", -1);
  const balance = async (lotId, stockStatus, quantity) => s.insert("inventory_stock_balances", {
    warehouse_id: s.warehouseId, bin_id: bins[0], sku_id: s.skuId, lot_id: lotId,
    stock_status: stockStatus, on_hand_quantity: quantity, fifo_anchor_date: shifted(-3),
    created_at: s.now, updated_at: s.now });
  const available = await balance(fresh, "AVAILABLE", 6);
  const blocked = [await balance(expired, "QUARANTINED", 1), await balance(expired, "DAMAGED", 1)];
  await s.insert("inventory_stock_controls", { warehouse_id: s.warehouseId, sku_id: s.skuId,
    reserved_quantity: 5, created_at: s.now, updated_at: s.now });
  const signer = await signedActor(f, ["inventory.view", "inventory.adjust"]);
  const current = async (id, status) => {
    const [[{ version, lot_id }]] = await db.query("SELECT lot_id,version FROM inventory_stock_balances WHERE id=?", [id]);
    const [[target]] = await db.query("SELECT version FROM inventory_stock_balances WHERE bin_id=? AND lot_id=? AND stock_status=?",
      [bins[0], lot_id, status]);
    return { source: source("STATUS_TRANSFER"), password: signer.password,
      sourceBalanceId: id, destinationStatus: status, expectedSourceVersion: version, expectedDestinationVersion: target?.version ?? null,
      quantity: 2, uomId: s.uomId, reasonText: "Synthetic status review" };
  };
  const route = root + "/status-transfers";
  const before = await snapshot(db);
  for (const [i, status] of ["QUARANTINED", "DAMAGED"].entries()) {
    const result = await signer.send(route, await current(available, status));
    assert.deepEqual([result.status, result.body.error?.code], [409, "INSUFFICIENT_ATP"], JSON.stringify(result.body));
    assert.deepEqual(await snapshot(db), before);
    const { reasonText: _reason, ...withoutReason } = await current(blocked[i], "AVAILABLE");
    const missing = await signer.send(route, { ...withoutReason, quantity: 1 });
    assert.deepEqual([missing.status, missing.body.error?.code], [400, "REQUEST_VALIDATION_FAILED"]);
    assert.deepEqual(await snapshot(db), before);
  }
  const released = await f.post(`/reservations/${f.reservationId}/release`,
    { source: source("RESERVATION"), version: 1, quantity: 2 });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.data.outstandingQuantity, 3);
  for (const [i, status] of ["QUARANTINED", "DAMAGED"].entries()) {
    const changed = await signer.send(route, await current(available, status));
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.data.lineCount, 2);
    const [[{ id }]] = await db.query("SELECT id FROM inventory_stock_balances WHERE lot_id=? AND bin_id=? AND stock_status=?",
      [fresh, bins[0], status]);
    const reset = await signer.send(route, await current(id, "AVAILABLE"));
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    const aged = await signer.send(route, { ...await current(blocked[i], "AVAILABLE"), quantity: 1 });
    assert.equal(aged.status, 200, JSON.stringify(aged.body));
  }
  const [[expiredBalance]] = await db.query("SELECT id,on_hand_quantity FROM inventory_stock_balances WHERE lot_id=? AND stock_status='AVAILABLE'", [expired]);
  assert.equal(Number(expiredBalance.on_hand_quantity), 2);
  const restored = await snapshot(db);
  const invalidAllocation = await f.post(`/reservations/${f.reservationId}/allocations/create`,
    { source: source("ALLOCATION"), version: released.body.data.version, allocations: [{ balanceId: expiredBalance.id, expectedVersion: 2, quantity: 1 }] });
  assert.deepEqual([invalidAllocation.status, invalidAllocation.body.error?.code], [409, "ALLOCATION_INSUFFICIENT"]);
  assert.deepEqual(await snapshot(db), restored);

  const first = await current(available, "DAMAGED");
  const second = { source: source("ADJUSTMENT"), password: signer.password, direction: "OUT",
    balanceId: available, expectedBalanceVersion: first.expectedSourceVersion, quantity: 2, uomId: s.uomId,
    reasonCategory: "DAMAGE", reasonText: "Synthetic same-Bucket writer" };
  const outcomes = await Promise.all([signer.send(route, first), signer.send(root + "/adjustments", second)]);
  assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409], JSON.stringify(outcomes));
  assert.equal(outcomes.find(result => result.status === 409).body.error.code, "VERSION_CONFLICT");
  const after = await snapshot(db);
  const effectCount = outcomes[0].status === 200 ? 2 : 1;
  assert.equal(after.inventory_movements.length - restored.inventory_movements.length, effectCount);
  assert.equal(after.inventory_operation_requests.length - restored.inventory_operation_requests.length, 1);
  assert.equal(after.successfulAudit.length - restored.successfulAudit.length, effectCount);
  assert.equal(Number(after.inventory_stock_balances.find(row => row.id === available).on_hand_quantity), 4);
  assert.equal(Number(after.inventory_stock_controls[0].reserved_quantity), 3);
});

nativeTest("Inventory opening: persisted row diagnostics, invalid confirmation, and signed confirmation boundaries", async t => {
  const f = await fixture(t, ["openingHandlers"], ["inventory.view", "inventory.mgmt"], { costed: true });
  const { db, s } = f;
  const [[codes]] = await db.execute(
    "SELECT w.warehouse_code AS warehouse, s.sku_code AS sku FROM inventory_warehouses w, item_skus s WHERE w.id=? AND s.id=?",
    [s.warehouseId, s.skuId]);
  const foreign = await s.insert("inventory_warehouses", { warehouse_code: "OTHER", normalized_code: "OTHER",
    warehouse_name: "Other synthetic warehouse", created_at: s.now, updated_at: s.now });
  await s.insert("inventory_bins", { warehouse_id: foreign, bin_code: "OTHER-ONLY", normalized_code: "OTHER-ONLY",
    created_at: s.now, updated_at: s.now });
  const manager = await signedActor(f, ["inventory.view", "inventory.mgmt"]);
  const viewer = await signedActor(f, ["inventory.view"]);
  const upload = async rows => {
    const file = new FormData();
    file.set("file", new Blob([["warehouseCode,binCode,skuCode,lotNumber,expiryDate,stockStatus,baseQuantity,unitCostHkd",
      ...rows].join("\n") + "\n"], { type: "text/csv" }), "opening.csv");
    const result = await f.post("/opening/upload", file);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.data;
  };
  const validLine = `${codes.warehouse},A,${codes.sku},,,AVAILABLE,2,2.05`;
  const before = await snapshot(db);
  const matrices = [
    [[`${codes.warehouse},OTHER-ONLY,${codes.sku},,,AVAILABLE,2,2.05`, `${codes.warehouse},B,${codes.sku},LOT,,AVAILABLE,1,2.05`],
      [{ row: 2, field: "binCode", code: "BIN_WAREHOUSE_MISMATCH" }, { row: 3, field: "lotNumber", code: "INVENTORY_INPUT_INVALID" }]],
    [[`${codes.warehouse},A,${codes.sku},,,AVAILABLE,1.5,2.05`],
      [{ row: 2, field: "baseQuantity", code: "OPENING_CSV_INVALID_QUANTITY" }]],
    [[validLine, validLine], [{ row: 2, field: "row", code: "OPENING_DUPLICATE_BUCKET" },
      { row: 3, field: "row", code: "OPENING_DUPLICATE_BUCKET" }]]
  ];
  let invalidJob;
  for (const [rows, errors] of matrices) {
    invalidJob = await upload(rows);
    assert.deepEqual([invalidJob.status, invalidJob.readyRows, invalidJob.errors], ["INVALID", 0, errors]);
    const [[saved]] = await db.execute("SELECT status, diagnostics FROM inventory_opening_jobs WHERE id=?", [invalidJob.id]);
    assert.deepEqual(saved, { status: "INVALID", diagnostics: { errors, skippedRows: [] } });
    assert.deepEqual((await db.query("SELECT csv_row_number FROM inventory_opening_rows"))[0], []);
    assert.deepEqual(await snapshot(db), before);
  }
  const route = job => root + "/opening/jobs/" + job.id + "/confirm";
  const body = (job, actor) => ({ eventId: randomUUID(), expectedVersion: job.version,
    reason: "Synthetic opening reconciliation", password: actor.password });
  const confirmedInvalid = await manager.send(route(invalidJob), body(invalidJob, manager));
  assert.deepEqual([confirmedInvalid.status, confirmedInvalid.body.error?.code], [409, "OPENING_STATE_CONFLICT"]);
  assert.deepEqual(await snapshot(db), before);

  const ready = await upload([validLine]);
  assert.deepEqual([ready.status, ready.readyRows, ready.errors], ["READY", 1, []]);
  const [[row]] = await db.execute("SELECT normalized_input FROM inventory_opening_rows WHERE job_id=?", [ready.id]);
  assert.deepEqual([row.normalized_input.binId, row.normalized_input.baseQuantity, row.normalized_input.binVersion], [f.bins[0], 2, 1]);
  const intended = body(ready, manager), readyRoute = route(ready);
  const restricted = await viewer.send(readyRoute, body(ready, viewer));
  assert.equal(restricted.status, 403, JSON.stringify(restricted.body));
  const badPassword = await manager.send(readyRoute, { ...intended, password: "synthetic wrong password" });
  assert.deepEqual([badPassword.status, badPassword.body.error?.code], [403, "PASSWORD_INVALID"]);
  const { eventId: _eventId, ...missingEvent } = intended;
  const { reason: _reason, ...missingReason } = intended;
  for (const [input, field] of [[missingEvent, "eventId"], [missingReason, "reason"]]) {
    const rejected = await manager.send(readyRoute, input);
    assert.deepEqual([rejected.status, rejected.body.error?.code], [400, "REQUEST_VALIDATION_FAILED"], field);
    assert.ok(rejected.body.error.details.some(detail => detail.path === "/" + field), field);
  }
  const differentAction = root + "/go-live";
  const wrongAction = await manager.send(differentAction, intended, manager.credential(readyRoute, intended));
  assert.deepEqual([wrongAction.status, wrongAction.body.error?.code], [400, "DEVICE_SIGNATURE_INVALID"]);
  assert.deepEqual(await snapshot(db), before);
  assert.equal((await db.query("SELECT status FROM inventory_opening_jobs WHERE id=?", [ready.id]))[0][0].status, "READY");

  await db.execute("UPDATE inventory_bins SET version=version+1 WHERE id=?", [f.bins[0]]);
  const changedVersion = await manager.send(readyRoute, intended);
  assert.deepEqual([changedVersion.status, changedVersion.body.error?.code], [409, "OPENING_PRECHECK_STALE"]);
  assert.deepEqual(await snapshot(db), before);
  const newJob = await upload([validLine]);
  assert.equal(newJob.status, "READY");
  const committed = await manager.send(route(newJob), body(newJob, manager));
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual([committed.body.data.status, committed.body.data.readyRows], ["COMPLETED", 1]);
  const after = await snapshot(db);
  assert.equal(after.inventory_movements.length - before.inventory_movements.length, 1);
  assert.equal(after.inventory_operation_requests.length - before.inventory_operation_requests.length, 1);
  assert.equal(after.inventory_movements[0].posted_by, manager.actorId);
});

nativeTest("FR-119: signed deletion only succeeds for unused locations and counts READY opening references", async t => {
  const permissions = ["inventory.view", "inventory.mgmt"];
  const f = await fixture(t, ["warehouseHandlers", "binHandlers", "openingHandlers"], permissions, { costed: true });
  const { db, s } = f;
  const manager = await signedActor(f, permissions);
  const create = async (path, body) => {
    const result = await manager.send(root + path + "/create", body);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.data.id;
  };
  const warehouse = await create("/warehouses", { warehouseCode: "WH77", warehouseName: "Opening" });
  const path = "/warehouses/" + warehouse;
  const first = await create(path + "/bins", { binCode: "FIRST" });
  const second = await create(path + "/bins", { binCode: "SECOND" });
  const unusedBin = await create(path + "/bins", { binCode: "EMPTY" });
  const unusedWarehouse = await create("/warehouses", { warehouseCode: "WH78", warehouseName: "Unused" });
  const [[sku]] = await db.execute("SELECT sku_code FROM item_skus WHERE id=?", [s.skuId]);
  const file = new FormData();
  file.set("file", new Blob([[
    "warehouseCode,binCode,skuCode,lotNumber,expiryDate,stockStatus,baseQuantity,unitCostHkd",
    `WH77,FIRST,${sku.sku_code},,,AVAILABLE,2,2.05`,
    `WH77,SECOND,${sku.sku_code},,,AVAILABLE,1,2.05`
  ].join("\n") + "\n"], { type: "text/csv" }), "opening.csv");
  const upload = await f.post("/opening/upload", file);
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  const job = upload.body.data;
  assert.deepEqual([job.status, job.readyRows, job.errors], ["READY", 2, []]);

  const checkDelete = async (type, id, expectedBlockers) => {
    const route = root + (type === "bin" ? path + "/bins/" : "/warehouses/") + id;
    const input = { reason: "Retire location", password: manager.password };
    const inactive = await manager.send(route + "/deactivate", { ...input, version: 1 });
    assert.equal(inactive.status, 200, JSON.stringify(inactive.body));
    const response = await fetch(f.url + route, { headers: { Authorization: "Bearer " + f.token } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.canDelete, !expectedBlockers);
    const result = await manager.send(route + "/delete", { ...input, version: inactive.body.data.version });
    assert.ok(result.requestId);
    const [audit] = await db.execute(
      "SELECT * FROM inventory_audit_logs WHERE request_id=? AND outcome='SUCCEEDED'", [result.requestId]);
    const table = type === "bin" ? "inventory_bins" : "inventory_warehouses";
    const [rows] = await db.execute(`SELECT status FROM ${table} WHERE id=?`, [id]);
    if (expectedBlockers) {
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.error.code, type === "bin" ? "BIN_IN_USE" : "WAREHOUSE_IN_USE");
      for (const [key, count] of Object.entries(expectedBlockers)) {
        assert.equal(result.body.error.details.blockers[key], count);
      }
      assert.deepEqual(rows, [{ status: "INACTIVE" }]);
      assert.deepEqual(audit, []);
    } else {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual([result.body.data.id, result.body.data.deleted], [id, true]);
      assert.deepEqual(rows, []);
      assert.equal(audit.length, 1);
      const [entry] = audit;
      assert.deepEqual([entry.actor_user_id, entry.action, entry.target_type, entry.target_id, entry.reason_text],
        [manager.actorId, type + ".delete", type, id, input.reason]);
      assert.ok(entry.occurred_at >= s.now);
    }
  };
  await checkDelete("bin", unusedBin);
  await checkDelete("warehouse", unusedWarehouse);
  await checkDelete("bin", first, { opening_rows: 1 });
  await checkDelete("bin", second, { opening_rows: 1 });
  await checkDelete("warehouse", warehouse, { child_bins: 2, opening_jobs: 1 });
  const [[persisted]] = await db.execute(
    "SELECT status, (SELECT COUNT(*) FROM inventory_opening_rows WHERE job_id=?) AS row_count FROM inventory_opening_jobs WHERE id=?",
    [job.id, job.id]);
  assert.deepEqual(persisted, { status: "READY", row_count: 2 });
});

nativeTest("I1-13: a new reference after Bin eligibility prevents signed deletion", async t => {
  const permissions = ["inventory.view", "inventory.mgmt"];
  const f = await fixture(t, ["warehouseHandlers", "binHandlers"], permissions);
  const { db, s } = f;
  const manager = await signedActor(f, permissions);
  const binId = f.bins[0];
  const route = root + "/warehouses/" + s.warehouseId + "/bins/" + binId;
  const detail = async () => {
    const response = await fetch(f.url + route, { headers: { Authorization: "Bearer " + f.token } });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const active = await detail();
  assert.equal(active.canDelete, false);
  const input = { reason: "Retire unused bin", password: manager.password };
  const inactive = await manager.send(route + "/deactivate", { ...input, version: active.version });
  assert.equal(inactive.status, 200);
  const eligible = await detail();
  assert.equal(eligible.canDelete, true);
  // Introduce a zero-quantity reference without changing the Bin version after the last read.
  const balanceId = await s.insert("inventory_stock_balances", {
    warehouse_id: s.warehouseId, bin_id: binId, sku_id: s.skuId, stock_status: "AVAILABLE",
    on_hand_quantity: 0, fifo_anchor_date: null, created_at: s.now, updated_at: s.now
  });
  const denied = await manager.send(route + "/delete", { ...input, version: eligible.version });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error.code, "BIN_IN_USE");
  assert.equal(denied.body.error.details.blockers.stock_balances, 1);
  assert.ok(denied.requestId);
  assert.deepEqual((await db.execute(
    "SELECT id FROM inventory_audit_logs WHERE request_id=? AND outcome='SUCCEEDED'", [denied.requestId]))[0], []);
  const refreshed = await detail();
  assert.deepEqual([refreshed.canDelete, refreshed.version, refreshed.status], [false, eligible.version, "INACTIVE"]);
  assert.deepEqual((await db.execute("SELECT bin_id FROM inventory_stock_balances WHERE id=?", [balanceId]))[0], [{ bin_id: binId }]);
});

nativeTest("FR-INQ-009: Sales reservation history survives withdrawal and isolates order, source and permission", async t => {
  const { db, s, run, userId, roleId, label, reservationId, mappingId, reserveEvent, database } =
    await salesFulfillmentFixture(t, 5);
  const service = new InventoryInquiryService({ database, time: { fileDate: () => "2026-12-30" } });
  const claims = { sub: String(userId), roles: [label], permissions: ["sales.view"] };
  const read = (options = {}) => run({ claims }, tx => service.listSalesReservationAuditInTransaction(tx,
    { claims, salesOrderId: s.orderId, ...options }));
  await db.execute("DELETE FROM role_permissions WHERE role_id=?", [roleId]);
  await db.execute("INSERT INTO role_permissions(role_id, permission_id) SELECT ?,id FROM permissions WHERE name='sales.view'", [roleId]);
  const other = s.orderId + 1;
  const operation = await s.insert("inventory_operation_requests", { command_type: "SALES_LINE_RESERVE",
    source_module: "SALES", source_document_type: "SALES_ORDER", source_document_id: String(other),
    source_event_id: randomUUID(), request_hash: "b".repeat(64), actor_label: label, created_at: s.now });
  const second = await s.insert("inventory_reservations", { create_operation_id: operation, warehouse_id: s.warehouseId,
    sku_id: s.skuId, original_quantity: 5, outstanding_quantity: 5, purpose: "SALE", status: "ACTIVE",
    created_at: s.now, updated_at: s.now });
  const audit = (action, extra) => s.insert("inventory_audit_logs", { occurred_at: s.now, actor_label: label, action,
    target_type: "reservation", target_id: reservationId, target_label: String(reservationId), outcome: "SUCCEEDED", ...extra });
  const create = await audit("reservation.create", { after_summary: '{"quantity":5}', correlation_id: reserveEvent });
  const releaseEvent = randomUUID();
  const release = await audit("reservation.release", { before_summary: '{"quantity":3}', after_summary: '{"quantity":0}',
    correlation_id: releaseEvent });
  await audit("issue.post");
  await audit("reservation.create", { target_type: "allocation" });
  const foreign = await audit("reservation.create", { target_id: second, target_label: String(second) });
  const [deleted] = await db.execute("DELETE FROM sales_order_line_reservations WHERE id=?", [mappingId]);
  assert.equal(deleted.affectedRows, 1);

  const expected = { occurredAt: s.now, actorLabel: label, outcome: "SUCCEEDED", reservationId };
  assert.deepEqual(await read({ pageSize: 1 }), { total: 2, items: [
    { ...expected, id: release, action: "reservation.release", eventId: releaseEvent, quantity: 3 }
  ] });
  assert.deepEqual(await read({ pageSize: 1, page: 2 }), { total: 2, items: [
    { ...expected, id: create, action: "reservation.create", eventId: reserveEvent, quantity: 5 }
  ] });
  assert.deepEqual((await read({ salesOrderId: other })).items.map(item => item.id), [foreign]);
  // Reuse the second synthetic reservation to test each source discriminator independently.
  await db.execute("UPDATE inventory_operation_requests SET source_module='INVENTORY' WHERE id=?", [operation]);
  assert.deepEqual(await read({ salesOrderId: other }), { items: [], total: 0 });
  await db.execute("UPDATE inventory_operation_requests SET source_module='SALES', source_document_type='OTHER' WHERE id=?", [operation]);
  assert.deepEqual(await read({ salesOrderId: other }), { items: [], total: 0 });
  await db.execute("DELETE FROM role_permissions WHERE role_id=?", [roleId]);
  await assert.rejects(read(), { code: "PERMISSION_STALE" });
  await assert.rejects(read({ claims: { ...claims, permissions: [] } }), { code: "PERMISSION_STALE" });
});
