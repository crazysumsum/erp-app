import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { up as installCost } from "../../database/migrations/0130_create_inventory_cost.js";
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
  return { ...f, app, bins, post, token };
}

async function snapshot(db) {
  const tables = ["inventory_stock_balances", "inventory_stock_controls", "inventory_reservations",
    "inventory_allocations", "inventory_movements", "inventory_operation_requests"];
  const rows = {};
  for (const table of tables) {
    [rows[table]] = await db.query(`SELECT * FROM ${table} ORDER BY id`);
  }
  [rows.successfulAudit] = await db.query("SELECT * FROM inventory_audit_logs WHERE outcome='SUCCEEDED' ORDER BY id");
  return rows;
}

async function allocatedStock(t, handler) {
  const f = await fixture(t, ["reservationHandlers", "allocationHandlers", ...handler],
    ["inventory.view", "inventory.operation"]);
  const { s, bins } = f;
  await s.insert("inventory_stock_controls", { warehouse_id: s.warehouseId, sku_id: s.skuId,
    reserved_quantity: 5, created_at: s.now, updated_at: s.now });
  const allocations = [];
  for (const [index, quantity] of [2, 3].entries()) {
    const balanceId = await s.insert("inventory_stock_balances",
      { warehouse_id: s.warehouseId, bin_id: bins[index], sku_id: s.skuId, stock_status: "AVAILABLE",
        on_hand_quantity: quantity, fifo_anchor_date: `2026-01-0${index + 1}`,
        created_at: s.now, updated_at: s.now });
    allocations.push({ balanceId, expectedVersion: 1, quantity });
  }
  const route = `/reservations/${f.reservationId}`;
  const result = await f.post(route + "/allocations/create", { source: source("ALLOCATION"),
    version: 1, allocations });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.data.allocations.map(row => [row.balanceId, row.quantity]),
    allocations.map(row => [row.balanceId, row.quantity]));
  return { ...f, route, hold: result.body.data };
}

nativeTest("FR-038 public Issue rejects changed quantity and alternate Bin under the same source event in MySQL", async t => {
  // The public Issue route applies to the existing pre-cost installation.
  const f = await allocatedStock(t, ["postingHandlers"]);
  const issueSource = source("ISSUE");
  const [original, alternate] = f.hold.allocations.map(row => ({
    allocationId: row.id, expectedVersion: row.version, balanceId: row.balanceId,
    expectedBalanceVersion: row.balanceVersion, quantity: 1
  }));
  const command = { source: issueSource, reservationId: f.reservationId, version: f.hold.version, lines: [original] };
  const initial = await f.post("/issues", command);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  const posted = initial.body.data;
  assert.deepEqual([posted.status, posted.quantity, posted.lines[0].balanceId], ["POSTED", 1, original.balanceId]);
  const before = await snapshot(f.db);
  assert.deepEqual(before.inventory_movements.map(row => Number(row.operation_request_id)), [posted.operationId]);
  assert.deepEqual(before.inventory_operation_requests.filter(row => row.source_event_id === issueSource.eventId)
    .map(row => Number(row.id)), [posted.operationId]);
  assert.equal(before.successfulAudit.filter(row => row.action === "issue.post" &&
    Number(row.operation_request_id) === posted.operationId).length, 1);

  // A new HTTP key on each request reaches the Inventory source conflict check.
  for (const line of [{ ...original, quantity: 2 }, alternate]) {
    const conflict = await f.post("/issues", { ...command, lines: [line] });
    assert.deepEqual([conflict.status, conflict.body.error?.code], [409, "INVENTORY_SOURCE_CONFLICT"]);
    assert.equal(conflict.body.data, undefined);
    assert.deepEqual(await snapshot(f.db), before);
  }
});

nativeTest("FR-048 public Reservation release and cancel without a source event leave MySQL state unchanged", async t => {
  const f = await allocatedStock(t, []);
  const valid = { source: source("RESERVATION"), version: f.hold.version };
  const { eventId: _eventId, ...incompleteSource } = valid.source;
  const before = await snapshot(f.db);
  for (const action of ["release", "cancel"]) {
    const command = { ...valid, source: incompleteSource, ...(action === "release" ? { quantity: 1 } : {}) };
    const rejected = await f.post(f.route + "/" + action, command);
    assert.deepEqual([rejected.status, rejected.body.error?.code], [400, "REQUEST_VALIDATION_FAILED"]);
    assert.deepEqual(rejected.body.error.details.map(({ location, path, keyword }) => [location, path, keyword]),
      [["body", "/source/eventId", "required"]]);
    assert.deepEqual(await snapshot(f.db), before);
  }
  // Cancel can legitimately release Allocations when an explicit source is present.
  const cancelled = await f.post(f.route + "/cancel", valid);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.deepEqual([cancelled.body.data.status, cancelled.body.data.outstandingQuantity], ["CANCELLED", 0]);
  const after = await snapshot(f.db);
  assert.deepEqual(after.inventory_stock_balances.map(row => Number(row.allocated_quantity)), [0, 0]);
  assert.equal(Number(after.inventory_stock_controls[0].reserved_quantity), 0);
  assert.equal(after.inventory_operation_requests.length, before.inventory_operation_requests.length + 1);
  const addedAudit = after.successfulAudit.slice(before.successfulAudit.length);
  assert.deepEqual(addedAudit.map(row => [row.action, Number(row.target_id), Number(row.operation_request_id)]), [
    ...f.hold.allocations.map(row => ["allocation.release", row.id, cancelled.body.data.operationId]),
    ["reservation.cancel", f.reservationId, cancelled.body.data.operationId]
  ]);
  assert.deepEqual(after.inventory_movements, before.inventory_movements);
});

async function readLog(logger) {
  await logger.flush();
  const files = await readdir(logger.config.directory, { withFileTypes: true });
  return (await Promise.all(files.filter(file => file.isFile() && file.name.endsWith(".log"))
    .map(file => readFile(path.join(logger.config.directory, file.name), "utf8")))).join("\n");
}

nativeTest("FR-123 Opening CSV precheck excludes raw content and Bearer credentials from real logs and MySQL Audit", async t => {
  const f = await fixture(t, ["openingHandlers"], ["inventory.view", "inventory.mgmt"], { costed: true });
  const [[codes]] = await f.db.execute(
    "SELECT w.warehouse_code AS warehouse, s.sku_code AS sku FROM inventory_warehouses w, item_skus s WHERE w.id=? AND s.id=?",
    [f.s.warehouseId, f.s.skuId]
  );
  const marker = "PRIVATE-CSV-" + randomUUID();
  const rows = [`${codes.warehouse},A,${codes.sku},,,AVAILABLE,4,2.05`,
    `${codes.warehouse},B,${codes.sku},${marker},,AVAILABLE,2,2.05`];
  const contents = ["warehouseCode,binCode,skuCode,lotNumber,expiryDate,stockStatus,baseQuantity,unitCostHkd",
    ...rows].join("\n") + "\n";
  const upload = new FormData();
  upload.set("file", new Blob([contents], { type: "text/csv" }), "opening.csv");

  const before = await snapshot(f.db);
  const [auditBefore] = await f.db.query("SELECT * FROM inventory_audit_logs ORDER BY id");
  const reply = await f.post("/opening/upload", upload);
  assert.equal(reply.status, 201);
  const job = reply.body.data;
  assert.deepEqual([job.status, job.readyRows, job.errors],
    ["INVALID", 0, [{ row: 3, field: "lotNumber", code: "INVENTORY_INPUT_INVALID" }]]);
  assert.deepEqual(await snapshot(f.db), before);
  const [audit] = await f.db.query("SELECT * FROM inventory_audit_logs ORDER BY id");
  // A precheck writes the diagnostics job, not a posting Audit.
  assert.deepEqual(audit, auditBefore);
  const [saved] = await f.db.execute("SELECT status, diagnostics FROM inventory_opening_jobs WHERE id=?", [job.id]);
  assert.deepEqual(saved, [{ status: "INVALID", diagnostics: { errors: job.errors, skippedRows: [] } }]);
  assert.deepEqual((await f.db.query("SELECT csv_row_number FROM inventory_opening_rows"))[0], []);

  const logging = f.app.services.require("logging");
  const request = await readLog(logging.require("request"));
  const system = await readLog(logging.require("system"));
  assert.ok(reply.requestId);
  assert.ok(system.trim(), "actual system log must exist");
  const entries = request.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  const observed = entries.filter(entry => entry.event === "http.request.completed" &&
    entry.context.requestId === reply.requestId);
  assert.equal(observed.length, 1, "actual logger must record this upload once");
  const { url, method, input, output } = observed[0].context;
  assert.deepEqual([url, method, input, output.statusCode],
    [root + "/opening/upload", "POST", { query: {}, params: {}, body: "[FILE_TRANSFER]" }, 201]);
  for (const [channel, value] of [["request", request], ["system", system], ["Audit", JSON.stringify(audit)]]) {
    for (const privateValue of [f.token, marker, ...rows, contents]) {
      assert.ok(!value.includes(privateValue), `private upload value found in ${channel}`);
    }
  }
});
