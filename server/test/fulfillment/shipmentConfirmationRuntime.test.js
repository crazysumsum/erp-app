import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { fulfillmentError } from "../../src/modules/fulfillment/fulfillmentErrors.js";
import { ShipmentConfirmationService } from "../../src/modules/fulfillment/ShipmentConfirmationService.js";
import { RequestContextService } from "../../src/services/context/RequestContextService.js";
import { ShipmentConfirmationRuntimeService } from "../../src/services/fulfillment/ShipmentConfirmationRuntimeService.js";
import { MySqlDatabaseService } from "../../src/services/mysqldatabase/MySqlDatabaseService.js";

test("in-flight Shipment confirmation replay omits the stocktake number", { timeout: 5000 }, async t => {
  const permissions = ["fulfillment.operation", "fulfillment.view", "inventory.view"];
  const now = Date.now();
  const time = { nowMs: () => now };
  const context = new RequestContextService({ services: { require: () => time } });
  const secondAuthorized = Promise.withResolvers();
  let commits = 0;
  const connection = {
    async query(statement) {
      const sql = typeof statement === "string" ? statement : statement.sql;
      if (sql.startsWith("SELECT username")) return [[{ username: "warehouse-operator" }]];
      if (sql.startsWith("SELECT r.name")) return [[]];
      if (sql.startsWith("SELECT DISTINCT p.name")) return [permissions.map(name => ({ name }))];
      assert.match(sql, /^SET TRANSACTION ISOLATION LEVEL READ COMMITTED$/u);
      return [[]];
    },
    async beginTransaction() {},
    async commit() {
      if (++commits === 2) secondAuthorized.resolve();
    },
    async rollback() {},
    release() {},
    destroy() {}
  };
  const database = new MySqlDatabaseService({
    pool: { query: connection.query, getConnection: async () => connection },
    config: { connectionLimit: 2, acquireTimeoutMs: 1000, queryTimeoutMs: 1000, transactionTimeoutMs: 1000 },
    context
  });
  const services = { mysqldatabase: database, time, logging: { logger: { error() {} } } };
  const runtime = new ShipmentConfirmationRuntimeService({
    config: { fulfillment: { operationLeaseMs: 60000 } },
    services: { require: name => services[name] }
  });
  const command = { eventId: "00000000-0000-4000-8000-000000000082", version: 1 };
  const details = { cause: "STOCKTAKE_LOCK", binCode: "BIN-12" };
  const stocktakeLock = { stocktakeNumber: "ST-201", binCode: "BIN-12", count: 1 };
  const rejection = fulfillmentError("FULFILLMENT_STATE_CONFLICT", details);
  rejection.publicDetails = { ...rejection.publicDetails, stocktakeLock };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const start = t.mock.method(ShipmentConfirmationService.prototype, "startConfirmation",
    async () => ({ outcome: "SHIPPING", eventId: command.eventId }));
  t.mock.method(ShipmentConfirmationService.prototype, "ownsStartedConfirmation", () => true);
  t.mock.method(ShipmentConfirmationService.prototype, "completeConfirmation", async () => {
    entered.resolve();
    await release.promise;
    throw rejection;
  });
  const confirm = () => context.storage.run({
    startedAt: new Date(now).toISOString(),
    auth: { claims: { sub: "1", roles: [], permissions } }
  }, () => runtime.confirm("1", command));

  try {
    const first = assert.rejects(confirm(), {
      statusCode: 409, code: "FULFILLMENT_STATE_CONFLICT", publicDetails: { ...details, stocktakeLock }
    });
    await Promise.race([entered.promise, first]);
    const replay = assert.rejects(confirm(), {
      statusCode: 409, code: "FULFILLMENT_STATE_CONFLICT", publicDetails: details
    });
    const responses = Promise.all([first, replay]);
    // Let the authorized replay join the pending operation before its outcome is available.
    await Promise.race([secondAuthorized.promise, replay]);
    await Promise.race([responses, setImmediate()]);
    release.resolve();
    await responses;
    assert.equal(start.mock.callCount(), 1);
  } finally {
    release.resolve();
    await runtime.shutdown();
  }
});
