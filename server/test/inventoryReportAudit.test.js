import assert from "node:assert/strict";
import test from "node:test";
import {
  ExportInventoryReservationsHandler, ExportInventoryTransfersHandler,
  ExportInventoryStocksHandler, ExportInventoryMovementsHandler, ExportInventoryExpiryHandler, ExportInventoryValuationHandler
} from "../src/handlers/inventory/reportHandlers.js";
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
    const result = await work(tx);
    events.push("commit");
    return result;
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

function valuationFixture(summary = {}) {
  const f = setup(ExportInventoryValuationHandler);
  const permissions = ["inventory.view", "inventory.cost.view"];
  f.req.auth.claims.permissions = [...permissions];
  const query = f.tx.query;
  f.tx.query = async (sql, params) => {
    if (sql.includes("FROM permissions")) return [permissions.map(name => ({ name }))];
    if (!sql.includes("WITH physical AS")) return query(sql, params);
    f.events.push("valuation");
    return [[{ row_type: "ON_HAND", sku_code: "private", warehouse_code: "W", lot_number: "=LOT",
      quantity: "2", unit_cost_hkd: "1.2345", value_hkd: "2.4690", total_value_hkd: "2.4690", row_count: 1, ...summary }]];
  };
  return { ...f, permissions };
}

test("Valuation CSV counts TOTAL but not the header and keeps raw filters and costs out of audit", async () => {
  const { handler, req, writes } = valuationFixture();
  req.input.query = { skuCode: "private", warehouseCode: "W", lotNumber: "=LOT" };
  const file = await handler.execute(req);
  assert.match(file.buffer.toString(), /ON_HAND,private,W,'=LOT,2,1\.2345,2\.4690\r\nTOTAL,,,,,,2\.4690\r\n$/);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(6, 9), ["INVENTORY_VALUATION_CSV", "SUCCEEDED", "EXPORT"]);
  assert.deepEqual(JSON.parse(writes[0][10]), {
    hasWarehouseFilter: true, hasSkuFilter: true, hasLotFilter: true, rowCount: 2, resultCode: "EXPORT"
  });
  assert.doesNotMatch(JSON.stringify(writes), /private|=LOT|1\.2345|2\.4690/);
});

test("Valuation CSV requires cost access in the read transaction and rechecks it after SELECT", async () => {
  const { handler, req, tx, permissions, events, writes } = valuationFixture();
  permissions.pop();
  req.auth.claims.permissions = [...permissions];
  await assert.rejects(handler.execute(req), { code: "PERMISSION_STALE" });
  assert.ok(!events.includes("valuation"));
  permissions.push("inventory.cost.view");
  req.auth.claims.permissions = [...permissions];
  const query = tx.query;
  tx.query = async (sql, params) => {
    const rows = await query(sql, params);
    if (sql.includes("WITH physical AS")) permissions.pop();
    return rows;
  };
  await assert.rejects(handler.execute(req), { code: "PERMISSION_STALE" });
  assert.ok(events.includes("valuation"));
  assert.deepEqual(writes, []);
});

test("Valuation CSV records overflow including TOTAL and preserves the 422", async () => {
  const { handler, req, writes } = valuationFixture({ row_count: 5000 });
  await assert.rejects(handler.execute(req), { statusCode: 422, code: "INVENTORY_REPORT_TOO_LARGE" });
  assert.deepEqual(writes.map(p => p.slice(6, 9)), [["INVENTORY_VALUATION_CSV", "FAILED", "REPORT_TOO_LARGE"]]);
  assert.equal(JSON.parse(writes[0][10]).rowCount, null);
});

test("Valuation CSV records an unbalanced warehouse query without copying the filter", async () => {
  const { handler, req, writes } = valuationFixture({ pool_gap: 1 });
  req.input.query = { warehouseCode: "private" };
  await assert.rejects(handler.execute(req), { statusCode: 409, code: "INVENTORY_VALUATION_POOL_MISMATCH" });
  assert.deepEqual(writes.map(p => p.slice(6, 9)), [["INVENTORY_VALUATION_CSV", "FAILED", "QUERY_FAILED"]]);
  assert.deepEqual(JSON.parse(writes[0][10]), {
    hasWarehouseFilter: true, hasSkuFilter: false, hasLotFilter: false, rowCount: null, resultCode: "QUERY_FAILED"
  });
  assert.doesNotMatch(JSON.stringify(writes), /private/);
});

test("Valuation CSV preserves pool mismatch when failure audit is unavailable", async () => {
  const { handler, req, tx, logs } = valuationFixture({ pool_gap: 1 });
  tx.execute = async () => { throw new Error("private"); };
  await assert.rejects(handler.execute(req), { statusCode: 409, code: "INVENTORY_VALUATION_POOL_MISMATCH" });
  assert.deepEqual(logs.map(([event]) => event), ["inventory.report.failure_audit_unavailable"]);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test("Valuation CSV records rendering failure without the error text", async () => {
  const { handler, req, writes } = valuationFixture();
  const error = new Error("private");
  handler.report = () => { throw error; };
  await assert.rejects(handler.execute(req), e => e === error);
  assert.deepEqual(writes.map(p => p.slice(6, 9)), [["INVENTORY_VALUATION_CSV", "FAILED", "RENDER_FAILED"]]);
  assert.doesNotMatch(JSON.stringify(writes), /private/);
});

function expiryFixture(rows = []) {
  const f = setup(ExportInventoryExpiryHandler);
  const calls = [];
  const query = f.tx.query;
  f.tx.query = async (sql, params) => {
    if (!sql.includes("FROM inventory_lots l")) return query(sql, params);
    calls.push({ sql, params });
    return [rows];
  };
  return { ...f, calls };
}

test("Expiry export defaults to expired lots and bounds the single query before CSV", async () => {
  const { handler, req, calls, writes } = expiryFixture();
  const file = await handler.execute(req);
  assert.equal(file.fileName, "inventory-expiry.csv");
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /l\.expiry_date < \?/);
  assert.deepEqual(calls[0].params, ["2026-12-16", 5001, 0]);
  assert.equal(JSON.parse(writes[0][10]).rowCount, 0);
});

test("Expiry export includes today through the final day and preserves status, warehouse, sort and escaping", async () => {
  const { handler, req, calls, writes } = expiryFixture();
  req.input.query = { expiryState: "WITHIN_DAYS", withinDays: 2, warehouseId: 123, skuId: 67,
    lot: "private%_", status: "DAMAGED", sortBy: "expiryDate", descending: true };
  await handler.execute(req);
  assert.match(calls[0].sql, /l\.expiry_date >= \? AND l\.expiry_date <= \?/);
  assert.match(calls[0].sql, /ORDER BY l\.expiry_date DESC, l\.id DESC/);
  assert.deepEqual(calls[0].params, [67, 123, "%private!%!_%", "DAMAGED", "2026-12-16", "2026-12-18", 5001, 0]);
  assert.deepEqual(JSON.parse(writes[0][10]), { hasWarehouseFilter: true, hasSkuFilter: true, hasBinFilter: false,
    hasLotFilter: true, hasStatusFilter: true, hasExpiryFilter: true, resultCode: "EXPORT", rowCount: 0 });
});

test("Expiry CSV protects text cells and includes only batch identification, expiry and base quantities", () => {
  const { handler } = expiryFixture();
  const file = handler.render([{ sku: { code: "=sku", name: "hidden" }, lotNumber: "+lot", expiryDate: "2026-12-16",
    baseUom: { uomCode: "EA" }, totalOnHand: 6, availableOnHand: 3, quarantined: 2, damaged: 1, cost: "secret" }]);
  assert.equal(file.buffer.toString(), "\uFEFFskuCode,lotNumber,expiryDate,baseUomCode,totalOnHand,availableOnHand,quarantined,damaged\r\n'=sku,'+lot,2026-12-16,EA,6,3,2,1\r\n");
});

test("Expiry export rejects invalid dates before reporting a query failure", async () => {
  const { handler, req, calls, writes } = expiryFixture();
  req.input.query = { expiryFrom: "2026-02-30" };
  await assert.rejects(handler.execute(req), { code: "INVENTORY_INPUT_INVALID" });
  assert.deepEqual(calls, []);
  assert.deepEqual(writes, []);
});

test("Expiry export rejects the overflow sentinel without generating a partial file", async () => {
  const { handler, req, writes } = expiryFixture({ length: 5001 });
  await assert.rejects(handler.execute(req), { code: "INVENTORY_REPORT_TOO_LARGE" });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(6, 9), ["INVENTORY_EXPIRY_CSV", "FAILED", "REPORT_TOO_LARGE"]);
  assert.equal(JSON.parse(writes[0][10]).rowCount, null);
});

test("Expiry export rechecks permissions after reading lots and rejects stale access without export audit", async () => {
  const { handler, req, calls, writes, tx } = expiryFixture();
  const query = tx.query;
  tx.query = (sql, params) => calls.length && sql.includes("FROM users") ? [[]] : query(sql, params);
  await assert.rejects(handler.execute(req), { code: "PERMISSION_STALE" });
  assert.equal(calls.length, 1);
  assert.deepEqual(writes, []);
});

for (const [name, Handler, header] of [
  ["reservations", ExportInventoryReservationsHandler, "reservationId,warehouseCode,skuCode,baseUomCode,status,sourceModule,sourceDocumentType,sourceDocumentId,sourceLineId,originalQuantity,consumedQuantity,releasedQuantity,outstandingQuantity,warehouseSkuUncoveredReserved,createdAt,updatedAt"],
  ["transfers", ExportInventoryTransfersHandler, "transferNumber,status,sourceWarehouseCode,destinationWarehouseCode,lineNumber,skuCode,lotNumber,expiryDate,baseUomCode,quantity,dispatchedQuantity,inTransitQuantity,receivedQuantity,createdAt,dispatchedAt,receivedAt,updatedAt"]
]) {
  const reservations = name === "reservations";
  function reportFixture(rows) {
    const f = setup(Handler), calls = [];
    const query = f.tx.query;
    f.tx.query = async (sql, params) => {
      if (!sql.includes("FROM inventory_")) return query(sql, params);
      calls.push({ sql, params });
      return [rows];
    };
    f.time.timestamp = ms => `company-${ms}`;
    return { ...f, calls };
  }

  test(`FR-REPORT-006 ${name} stable public columns, company time and formula protection`, async () => {
    const row = { id: 7, warehouse_code: "@WH", sku_code: "=sku", base_uom_code: "EA", status: "ACTIVE",
      source_module: "SALES", source_document_type: "SALES_ORDER", source_document_id: "+1", source_line_id: "＝2",
      original_quantity: 8, consumed_quantity: 1, released_quantity: 3, outstanding_quantity: 4, uncovered_reserved: 2,
      created_at: 1, updated_at: 3, source_event_id: "secret", reason: "secret", cost: 88 };
    if (!reservations) Object.assign(row, { transfer_number: "-T", status: "IN_TRANSIT", source_warehouse_code: "A",
      destination_warehouse_code: "B", line_number: 2, lot_number: "@lot", expiry_date: "2027-01-01",
      quantity: 5, in_transit_quantity: 5, dispatched_at: 2, received_at: null });
    const { handler, req } = reportFixture([row]);
    const file = await handler.execute(req);
    assert.equal(file.fileName, `inventory-${name}.csv`);
    const line = reservations ? "7,'@WH,'=sku,EA,ACTIVE,SALES,SALES_ORDER,'+1,'＝2,8,1,3,4,2,company-1,company-3" :
      "'-T,IN_TRANSIT,A,B,2,'=sku,'@lot,2027-01-01,EA,5,5,5,0,company-1,company-2,,company-3";
    assert.equal(file.buffer.toString(), `\uFEFF${header}\r\n${line}\r\n`);
    row.base_uom_code = null;
    await assert.rejects(handler.execute(req), { code: "INVENTORY_DEPENDENCY_UNAVAILABLE" });
  });

  test(`FR-REPORT-006 ${name} single sorted query, inclusive dates and no paging parameters`, async () => {
    const { handler, req, calls } = reportFixture([]);
    req.input.query = { createdFrom: 1, createdTo: 2, sortBy: "createdAt", descending: true,
      ...(reservations ? { warehouseId: 5, uncovered: false, q: "%_" } : { destinationWarehouseId: 5, number: "%_" }) };
    await handler.execute(req);
    assert.equal(calls.length, 1);
    const [{ sql, params }] = calls;
    assert.match(sql, reservations ? /ORDER BY v\.created_at DESC, v\.id DESC/ :
      /ORDER BY t\.created_at DESC, t\.id DESC, l\.line_number ASC, l\.id ASC/);
    assert.match(sql, /created_at >= \?.*created_at <= \?/);
    assert.ok(params.includes(5) && params.includes("%!%!_%"));
    assert.deepEqual(params.slice(-1), [5001]);
    const schema = Handler.api.requestSchema.query;
    assert.equal(schema.additionalProperties, false);
    assert.ok(!("page" in schema.properties) && !("pageSize" in schema.properties));
  });

  test(`FR-REPORT-006 ${name} accepts exactly the limit and rejects overflow before rendering`, async () => {
    const rows = { length: 5000 };
    const { handler, req, writes } = reportFixture(rows);
    let renders = 0;
    handler.render = data => { renders++; return data.length; };
    assert.equal(await handler.execute(req), 5000);
    rows.length++;
    await assert.rejects(handler.execute(req), { code: "INVENTORY_REPORT_TOO_LARGE" });
    assert.equal(renders, 1);
    assert.deepEqual(writes.map(p => p[8]), ["EXPORT", "REPORT_TOO_LARGE"]);
  });
}
