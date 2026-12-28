import assert from "node:assert/strict";
import test from "node:test";

import { up as seedInventoryPermissions } from "../../database/migrations/0055_seed_inventory_permissions.js";
import { up as createInventoryOperations } from "../../database/migrations/0056_create_inventory_operations.js";
import { up as createInventoryAudit } from "../../database/migrations/0057_create_inventory_audit.js";
import { up as createInventoryMaster } from "../../database/migrations/0058_create_inventory_master.js";
import { up as createInventoryStock } from "../../database/migrations/0059_create_inventory_stock.js";
import { up as createInventoryMovements } from "../../database/migrations/0060_create_inventory_movements.js";
import { InventoryAuditService } from "../../src/modules/inventory/InventoryAuditService.js";
import { InventoryPostingService } from "../../src/modules/inventory/InventoryPostingService.js";
import { inventoryCommandFixture } from "../../test-support/inventoryFixtures.js";
import { MySqlDatabaseService } from "../../src/services/mysqldatabase/MySqlDatabaseService.js";
import { RequestContextService } from "../../src/services/context/RequestContextService.js";
import { createMySqlDatabasePool } from "../../src/services/mysqldatabase/connection.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" &&
  process.env.INVENTORY_POSTING_TESTS === "1" ? test : test.skip;

function config() {
  const database = process.env.DB_NAME;
  if (!/^erp_inventory_task014_[a-z0-9_]+$/u.test(database ?? "")) {
    throw new Error("TASK-014 posting test requires a disposable erp_inventory_task014_* schema");
  }
  return {
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), socketPath: process.env.DB_SOCKET_PATH,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database,
    connectionLimit: 4, queueLimit: 10, acquireTimeoutMs: 5000,
    queryTimeoutMs: 10000, transactionTimeoutMs: 20000,
    connectTimeout: 10000, abandonedConnectionAction: "destroy"
  };
}

function transactionalDatabase(database, context, signal) {
  return {
    query: (sql, params = []) => database.query(sql, params, { signal }),
    execute: (sql, params = []) => database.execute(sql, params, { signal }),
    withTransaction: (work) => context.storage.run({ databaseTransaction: null, signal },
      () => database.withTransaction(work, { signal }))
  };
}

async function createPrerequisites(connection) {
  await connection.query(`
    CREATE TABLE users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      username VARCHAR(190) NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB
  `);
  await connection.query(`
    CREATE TABLE permissions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      name VARCHAR(190) NOT NULL,
      description VARCHAR(255) NOT NULL DEFAULT '',
      created_at BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_permissions_name (name)
    ) ENGINE=InnoDB
  `);
  await connection.query(`
    CREATE TABLE item_skus (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      sku_code VARCHAR(190) NOT NULL,
      sku_name VARCHAR(190) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_item_skus_code (sku_code)
    ) ENGINE=InnoDB
  `);
  await seedInventoryPermissions(connection);
  await createInventoryOperations(connection);
  await createInventoryAudit(connection);
  await createInventoryMaster(connection);
  await createInventoryStock(connection);
  await createInventoryMovements(connection);
}

function command({ eventId = "posted-1", quantity = 2, payload = {} } = {}) {
  return inventoryCommandFixture({
    actor: { claimedPermissions: ["inventory.operation"] },
    authorization: { purpose: "receipt.post", requiredCallerPermission: "inventory.operation" },
    source: { documentId: "receipt-42", eventId },
    correlationId: `request-${eventId}`,
    payload: {
      skuId: 1,
      quantity,
      uomId: 8,
      warehouseId: 1,
      binId: 1,
      stockStatus: "AVAILABLE",
      ...payload
    }
  });
}

function itemLookup(profile = {}) {
  const value = {
    skuId: 1, skuCode: "SKU-1", skuName: "Widget", skuStatus: "active", itemStatus: "active",
    inventoryTracked: true, trackingPolicy: "none", shelfLifeDays: null,
    minimumReceiptLifeDays: 0, minimumSaleLifeDays: 0,
    baseUom: { uomId: 5, uomCode: "EA" }, usable: true, reasons: [],
    ...profile
  };
  return {
    async getInventoryProfileInTransaction() { return structuredClone(value); },
    async resolveUomInTransaction() {
      return { skuId: 1, uomId: 8, uomCode: "CASE", toBaseFactor: 12, isBase: false };
    }
  };
}

integrationTest("TASK-014 posts, replays, conflicts and rolls back against real MySQL 26.7.0", { timeout: 90000 }, async (t) => {
  const settings = config();
  const pool = createMySqlDatabasePool(settings);
  const context = new RequestContextService({ services: { require: () => ({}) } });
  const bounded = new MySqlDatabaseService({ pool, config: settings, context });
  t.after(() => bounded.shutdown());
  const database = transactionalDatabase(bounded, context, t.signal);
  const setup = database;
  const [[version]] = await setup.query("SELECT VERSION() AS version, DATABASE() AS db");
  assert.equal(version.version, "26.7.0");
  assert.equal(version.db, settings.database);
  assert.deepEqual((await setup.query("SHOW TABLES"))[0], []);
  await createPrerequisites(setup);
  await setup.execute("INSERT INTO users (id, username) VALUES (7, 'sam')");
  await setup.execute("INSERT INTO item_skus (id, sku_code, sku_name) VALUES (1, 'SKU-1', 'Widget')");
  await setup.execute(
    `INSERT INTO inventory_warehouses
       (id, warehouse_code, normalized_code, warehouse_name, created_at, updated_at)
     VALUES (1, 'WH-1', 'WH-1', 'Main', 1, 1)`
  );
  await setup.execute(
    `INSERT INTO inventory_bins
       (id, warehouse_id, bin_code, normalized_code, created_at, updated_at)
     VALUES (1, 1, 'A-01', 'A-01', 1, 1)`
  );

  let day = "2026-12-10";
  const time = { nowMs: () => Date.parse(day + "T04:00:00Z"), fileDate: () => day };
  const authorize = async () => ({ username: "sam", permissions: ["inventory.operation"] });
  const audit = new InventoryAuditService({
    database,
    logger: { async error() {} },
    time
  });
  const service = new InventoryPostingService({
    database, time, authorize, audit, itemLookup: itemLookup(),
    createMovementGroupId: () => "11111111-1111-4111-8111-111111111111"
  });

  const first = await service.postReceipt(command());
  assert.equal(first.baseQuantity, 24);
  assert.equal(first.lotId, null);
  async function readBalance() {
    const [[row]] = await setup.query(
      "SELECT on_hand_quantity, version, DATE_FORMAT(fifo_anchor_date, '%Y-%m-%d') AS anchor FROM inventory_stock_balances WHERE id = ?",
      [first.balance.id]
    );
    return row;
  }
  const balance = await readBalance();
  assert.deepEqual([Number(balance.on_hand_quantity), Number(balance.version)], [24, 2]);
  assert.equal(balance.anchor, "2026-12-10");
  day = "2026-12-11";
  const replay = await service.postReceipt(command());
  assert.deepEqual(replay, first);
  assert.deepEqual(await readBalance(), balance);
  const [[counts]] = await setup.query(
    `SELECT
       (SELECT COUNT(*) FROM inventory_operation_requests) AS operations,
       (SELECT COUNT(*) FROM inventory_movements) AS movements,
       (SELECT COUNT(*) FROM inventory_audit_logs) AS audits`
  );
  assert.deepEqual([Number(counts.operations), Number(counts.movements), Number(counts.audits)], [1, 1, 1]);

  await assert.rejects(
    () => service.postReceipt(command({ quantity: 3 })),
    (error) => error.code === "INVENTORY_SOURCE_CONFLICT"
  );

  const failing = new InventoryPostingService({
    database, time, authorize, itemLookup: itemLookup(),
    audit: { async recordSucceeded() { throw new Error("injected audit failure"); } },
    createMovementGroupId: () => "22222222-2222-4222-8222-222222222222"
  });
  await assert.rejects(
    () => failing.postReceipt(command({ eventId: "posted-2" })),
    (error) => error.code === "DATABASE_TRANSACTION_FAILED" && error.cause?.message === "injected audit failure"
  );
  const [[afterFailure]] = await setup.query(
    `SELECT
       (SELECT on_hand_quantity FROM inventory_stock_balances WHERE id = ?) AS quantity,
       (SELECT COUNT(*) FROM inventory_operation_requests) AS operations,
       (SELECT COUNT(*) FROM inventory_movements) AS movements,
       (SELECT COUNT(*) FROM inventory_audit_logs) AS audits`,
    [first.balance.id]
  );
  assert.deepEqual(
    [Number(afterFailure.quantity), Number(afterFailure.operations), Number(afterFailure.movements), Number(afterFailure.audits)],
    [24, 1, 1, 1]
  );
  assert.deepEqual(await readBalance(), balance);

  const next = new InventoryPostingService({ database, time, authorize, audit, itemLookup: itemLookup() });
  await next.postReceipt(command({ eventId: "posted-2" }));
  const replenished = await readBalance();
  assert.deepEqual([Number(replenished.on_hand_quantity), Number(replenished.version), replenished.anchor],
    [48, 3, "2026-12-10"]);
});
