import assert from "node:assert/strict";
import test from "node:test";
import { ExportInventoryStocksHandler, ExportInventoryMovementsHandler } from "../src/handlers/inventory/reportHandlers.js";
import { InventoryAuditService } from "../src/modules/inventory/InventoryAuditService.js";
import { inventoryError } from "../src/modules/inventory/inventoryErrors.js";

function setup(Handler = ExportInventoryStocksHandler) {
  const writes = [], logs = [], events = [];
  const tx = {
    async query(sql) {
      if (sql.includes("FROM users")) return [[{ username: "verified" }]];
      return [[{ name: sql.includes("FROM roles") ? "viewer" : "inventory.view" }]];
    },
    async execute(sql, params) {
      assert.match(sql, /INSERT INTO inventory_audit_logs/);
      writes.push(params);
      return [{ affectedRows: 1 }];
    }
  };
  const database = { query: tx.query, async withTransaction(work) {
    events.push("write");
    await work(tx);
    events.push("commit");
  } };
  const logger = { async error(...args) { logs.push(args); } };
  const time = { nowMs: () => 123, fileDate: () => "2026-12-16" };
  const handler = new Handler({ mysqldatabase: database, logging: { logger }, time, require(key) { return this[key]; } });
  const req = { requestId: "request-id", ip: "127.0.0.1", input: { query: {} },
    auth: { claims: { sub: "41", roles: ["viewer"], permissions: ["inventory.view"] } } };
  const source = { async rows() { return []; } };
  handler.inventory.readStockReport = handler.inventory.readMovementReport = async (query, { authorize, onValidated }) => {
    onValidated(await authorize(tx));
    const rows = await source.rows();
    await authorize(tx);
    events.push("released");
    return rows;
  };
  return { req, handler, writes, logs, events, source, tx, database, logger, time };
}

test("SEC-012 stocks projects only safe filters and commits after rendering before returning CSV", async () => {
  const { handler, req, events, writes } = setup();
  req.input.query = { warehouseId: 99, lot: "private", q: "private", status: "ALL", expiryState: "ALL", withinDays: 30 };
  const report = handler.report.bind(handler);
  handler.report = (...args) => { const file = report(...args); events.push("rendered"); return file; };
  const file = await handler.execute(req);
  assert.equal(file.fileName, "inventory-stocks.csv");
  assert.deepEqual(events, ["released", "rendered", "write", "commit"]);
  assert.equal(writes.length, 1);
  const [p] = writes;
  assert.deepEqual(p.slice(0, 10), [123, 41, "verified", "inventory.export", "REPORT_EXPORT", null, "INVENTORY_STOCKS_CSV", "SUCCEEDED", "EXPORT", ""]);
  assert.deepEqual(p.slice(11), [null, null, "request-id", "request-id", "127.0.0.1"]);
  assert.deepEqual(JSON.parse(p[10]), { hasWarehouseFilter: true, hasBinFilter: false, hasSkuFilter: false, hasLotFilter: true,
    hasSearchFilter: true, hasExpiryFilter: false, hasStatusFilter: false, hasAvailabilityFilter: false, rowCount: 0, resultCode: "EXPORT" });
});

test("SEC-012 movements preserves exact posted milliseconds and counts detail rows only", async () => {
  const { handler, req, source, writes } = setup(ExportInventoryMovementsHandler);
  req.input.query = { postedFrom: 0, postedTo: 123, sourceDocumentId: "private", actorId: 31, skuId: 42 };
  source.rows = async () => [{ movementId: 1, warehouse: {}, sku: {}, source: {}, postedAt: 101 }];
  assert.equal((await handler.execute(req)).fileName, "inventory-movements.csv");
  assert.equal(writes[0][6], "INVENTORY_MOVEMENTS_CSV");
  assert.deepEqual(JSON.parse(writes[0][10]), { postedFromMs: 0, postedToMs: 123, hasWarehouseFilter: false,
    hasBinFilter: false, hasSkuFilter: true, hasLotFilter: false, hasActorFilter: true, hasMovementTypeFilter: false,
    hasSourceModuleFilter: false, hasSourceDocumentTypeFilter: false, hasSourceDocumentIdFilter: true, rowCount: 1, resultCode: "EXPORT" });
});

for (const code of ["REPORT_TOO_LARGE", "QUERY_FAILED", "RENDER_FAILED"]) {
  test(`SEC-012 ${code} persists one safe failure and propagates the original error`, async () => {
    const { handler, req, source, writes } = setup();
    const error = code === "REPORT_TOO_LARGE" ? inventoryError("INVENTORY_REPORT_TOO_LARGE") : new Error("private");
    if (code === "RENDER_FAILED") handler.report = () => { throw error; };
    else source.rows = async () => { throw error; };
    await assert.rejects(handler.execute(req), e => e === error);
    assert.equal(writes.length, 1);
    const [p] = writes;
    assert.deepEqual(p.slice(7, 10), ["FAILED", code, ""]);
    assert.equal(JSON.parse(p[10]).resultCode, code);
    assert.equal(JSON.parse(p[10]).rowCount, null);
    assert.equal(p[11], null);
    assert.doesNotMatch(JSON.stringify(p), /private/);
  });
}

test("SEC-012 failed failure-audit alerts with request ID and cannot mask query error", async () => {
  const { handler, req, source, tx, logs } = setup();
  const original = new Error("private query");
  source.rows = async () => { throw original; };
  tx.execute = async () => { throw new Error("private DB"); };
  await assert.rejects(handler.execute(req), e => e === original);
  assert.equal(logs.length, 1);
  assert.match(JSON.stringify(logs), /request-id/);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test("SEC-012 ambiguous commit fails closed without a contradictory audit even when logging throws", async () => {
  const { handler, req, database, writes, logger } = setup();
  const write = database.withTransaction;
  database.withTransaction = async work => { await write(work); throw Object.assign(new Error("unknown commit"), { code: "DATABASE_TRANSACTION_INDETERMINATE" }); };
  logger.error = async () => { throw new Error("logging unavailable"); };
  await assert.rejects(handler.execute(req), { statusCode: 503, publicCode: "SERVICE_UNAVAILABLE" });
  assert.deepEqual(writes.map(p => p[7]), ["SUCCEEDED"]);
});

test("SEC-012 invalid report descriptions and generic audit filter keys are rejected before SQL", async () => {
  const { database, logger, time, tx, writes } = setup();
  const audit = new InventoryAuditService({ database, logger, time });
  const input = { actor: { id: 41, username: "verified" }, report: "INVENTORY_STOCKS_CSV", query: {}, resultCode: "EXPORT", rowCount: 0 };
  for (const change of [{ report: "other" }, { resultCode: "private" }, { rowCount: -1 }, { resultCode: "QUERY_FAILED" }]) {
    await assert.rejects(audit.recordReportExport({ ...input, ...change }), TypeError);
  }
  await assert.rejects(audit.recordSucceeded(tx, { actorUserId: 41, actorLabel: "verified", action: "inventory.export",
    targetType: "stocktake", targetLabel: "stocktake", beforeSummary: { hasSkuFilter: true } }), /Unsupported/);
  assert.equal(writes.length, 0);
});
