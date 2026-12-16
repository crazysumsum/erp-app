import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { parse } from "csv-parse/sync";
import { SalesAuditService } from "../../src/modules/sales/SalesAuditService.js";
import { SalesReportService } from "../../src/modules/sales/SalesReportService.js";
import { SalesOrderService } from "../../src/modules/sales/SalesOrderService.js";
import { setup, stock } from "../sales/phase2/fixtures.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

const report = "/api/v1/sales-reports/orders";

async function startReport(f) {
  const { url } = await f.app.start();
  const token = await f.app.services.require("jwt").issue({ roles: f.claims.claimedRoles, permissions: f.claims.claimedPermissions }, {
    subject: String(f.userId), version: await f.app.services.require("tokenRevocation").currentVersion(String(f.userId)),
    authTime: Math.floor(f.now / 1000)
  });
  return (path, { auth = true, signal } = {}) => fetch(url + path, { signal, headers: auth ? { Authorization: `Bearer ${token}` } : {} });
}

async function audits(f) {
  const [rows] = await f.db.query("SELECT * FROM sales_audit_logs WHERE action='sales.report.export' AND actor_user_id=? ORDER BY id", [f.userId]);
  return rows;
}

integrationTest("Sales report and CSV show the same confirmed order lines, filters and permissions", async t => {
  const f = await setup(t);
  const [[customer]] = await f.db.query("SELECT customer_code FROM customers WHERE id=?", [f.customerId]);
  const [[sku]] = await f.db.query("SELECT sku_code FROM item_skus WHERE id=?", [f.skuId]);
  const unsafeName = "=SYNTHETIC SKU";
  await f.db.execute("UPDATE item_skus SET sku_name=? WHERE id=?", [unsafeName, f.skuId]);
  const units = { created_at: f.now, updated_at: f.now };
  const secondCode = "report-" + randomUUID();
  const secondSkuId = await f.insert("item_skus", {
    item_id: f.itemId, sku_code: secondCode, sku_name: "Second synthetic", status: "active", sellable: 1, ...units
  });
  const secondUomCode = "box-" + randomUUID().slice(0, 8);
  const secondUomId = await f.insert("item_uoms", { code: secondUomCode, name: "Synthetic box", status: "active", ...units });
  const secondSkuUomId = await f.insert("item_sku_uoms", {
    sku_id: secondSkuId, uom_id: secondUomId, to_base_factor: 1, is_base: 1, is_default_sale: 1, ...units
  });
  await stock(f, 0);
  await stock(f, 0, secondSkuId);

  const date = f.time.fileDate();
  const dayOffset = days => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
  const { salesOrder } = await new SalesOrderService(f).create({
    claims: f.claims,
    input: { eventId: randomUUID(), customerId: f.customerId, currencyCode: f.currency, fulfillmentWarehouseId: f.warehouseId,
      orderDate: date, lines: [
        { skuId: f.skuId, skuUomId: f.skuUomId, quantity: "2", unitSellingPrice: "1.2500" },
        { skuId: secondSkuId, skuUomId: secondSkuUomId, quantity: "4", unitSellingPrice: "3.0000" }
      ] }
  });
  await f.service().confirm({ claims: f.claims, id: salesOrder.id, input: { eventId: randomUUID(), version: 1 } });

  const request = await startReport(f);
  const query = new URLSearchParams({ dateFrom: date, dateTo: date, customerCode: customer.customer_code });
  const view = async params => {
    const response = await request(`${report}?${params}`);
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };

  const combined = await view(query);
  assert.equal(combined.total, 2);
  assert.deepEqual(combined.items.map(line => line.orderNumber), [salesOrder.number, salesOrder.number]);
  assert.notEqual(combined.items[0].salesUomCode, combined.items[1].salesUomCode);
  assert.equal((await view(new URLSearchParams({ ...Object.fromEntries(query), page: "2", pageSize: "1" }))).items[0].skuCode, secondCode);

  query.set("skuCode", sku.sku_code);
  const filtered = await view(query);
  assert.equal(filtered.total, 1);
  const [line] = filtered.items;
  assert.equal(line.skuName, unsafeName);
  assert.equal(line.quantity, "2.000000");
  assert.equal(line.lineAmount, "2.5000");
  assert.equal(line.currencyCode, f.currency);

  const csv = await request(`${report}/csv?${query}`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-disposition"), /attachment.*sales-report.*\.csv/u);
  const [audit] = await audits(f);
  assert.equal(audit.request_id, csv.headers.get("x-request-id"));
  assert.equal(audit.correlation_id, audit.request_id);
  assert.equal(audit.event_id, "");
  assert.equal(audit.target_id, null);
  assert.equal(audit.target_type, "REPORT_EXPORT");
  assert.equal(audit.target_number, "SALES_ORDERS_CSV");
  assert.equal(audit.outcome, "SUCCESS");
  assert.equal(audit.reason, "EXPORT");
  assert.deepEqual(audit.details, { dateFrom: date, dateTo: date, hasCustomerFilter: true,
    hasSkuFilter: true, rowCount: 1, resultCode: "EXPORT" });
  const data = parse(await csv.text(), { bom: true, columns: true });
  assert.equal(data.length, 1);
  for (const key of ["orderNumber", "orderDate", "customerCode", "skuCode", "quantity", "lineAmount", "currencyCode"]) {
    assert.equal(data[0][key], line[key]);
  }
  assert.equal(data[0].skuName, "'" + unsafeName);
  assert.equal((await view(new URLSearchParams({ dateFrom: date, dateTo: date, customerCode: "not-this-customer", skuCode: sku.sku_code }))).total, 0);
  assert.equal((await view(new URLSearchParams({ dateFrom: dayOffset(-2), dateTo: dayOffset(-1), customerCode: customer.customer_code }))).total, 0);
  assert.equal((await request(`${report}?dateFrom=${dayOffset(1)}&dateTo=${date}`)).status, 400);
  assert.equal((await request(`${report}/csv?${query}`, { auth: false })).status, 401);

  await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.view'", [f.roleId]);
  assert.equal((await request(`${report}?${query}`)).status, 403);
  assert.equal((await request(`${report}/csv?${query}`)).status, 403);
  assert.equal((await audits(f)).length, 1);
});

integrationTest("Sales CSV audit rollback blocks the file and preserves a failed request's original status", async t => {
  const f = await setup(t);
  const request = await startReport(f);
  const record = SalesAuditService.prototype.recordReportExport;
  const attempts = [];
  t.mock.method(SalesAuditService.prototype, "recordReportExport", async function(tx, entry) {
    await record.call(this, tx, entry);
    attempts.push(entry.resultCode);
    throw new Error("synthetic audit rollback");
  });
  const response = await request(`${report}/csv?dateFrom=2026-01-01&dateTo=2026-01-02`);
  assert.equal(response.status, 503);
  assert.equal(response.headers.has("content-disposition"), false);
  assert.equal((await response.json()).error.code, "SERVICE_UNAVAILABLE");
  const queryFailure = new Error("synthetic query failure");
  const database = { withTransaction: work => f.database.withTransaction(tx => work({
    query(sql, args) {
      if (sql.includes("FROM sales_orders o")) throw queryFailure;
      return tx.query(sql, args);
    },
    execute: (sql, args) => tx.execute(sql, args)
  })) };
  const service = new SalesReportService({ database, time: f.time, logger: f.logger });
  await assert.rejects(service.exportCsv(exportRequest(f), () => assert.fail("unexpected rendering")),
    error => error.code === "DATABASE_TRANSACTION_FAILED" && error.cause === queryFailure);
  assert.deepEqual(attempts, ["EXPORT", "QUERY_FAILED"]);
  assert.deepEqual(await audits(f), []);
});

function exportRequest(f) {
  return { claims: f.claims, query: { dateFrom: "2026-01-01", dateTo: "2026-01-02" },
    trace: { requestId: randomUUID(), correlationId: "", ipAddress: "" } };
}

integrationTest("Sales CSV renderer failure records only a safe classification after releasing the read transaction", async t => {
  const f = await setup(t);
  const error = new Error("private rendering detail");
  const request = exportRequest(f);
  await assert.rejects(new SalesReportService(f).exportCsv(request, () => {
    assert.ok(!f.database.context.get()?.databaseTransaction);
    throw error;
  }), caught => caught === error);
  const [audit] = await audits(f);
  assert.equal(audit.outcome, "FAILED");
  assert.equal(audit.reason, "RENDER_FAILED");
  assert.deepEqual(audit.details, { ...request.query, hasCustomerFilter: false,
    hasSkuFilter: false, rowCount: null, resultCode: "RENDER_FAILED" });
});

integrationTest("Sales CSV indeterminate audit commit withholds the file without a contradictory failure row", async t => {
  const f = await setup(t);
  const events = [];
  let transactions = 0;
  const database = { async withTransaction(...args) {
    const result = await f.database.withTransaction(...args);
    if (++transactions === 2) throw Object.assign(new Error("lost acknowledgement"), { code: "DATABASE_TRANSACTION_INDETERMINATE" });
    return result;
  } };
  const service = new SalesReportService({ database, time: f.time, logger: { error: (...args) => events.push(args) } });
  const request = exportRequest(f);
  await assert.rejects(service.exportCsv(request, () => Buffer.from("header")), { code: "SERVICE_UNAVAILABLE", statusCode: 503 });
  assert.deepEqual((await audits(f)).map(row => row.outcome), ["SUCCESS"]);
  assert.equal(transactions, 2);
  assert.equal(events[0][0], "sales.report.audit_commit_indeterminate");
  assert.deepEqual(events[0][2], { requestId: request.trace.requestId });
});

integrationTest("Sales CSV over-limit result preserves 422 and records a failed export without rendering", async t => {
  const f = await setup(t);
  const database = { withTransaction: work => f.database.withTransaction(tx => work({
    // Exercise the guard without creating or fetching a large dataset.
    query: (sql, args) => sql.includes("FROM sales_orders o") ? [{ length: 5001 }] : tx.query(sql, args),
    execute: (sql, args) => tx.execute(sql, args)
  })) };
  const service = new SalesReportService({ database, time: f.time, logger: f.logger });
  await assert.rejects(service.exportCsv(exportRequest(f), () => assert.fail("unexpected rendering")),
    { code: "SALES_REPORT_EXPORT_LIMIT_EXCEEDED", statusCode: 422 });
  const [audit] = await audits(f);
  assert.equal(audit.outcome, "FAILED");
  assert.equal(audit.reason, "REPORT_TOO_LARGE");
  assert.equal(audit.details.rowCount, null);
  assert.equal(audit.details.resultCode, audit.reason);
});

integrationTest("Sales CSV reversed dates preserve the validation error without export audit", async t => {
  const f = await setup(t);
  const request = await startReport(f);
  const invalid = await request(`${report}/csv?dateFrom=2026-01-02&dateTo=2026-01-01`);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, "SALES_DATE_INVALID");
  assert.deepEqual(await audits(f), []);
});

integrationTest("Sales CSV client disconnect during the query still commits one failed audit", { timeout: 15000 }, async t => {
  const f = await setup(t);
  const request = await startReport(f);
  const client = new AbortController();
  const errors = t.mock.method(f.logger, "error");
  const exports = t.mock.method(SalesReportService.prototype, "exportCsv");
  const transact = f.database.withTransaction.bind(f.database);
  t.mock.method(f.database, "withTransaction", (work, options) => transact(async (tx, context) => {
    const query = tx.query.bind(tx);
    tx.query = async (sql, ...args) => {
      if (sql.includes("FROM sales_orders o")) {
        // Disconnect after authorization, before the report transaction can finish.
        const disconnected = once(options.signal, "abort");
        client.abort();
        await disconnected;
        options.signal.throwIfAborted();
      }
      return query(sql, ...args);
    };
    return work(tx, context);
  }, options));

  await assert.rejects(request(`${report}/csv?dateFrom=2026-01-01&dateTo=2026-01-02`, { signal: client.signal }),
    { name: "AbortError" });
  assert.equal(exports.mock.callCount(), 1);
  const call = exports.mock.calls[0];
  await assert.rejects(call.result);
  assert.equal(call.arguments[0].signal.reason.message, "Client disconnected");
  const rows = await audits(f);
  assert.deepEqual(rows.map(row => [row.request_id, row.outcome, row.reason, row.details.resultCode]),
    [[call.arguments[0].trace.requestId, "FAILED", "QUERY_FAILED", "QUERY_FAILED"]]);
  assert.equal(errors.mock.calls.some(entry => entry.arguments[0] === "sales.report.audit_failed"), false);
});
