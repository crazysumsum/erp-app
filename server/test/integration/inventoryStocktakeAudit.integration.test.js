import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mysql from "mysql2/promise";
import { up as createDevices } from "../../database/migrations/0004_add_device_binding_tables.js";
import { up as createStocktakes } from "../../database/migrations/0065_create_inventory_stocktakes.js";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { PERMISSION_CATALOGUE } from "../../src/modules/authorization/permissionCatalogue.js";
import { InventoryStocktakeService } from "../../src/modules/inventory/InventoryStocktakeService.js";
import { issueInventoryHighRiskContext } from "../../src/modules/inventory/inventoryHighRiskContext.js";
import { inventoryCommandFixture } from "../../test-support/inventoryFixtures.js";
import { inventoryNativeFixture } from "../fulfillment/inventoryNativeFixture.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

nativeTest("Stocktake audit reads the actual Post header and Movement links with separate management authority", async t => {
  const runtime = {};
  t.after(async () => { await runtime.app?.shutdown("stocktake_audit_test_complete"); });
  const f = await inventoryNativeFixture(t);
  await createDevices(f.db);
  await createStocktakes(f.db);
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

  async function actor(name, permission) {
    const role = await f.insert("INSERT INTO roles(name,created_at) VALUES (?,1)", [name]);
    const user = await f.insert("INSERT INTO users(username,password_hash,created_at,updated_at) VALUES (?,'unused',1,1)", [name]);
    await f.db.execute("INSERT INTO user_roles(user_id,role_id) VALUES (?,?)", [user, role]);
    const permissions = ["inventory.view", permission];
    await f.db.execute("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE name IN (?,?)", [role, ...permissions]);
    return { userId: Number(user), role, serviceName: "", claimedRoles: [name], claimedPermissions: permissions };
  }

  const operator = await actor("synthetic-counter", "inventory.operation");
  const adjuster = await actor("synthetic-adjuster", "inventory.adjust");
  const reviewer = await actor("synthetic-reviewer", "inventory.mgmt");
  const deviceId = "b".repeat(64);
  const publicKey = Buffer.from("synthetic audit test device");
  const device = await f.insert(
    "INSERT INTO user_devices(user_id,device_id,public_key,status,requested_at) VALUES (?,?,?,'approved',1)",
    [adjuster.userId, deviceId, publicKey]
  );
  const service = new InventoryStocktakeService(f);
  const cmd = (action, payload, who = operator) => {
    const eventId = randomUUID();
    return inventoryCommandFixture({
      actor: { userId: who.userId, serviceName: who.serviceName, claimedRoles: who.claimedRoles, claimedPermissions: who.claimedPermissions },
      authorization: { purpose: `stocktake.${action}`, requiredCallerPermission: action === "post" ? "inventory.adjust" : "inventory.operation" },
      source: { module: "INVENTORY", documentType: "STOCKTAKE", documentId: eventId, eventId },
      correlationId: eventId, payload
    });
  };
  const draft = binId => service.create(cmd("create", { warehouseId: Number(f.warehouseId), binIds: [Number(binId)] }));
  async function post(countedQuantity) {
    const created = await draft(f.binId);
    const started = await service.start(cmd("start", { stocktakeId: created.id, expectedVersion: created.version }));
    const [[line]] = await f.db.execute("SELECT id,version FROM inventory_stocktake_lines WHERE stocktake_id=?", [created.id]);
    await service.saveCounts(cmd("count", {
      stocktakeId: created.id, lines: [{ lineId: Number(line.id), expectedVersion: Number(line.version), countedQuantity }]
    }));
    const ready = await service.ready(cmd("ready", { stocktakeId: created.id, expectedVersion: started.version }));
    const command = cmd("post", { stocktakeId: created.id, expectedVersion: ready.version, reason: "Private synthetic test reason" }, adjuster);
    const now = f.time.nowMs();
    const proof = issueInventoryHighRiskContext({
      method: "POST", apiRoute: { path: "/api/v1/inventory/stocktakes/:id/post", authType: "jwt-device-password" },
      input: { params: { id: String(created.id) } },
      auth: { type: "jwt-device-password", claims: {
        sub: String(adjuster.userId), roles: adjuster.claimedRoles, permissions: adjuster.claimedPermissions,
        did: deviceId, auth_time: now / 1000, exp: now / 1000 + 900, ver: 0
      }, deviceBinding: { id: Number(device), user_id: adjuster.userId, device_id: deviceId, public_key: publicKey, status: "approved" } },
      get: () => String(now)
    }, command, { time: f.time, signatureMaxSkewSeconds: 60, sessionMaxAgeSeconds: 3600, clockToleranceSeconds: 0 });
    return { receipt: await service.post(command, proof), requestId: command.correlationId };
  }

  const different = await post(23);
  const zero = await post(23);
  const notPosted = await draft(f.binId);
  const config = defaultConfigurationSource();
  const app = await createApplication({
    configurationSource: {
      ...config, application: { ...config.application, host: "127.0.0.1", port: 0 },
      database: { ...config.database, ...f.options, database: f.name }
    },
    handlerRegistryOptions: { moduleUrls: [new URL("../../src/handlers/inventory/stocktakeHandlers.js", import.meta.url).href] }
  });
  runtime.app = app;
  const { url } = await app.start();
  const jwt = app.services.require("jwt");
  const token = who => jwt.issue({ roles: who.claimedRoles, permissions: who.claimedPermissions }, {
    subject: String(who.userId), version: 0, authTime: Math.floor(Date.now()/1000)
  });
  const managerToken = await token(reviewer);
  async function read(id, query = {}, bearer = managerToken, status = 200) {
    const response = await fetch(`${url}/api/v1/inventory/stocktakes/${id}/audit?${new URLSearchParams(query)}`, {
      headers: { Authorization: `Bearer ${bearer}` }
    });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload.data;
  }

  await read(different.receipt.id, {}, await token(adjuster), 403);
  await read(different.receipt.id, {}, await token(operator), 403);
  await read(999_999_999, {}, managerToken, 404);
  await read(different.receipt.id, { pageSize: 101 }, managerToken, 400);
  const entire = await read(different.receipt.id);
  assert.equal(entire.status, "COMPLETE");
  assert.equal(entire.operationId, String(different.receipt.operationId));
  assert.equal(entire.total, 2);
  assert.deepEqual(entire.items.map(row => row.kind), ["MOVEMENT", "POSTING"]);
  for (const row of entire.items) {
    assert.deepEqual(Object.keys(row).sort(), [
      "actorId", "actorLabel", "id", "kind", "movementGroupId", "movementId", "occurredAt", "requestId", "target"
    ]);
    assert.equal(row.actorId, String(adjuster.userId));
    assert.equal(row.actorLabel, "synthetic-adjuster");
    assert.equal(row.requestId, different.requestId);
    assert.equal(row.target, entire.stocktakeNumber);
  }
  assert.equal(entire.items[0].movementGroupId, different.receipt.movementGroupId);
  const [[movement]] = await f.db.execute("SELECT id FROM inventory_movements WHERE operation_request_id=?", [different.receipt.operationId]);
  assert.equal(entire.items[0].movementId, String(movement.id));
  assert.deepEqual((await read(different.receipt.id, { page: 2, pageSize: 1 })).items, [entire.items[1]]);
  const outside = await read(different.receipt.id, { page: 9, pageSize: 1 });
  assert.deepEqual([outside.total, outside.items, outside.status], [2, [], "COMPLETE"]);

  const [unlinkedLine] = await f.db.execute("UPDATE inventory_stocktake_lines SET movement_id=NULL WHERE stocktake_id=? AND movement_id=?", [different.receipt.id, movement.id]);
  assert.equal(unlinkedLine.affectedRows, 1);
  const unlinked = await read(different.receipt.id);
  assert.equal(unlinked.status, "INCOMPLETE");
  assert.deepEqual(unlinked.items.map(row => [row.kind, row.movementId, row.movementGroupId]),
    [["UNLINKED", null, null], ["POSTING", null, null]]);

  const zeroAudit = await read(zero.receipt.id);
  assert.equal(zeroAudit.status, "COMPLETE");
  assert.equal(zeroAudit.operationId, String(zero.receipt.operationId));
  assert.deepEqual(zeroAudit.items.map(row => [row.kind, row.movementId, row.movementGroupId]), [["POSTING", null, null]]);
  const pending = await read(notPosted.id);
  assert.deepEqual([pending.status, pending.operationId, pending.total, pending.items], ["NOT_POSTED", null, 0, []]);

  // Historical bad association is an immutable extra record; it must not expose the other document's Movement.
  await f.db.execute(`INSERT INTO inventory_audit_logs
    (occurred_at,actor_user_id,actor_label,action,target_type,target_id,target_label,outcome,after_summary,operation_request_id)
    VALUES (1,?,'synthetic missing evidence','stocktake.post','stocktake',?,?,'SUCCEEDED',?,?)`,
  [adjuster.userId, zero.receipt.id, zeroAudit.stocktakeNumber,
    JSON.stringify({ stocktakeId: zero.receipt.id, id: 1, movementId: Number(movement.id) }), zero.receipt.operationId]);
  const historical = await read(zero.receipt.id);
  assert.equal(historical.status, "INCOMPLETE");
  assert.deepEqual(historical.items.map(row => [row.kind, row.movementId]), [["POSTING", null], ["UNLINKED", null]]);

  const missingPost = await f.insert(`INSERT INTO inventory_operation_requests
    (command_type,source_module,source_document_type,source_document_id,source_event_id,
     request_hash,result_type,result_id,result_summary,completed_at,actor_label,created_at)
    VALUES ('STOCKTAKE_POST','INVENTORY','STOCKTAKE',?,?,?,'STOCKTAKE',?,?,1,'Synthetic historical',1)`,
  [randomUUID(), randomUUID(), "a".repeat(64), String(zero.receipt.id), JSON.stringify({ rowCount: 0, movementGroupId: null })]);
  await f.db.execute("UPDATE inventory_stocktakes SET post_operation_id=? WHERE id=?", [missingPost, zero.receipt.id]);
  const missing = await read(zero.receipt.id);
  assert.deepEqual([missing.status, missing.operationId, missing.total, missing.items], ["INCOMPLETE", missingPost, 0, []]);

  const db = app.services.require("mysqldatabase");
  const withTransaction = db.withTransaction.bind(db);
  let revokedDuringRead = false;
  db.withTransaction = (run, options) => withTransaction(async tx => {
    const query = tx.query.bind(tx);
    tx.query = async (sql, ...params) => {
      const result = await query(sql, ...params);
      if (sql.includes("WITH target AS")) {
        const [changed] = await f.db.execute(`DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
          WHERE rp.role_id=? AND p.name='inventory.mgmt'`, [reviewer.role]);
        revokedDuringRead = changed.affectedRows === 1;
      }
      return result;
    };
    return run(tx);
  }, options);
  try {
    await read(different.receipt.id, {}, managerToken, 403);
    assert.equal(revokedDuringRead, true);
  } finally {
    db.withTransaction = withTransaction;
  }
});
