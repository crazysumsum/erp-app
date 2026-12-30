/**
 * TASK-032／TC-006、TC-007：GR Confirm 經真 HTTP、真 JWT、真 MySQL 同真 Inventory batch posting（設計 §3.5、§8.7；AC-036～042）。
 * Fixture（全檔共用一次）：receiver（view＋receiving.operation）、viewer（只有 view）、1 個 Supplier、2 個 SKU
 * （A：tracking none、Base EA＋Purchase BOX×12；B：tracking batch、只有 EA）、2 個倉 3 個 Bin；PO 用 SQL 直接寫。
 * 每案最多 2 張 PO、2 張 GR、2 個 detail。故障注入用同 process 嘅 prototype patch 或者臨時 trigger，案完即還原。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import mysql from "mysql2/promise";
import { parse } from "csv-parse/sync";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { createTestDevice } from "../../test-support/testDevice.js";
import { hasActiveGoodsReceiptInvoiceInTransaction } from "../../src/modules/accounts-payable/hasActiveGoodsReceiptInvoiceInTransaction.js";
import { InventoryPostingService } from "../../src/modules/inventory/InventoryPostingService.js";
import { ItemAdminService } from "../../src/modules/item/ItemAdminService.js";
import { issuePurchaseReversalContext } from "../../src/modules/inventory/InventoryPurchaseContext.js";
import { PurchasingAuditService } from "../../src/modules/purchasing/PurchasingAuditService.js";
import { readSupplierInvoiceSourcesInTransaction } from "../../src/modules/purchasing/readSupplierInvoiceSourcesInTransaction.js";
import { PurchasingOperationService } from "../../src/modules/purchasing/PurchasingOperationService.js";
import { PurchasingSupplyProjectionService, reconcileRecentPurchasingSupply } from "../../src/modules/purchasing/PurchasingSupplyProjectionService.js";
import { SupplierRelationService } from "../../src/modules/supplier/SupplierRelationService.js";
import { ReceiptReversalService } from "../../src/modules/purchasing/ReceiptReversalService.js";
import { readPostedSupplierReturnQuantitiesInTransaction } from "../../src/modules/returns/readPostedSupplierReturnQuantitiesInTransaction.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const MONTH = "209812", ORDER_DATE = "2025-12-01", RECEIPT_DATE = "2025-12-02";
let shared = null;

async function runCleanups(cleanups) {
  const errors = [];
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  return errors;
}

function createReceiptTestApplication() {
  const source = defaultConfigurationSource();
  return createApplication({ configurationSource: { ...source, application: { ...source.application, port: 0 },
    requestLimiter: { ...source.requestLimiter, maxRequestsPerIpPerWindow: 100_000 } } });
}

async function setup() {
  const cleanups = [];
  const application = await createReceiptTestApplication();
  cleanups.push(() => application.shutdown("purchasing_goods_receipt_confirm_integration_complete"));
  try {
    const db = application.services.require("mysqldatabase"), jwt = application.services.require("jwt");
    const tag = randomUUID().replaceAll("-", "").slice(0, 12), now = Date.now();
    const insert = async (table, row) => Number((await db.query(`INSERT INTO ${table} SET ?`, [row]))[0].insertId);
    const person = async (suffix, permissions, password) => {
      const name = `gr_confirm_${suffix}_${tag}`, role = await insert("roles", { name, created_at: now });
      cleanups.push(() => db.query("DELETE FROM roles WHERE id = ?", [role]), () => db.query("DELETE FROM role_permissions WHERE role_id = ?", [role]));
      for (const permission of permissions) await db.query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [role, permission]);
      const id = await insert("users", { username: name, password_hash: password ? await hashPassword(password) : "synthetic",
        display_name: `User ${suffix}`, created_at: now, updated_at: now });
      cleanups.push(() => db.query("DELETE FROM users WHERE id = ?", [id]), () => db.query("DELETE FROM fr_token_versions WHERE subject = ?", [String(id)]),
        () => db.query("DELETE FROM user_roles WHERE user_id = ?", [id]));
      await db.query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [id, role]);
      const version = await application.services.require("tokenRevocation").currentVersion(String(id));
      const issue = async (granted, extraClaims) => jwt.issue({ roles: [name], permissions: granted, ...extraClaims },
        { subject: String(id), version, authTime: Math.floor(Date.now() / 1000) });
      return { id, role, name, version, issue, token: await issue(permissions) };
    };
    const receiver = await person("receiver", ["purchasing.view", "receiving.operation"]), viewer = await person("viewer", ["purchasing.view"]);
    const overrider = await person("overrider", ["purchasing.view", "receiving.operation", "receiving.expiry.override"]);
    const other = await person("other", ["purchasing.view", "receiving.operation"]);
    const supplier = await insert("suppliers", { supplier_code: `GRC-${tag}`, supplier_code_key: `grc-${tag}`, supplier_name: "Confirm Supplier",
      supplier_name_key: "confirm supplier", default_currency_code: "HKD", status: "active", created_at: now, updated_at: now });
    const item = await insert("items", { name: `GR confirm ${tag}`, status: "active", created_at: now, updated_at: now });
    const each = await insert("item_uoms", { code: `E${tag}`, name: "Each", created_at: now, updated_at: now });
    const box = await insert("item_uoms", { code: `X${tag}`, name: "Box", created_at: now, updated_at: now });
    const sku = async (suffix, trackingPolicy) => insert("item_skus", { item_id: item, sku_code: `GRC-${tag}-${suffix}`, sku_name: `Confirm SKU ${suffix}`,
      status: "active", purchasable: 1, inventory_tracked: 1, tracking_policy: trackingPolicy, created_at: now, updated_at: now });
    const skuA = await sku("a", "none"), skuB = await sku("b", "batch");
    await insert("item_sku_uoms", { sku_id: skuA, uom_id: each, to_base_factor: 1, is_base: 1, created_at: now, updated_at: now });
    const boxA = await insert("item_sku_uoms", { sku_id: skuA, uom_id: box, to_base_factor: 12, is_base: 0, created_at: now, updated_at: now });
    const eachB = await insert("item_sku_uoms", { sku_id: skuB, uom_id: each, to_base_factor: 1, is_base: 1, created_at: now, updated_at: now });
    const warehouse = async (suffix) => insert("inventory_warehouses", { warehouse_code: `C${tag}${suffix}`, normalized_code: `c${tag}${suffix}`,
      warehouse_name: `C ${suffix}`, created_at: now, updated_at: now });
    const w1 = await warehouse("1"), w2 = await warehouse("2");
    const bin = async (warehouseId, suffix) => insert("inventory_bins", { warehouse_id: warehouseId, bin_code: `B${suffix}`, normalized_code: `b${suffix}`,
      created_at: now, updated_at: now });
    const b1 = await bin(w1, "1"), b3 = await bin(w1, "3"), b2 = await bin(w2, "2");
    /** line A（SKU A，BOX×12，訂 2 BOX＝24）同 line B（SKU B，batch，訂 10 EA）；最後先改表頭狀態（line trigger）。 */
    const order = async (status = "CONFIRMED", { minLifeB = null, supplierId = supplier, currencyCode = "HKD", paymentTerm = null, supplierItemCode = "", trackingB = "batch", factorA = 12, sameSku = false } = {}) => {
      const [[{ next }]] = await db.query("SELECT COALESCE(MAX(sequence_no), 0) + 1 AS next FROM purchase_orders WHERE document_year_month = ?", [MONTH]);
      const [[vendor]] = await db.query("SELECT supplier_code, supplier_name FROM suppliers WHERE id = ?", [supplierId]);
      const [[currency]] = await db.query("SELECT name, decimal_places FROM currencies WHERE code = ?", [currencyCode]);
      const id = await insert("purchase_orders", { po_number: `PO-${MONTH}-${String(next).padStart(6, "0")}`, document_year_month: MONTH, sequence_no: Number(next),
        supplier_id: supplierId, supplier_code_snapshot: vendor.supplier_code, supplier_name_snapshot: vendor.supplier_name,
        currency_code: currencyCode, currency_name_snapshot: currency.name, currency_decimal_places_snapshot: currency.decimal_places,
        payment_term_id: paymentTerm?.id ?? null, payment_term_snapshot: paymentTerm ? JSON.stringify(paymentTerm.snapshot) : null,
        order_date: ORDER_DATE, buyer_id: receiver.id, buyer_label: "Buyer", total_amount: "34.0000", subtotal_amount: "34.0000",
        has_outstanding: 1, created_at: now, updated_at: now, created_by: receiver.id, created_by_label: "receiver", updated_by: receiver.id, updated_by_label: "receiver" });
      const line = (number, fields) => insert("purchase_order_lines", { purchase_order_id: id, line_number: number, inventory_tracked_snapshot: 1,
        base_uom_id: each, base_uom_code_snapshot: `E${tag}`, unit_price: "1.0000", line_amount: "1.0000", has_outstanding: 1, created_at: now, updated_at: now, ...fields });
      const skuLine = { sku_id: skuA, sku_code_snapshot: `GRC-${tag}-a`, sku_name_snapshot: "Confirm SKU a", tracking_policy_snapshot: "none",
        purchase_sku_uom_id: boxA, purchase_uom_code_snapshot: `X${tag}`, supplier_item_code_snapshot: supplierItemCode,
        uom_to_base_factor_snapshot: factorA, ordered_quantity: "2", ordered_base_quantity: 2 * factorA };
      const lineA = await line(1, skuLine);
      const lineB = await line(2, sameSku ? skuLine : { sku_id: skuB, sku_code_snapshot: `GRC-${tag}-b`, sku_name_snapshot: "Confirm SKU b", tracking_policy_snapshot: trackingB,
        purchase_sku_uom_id: eachB, purchase_uom_code_snapshot: `E${tag}`, uom_to_base_factor_snapshot: 1, ordered_quantity: "10", ordered_base_quantity: 10,
        minimum_receipt_life_days_snapshot: minLifeB });
      await db.query("UPDATE purchase_orders SET status = ?, confirmed_at = ? WHERE id = ?", [status, now, id]);
      return { id, lineA, lineB };
    };
    const { url } = await application.start();
    const send = async (path, { token = receiver.token, body, key = body?.eventId, headers }) => {
      const response = await fetch(`${url}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key,
        "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const read = async (path, token = receiver.token) => {
      const response = await fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() };
    };
    const lookup = async (eventId, token = receiver.token) => {
      const response = await fetch(`${url}/api/v1/purchasing-operations/by-event/${eventId}`, { headers: { Authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() };
    };
    const draft = async (purchaseOrderId) => (await send("/api/v1/goods-receipts/create",
      { body: { eventId: randomUUID(), purchaseOrderId, businessReceiptDate: RECEIPT_DATE } })).body.data.id;
    const confirm = (id, version, lines, { token, eventId = randomUUID(), ...fields } = {}) => send(`/api/v1/goods-receipts/${id}/confirm`,
      { token, body: { eventId, version, businessReceiptDate: RECEIPT_DATE, lines, ...fields } });
    const cancel = (id) => send(`/api/v1/goods-receipts/${id}/cancel`,
      { body: { eventId: randomUUID(), version: 1, reason: "Cancelled for P1 functional test" } });
    const time = application.services.require("time"), today = time.fileDate(time.at(time.nowMs()));
    const header = async (id) => (await db.query(`SELECT status, version, confirmed_at, confirm_event_id, has_over_receipt, has_sku_exception, has_expiry_override, supplier_status_at_confirm,
      supplier_exception_reason FROM goods_receipts WHERE id = ?`, [id]))[0][0];
    const details = async (id) => (await db.query(`SELECT received_base_quantity, inventory_movement_id, inventory_operation_request_id, confirmed_at
      FROM goods_receipt_details WHERE goods_receipt_id = ? ORDER BY detail_number`, [id]))[0];
    const progress = async (poId) => (await db.query(`SELECT gross_received_base_quantity AS gross, net_received_base_quantity AS net, has_outstanding,
      is_over_received FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY id`, [poId]))[0]
      .map((row) => [Number(row.gross), Number(row.net), Number(row.has_outstanding), Number(row.is_over_received)]);
    const po = async (poId) => (await db.query("SELECT status, version, has_outstanding, has_confirmed_receipt FROM purchase_orders WHERE id = ?", [poId]))[0][0];
    const audits = async (id, outcome = "SUCCEEDED") => Number((await db.query(`SELECT COUNT(*) AS total FROM purchasing_audit_logs
      WHERE goods_receipt_id = ? AND action = 'goods_receipt.confirmed' AND outcome = ?`, [id, outcome]))[0][0].total);
    /** Inventory 效果：Movement 數目同 Balance on hand 總數。 */
    const stock = async () => {
      const [[moves]] = await db.query("SELECT COUNT(*) AS total FROM inventory_movements WHERE sku_id IN (?, ?)", [skuA, skuB]);
      const [[balance]] = await db.query("SELECT COALESCE(SUM(on_hand_quantity), 0) AS total FROM inventory_stock_balances WHERE sku_id IN (?, ?)", [skuA, skuB]);
      return [Number(moves.total), Number(balance.total)];
    };
    const context = application.services.require("context");
    const transaction = (work, options) => context.storage.run({ databaseTransaction: null }, () => db.withTransaction(work, options));
    return { application, url, db, cleanups, order, draft, confirm, cancel, lookup, read, send, other, person, overrider, today, skuA, header, details, progress, po, audits, stock,
      receiver, viewer, supplier, each, box, w1, w2, b1, b2, b3, insert, tag, transaction };
  } catch (error) {
    const cleanupErrors = await runCleanups(cleanups);
    throw cleanupErrors.length ? new AggregateError([error, ...cleanupErrors], "Goods receipt confirm fixture setup failed and its cleanup also failed") : error;
  }
}
const fixture = () => (shared ??= setup());
after(async () => {
  if (!shared) return;
  let state;
  try { state = await shared; } catch { return; }
  const errors = await runCleanups(state.cleanups);
  if (errors.length) throw new AggregateError(errors, "Goods receipt confirm fixture cleanup failed");
});
const failure = (result) => [result.status, result.body.error?.code, result.body.error?.details?.field];
const detail = (f, fields = {}) => ({ inputUomId: f.each, receivedQuantity: "1", warehouseId: f.w1, binId: f.b1, stockStatus: "AVAILABLE", ...fields });
/** 標準兩行：A 收 1 BOX（12），B 收 10 EA 批號 L1。 */
const twoLines = (f, poRow, fieldsB = {}) => [
  { purchaseOrderLineId: poRow.lineA, details: [detail(f, { inputUomId: f.box })] },
  { purchaseOrderLineId: poRow.lineB, details: [detail(f, { receivedQuantity: "10", lotNumber: "L1", ...fieldsB })] }];
/** 拒絕後：GR 仍係 Draft version 1、PO 同 Inventory 唔變。 */
async function assertUntouched(f, id, poRow, before) {
  const stored = await f.header(id);
  assert.deepEqual([stored.status, Number(stored.version), stored.confirmed_at], ["DRAFT", 1, null]);
  assert.deepEqual([await f.progress(poRow.id), await f.po(poRow.id), await f.stock()], before);
}
const snapshot = async (f, poRow) => [await f.progress(poRow.id), await f.po(poRow.id), await f.stock()];

async function confirmAgainstCountingStocktake({ canView, bin, binCode }) {
  const f = await fixture();
  const permissions = ["inventory.view", "inventory.operation", "purchasing.view", "receiving.operation"];
  const operator = await f.person(`stocktake_${bin}`, permissions);
  const root = "/api/v1/inventory/stocktakes";
  const stocktakeCommand = (path, documentId, body) => f.send(path, {
    token: operator.token, key: randomUUID(),
    body: { source: { module: "inventory", documentType: "STOCKTAKE", documentId, eventId: randomUUID() }, ...body }
  });
  const created = await stocktakeCommand(`${root}/create`, randomUUID(), { warehouseId: f.w1, binIds: [f[bin]] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { id: stocktakeId, version, operationId } = created.body.data;
  const stocktakeNumber = `ST-${operationId}`;
  const started = await stocktakeCommand(`${root}/${stocktakeId}/start`, String(stocktakeId), { expectedVersion: version });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.data.status, "COUNTING");
  try {
    const order = await f.order(), id = await f.draft(order.id);
    const before = await snapshot(f, order), eventId = randomUUID();
    const lines = [{ purchaseOrderLineId: order.lineA, details: [detail(f, { binId: f[bin] })] }];
    const response = await f.confirm(id, 1, lines, { token: canView ? operator.token : f.receiver.token, eventId });
    assert.deepEqual(failure(response).slice(0, 2), [409, "BIN_LOCKED_BY_STOCKTAKE"]);
    assert.deepEqual(response.body.error.details, { stocktakeLock: canView ? { binCode, stocktakeNumber, count: 1 } : { binCode } });
    assert.match(response.body.error.message, canView ? /待盤點過帳或取消後再試/u : /請聯絡庫存人員/u);
    if (!canView) assert.ok(!JSON.stringify(response.body).includes(stocktakeNumber));
    await assertUntouched(f, id, order, before);
    assert.equal((await f.lookup(eventId, canView ? operator.token : f.receiver.token)).status, 404);
  } finally {
    await f.db.query("DELETE FROM inventory_bin_locks WHERE stocktake_id = ?", [stocktakeId]);
  }
}

integrationTest("UAT-082 GR Confirm shows the locked Bin and Stocktake number with inventory.view", async () => {
  await confirmAgainstCountingStocktake({ canView: true, bin: "b1", binCode: "B1" });
});

integrationTest("UAT-082 GR Confirm shows only the locked Bin without inventory.view", async () => {
  await confirmAgainstCountingStocktake({ canView: false, bin: "b3", binCode: "B3" });
});

integrationTest("BT-M4 收貨日期介於採購單日期至香港今日，建立、儲存與確認拒絕越界", async () => {
  const f = await fixture(), order = await f.order();
  const tomorrow = new Date(Date.parse(`${f.today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const outside = [tomorrow, "2025-11-30", "0001-01-01"];
  const invalidDate = [400, "PURCHASING_INPUT_INVALID", "businessReceiptDate"];
  const create = businessReceiptDate => f.send("/api/v1/goods-receipts/create", {
    body: { eventId: randomUUID(), purchaseOrderId: order.id, businessReceiptDate }
  });
  for (const date of outside) assert.deepEqual(failure(await create(date)), invalidDate);

  const created = await create(ORDER_DATE);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id } = created.body.data;
  const lines = [{ purchaseOrderLineId: order.lineA, details: [detail(f, { inputUomId: f.box })] }];
  const update = businessReceiptDate => f.send(`/api/v1/goods-receipts/${id}/update`, {
    body: { eventId: randomUUID(), version: 1, businessReceiptDate, lines }
  });
  const before = await snapshot(f, order);
  for (const date of outside) {
    assert.deepEqual(failure(await update(date)), invalidDate);
    assert.deepEqual(failure(await f.confirm(id, 1, lines, { businessReceiptDate: date })), invalidDate);
    await assertUntouched(f, id, order, before);
  }
  const updated = await update(f.today);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const confirmed = await f.confirm(id, 2, lines, { businessReceiptDate: f.today });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await f.read(`/api/v1/goods-receipts/${id}`)).body.data.businessReceiptDate, f.today);
});

async function reversalRaceFixture(f) {
  const order = await f.order(), id = await f.draft(order.id);
  const accepted = await f.confirm(id, 1, [{ purchaseOrderLineId: order.lineA, details: [detail(f, { inputUomId: f.box })] }]);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const [[source]] = await f.db.query(`SELECT d.id, d.goods_receipt_line_id, d.inventory_movement_id, g.supplier_code_snapshot, g.supplier_name_snapshot
    FROM goods_receipt_details d JOIN goods_receipts g ON g.id = d.goods_receipt_id WHERE g.id = ?`, [id]);
  const permissions = ["purchasing.view", "inventory.adjust"];
  const user = await f.person(`gr_race_${id}`, permissions);
  const claims = { sub: String(user.id), roles: [user.name], permissions };
  const operations = new PurchasingOperationService();
  const reversal = new ReceiptReversalService({
    database: f.db, operations, time: f.application.services.require("time"), logger: f.application.services.require("logging").logger,
    audit: new PurchasingAuditService({ auditDetailMaxBytes: 8192 }), hasActiveInvoice: hasActiveGoodsReceiptInvoiceInTransaction,
    readReturnedQuantities: readPostedSupplierReturnQuantitiesInTransaction,
    postInventory: () => assert.fail("A concurrently occupied quantity must be rejected before Inventory")
  });
  const input = { eventId: randomUUID(), version: 2, reason: "更正重複入庫記錄",
    details: [{ goodsReceiptDetailId: Number(source.id), baseQuantity: 2 }] };
  return { id, order, source, claims, operations, reversal, input };
}

/** Give the contender a real RR snapshot, then start the conflicting PO lock before the writer commits. */
async function assertConcurrentReversalRejected(f, receipt, countOccupancy, writeOccupancy, code) {
  const { order, id, claims, input, operations, reversal } = receipt;
  const writerLocked = Promise.withResolvers(), contenderWaiting = Promise.withResolvers();
  const writer = f.db.context.storage.run({}, () => f.db.withTransaction(async tx => {
    await tx.query("SELECT id FROM purchase_orders WHERE id = ? FOR UPDATE", [order.id]);
    await tx.query("SELECT id FROM goods_receipts WHERE id = ? FOR SHARE", [id]);
    writerLocked.resolve();
    await contenderWaiting.promise;
    await writeOccupancy(tx);
  }, { isolationLevel: "READ COMMITTED" }));
  writer.catch(writerLocked.reject);
  const run = operations.run.bind(operations);
  operations.run = (database, work) => run(database, async tx => {
    assert.equal(await countOccupancy(tx), 0);
    const query = tx.query.bind(tx);
    tx.query = (sql, params) => {
      const pending = query(sql, params);
      if (sql === "SELECT id, status, version FROM purchase_orders WHERE id = ? FOR UPDATE") contenderWaiting.resolve();
      return pending;
    };
    try {
      return await work(tx);
    } catch (error) {
      assert.equal(await countOccupancy(tx), 0, "the original RR snapshot does not see the committed occupancy");
      throw error;
    } finally { delete tx.query; }
  });
  const before = await snapshot(f, order);
  let attempt;
  try {
    await writerLocked.promise;
    attempt = f.db.context.storage.run({}, () => reversal.create({ id, claims, input }));
    await assert.rejects(attempt, { code });
    await writer;
    assert.equal(await countOccupancy(f.db), 1);
    assert.deepEqual(await snapshot(f, order), before);
    assert.equal((await f.header(id)).status, "CONFIRMED");
  } finally {
    contenderWaiting.resolve();
    await Promise.allSettled([writer, attempt]);
    operations.run = run;
  }
}

integrationTest("沖銷等採購單鎖期間提交應付佔用時，以真 AP 當前讀取拒絕沖銷", async t => {
  const f = await fixture(), receipt = await reversalRaceFixture(f);
  const { id, order, source, claims, reversal, input } = receipt;
  const invoiceCode = `REV-${randomUUID()}`, now = Date.now();
  const invoiceId = await f.insert("ap_invoices", { status: "DRAFT", supplier_id: f.supplier, supplier_code_snapshot: source.supplier_code_snapshot,
    supplier_name_snapshot: source.supplier_name_snapshot, currency_code: "HKD", currency_decimal_places: 2, supplier_invoice_number: invoiceCode,
    active_supplier_invoice_key: invoiceCode, invoice_date: RECEIPT_DATE, due_date: RECEIPT_DATE, total_amount: 12, outstanding_amount: 12,
    created_at: now, updated_at: now, created_by_label: "fixture" });
  const count = async tx => Number((await tx.query("SELECT COUNT(*) AS total FROM ap_invoice_lines WHERE invoice_id = ?", [invoiceId]))[0][0].total);
  const occupy = tx => tx.query(`INSERT INTO ap_invoice_lines
    (invoice_id, line_no, line_type, goods_receipt_id, goods_receipt_line_id, active_goods_receipt_line_id, quantity, line_amount)
    VALUES (?, 1, 'RECEIPT', ?, ?, ?, 12, 12)`, [invoiceId, id, source.goods_receipt_line_id, source.goods_receipt_line_id]);
  await assertConcurrentReversalRejected(f, receipt, count, occupy, "GR_REVERSAL_INVOICED");

  const finance = await f.person("returns_live_ap", ["ap.view", "ap.invoice.mgmt"]);
  const invoices = "/api/v1/ap-invoices";
  const ap = (path, fields) => f.send(`${invoices}${path}`, { token: finance.token, body: { eventId: randomUUID(), ...fields } });
  const cancelled = await ap(`/${invoiceId}/cancel`, { version: 1 });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const draft = await ap("", { goodsReceiptIds: [String(id)], supplierInvoiceNumber: `LIVE-${randomUUID()}`,
    invoiceDate: RECEIPT_DATE, dueDate: RECEIPT_DATE, supplierTotalAmount: "1.00" });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const confirmedId = draft.body.data.id;
  const readInvoiceOccupation = async () => (await f.db.query(`SELECT i.status, i.version, i.total_amount, i.supplier_total_amount, i.outstanding_amount,
    l.goods_receipt_id, l.goods_receipt_line_id, l.active_goods_receipt_line_id, l.quantity, l.line_amount
    FROM ap_invoices i JOIN ap_invoice_lines l ON l.invoice_id = i.id WHERE i.id = ?`, [confirmedId]))[0];
  const supplierDocuments = async () => (await f.db.query(`SELECT
    (SELECT COUNT(*) FROM ap_invoices WHERE supplier_id = ?) AS invoices,
    (SELECT COUNT(*) FROM ap_credit_notes WHERE supplier_id = ?) AS credits,
    (SELECT COUNT(*) FROM ap_supplier_refunds WHERE supplier_id = ?) AS refunds`,
  [f.supplier, f.supplier, f.supplier]))[0][0];
  const documentsBefore = await supplierDocuments();
  const supplier = await f.person("returns_invoiced", ["returns.view", "returns.supplier.mgmt"]);
  const postSupplierReturn = async () => {
    const [moves, onHand] = await f.stock();
    const returnDraft = await f.send("/api/v1/supplier-returns", { token: supplier.token, body: {
      eventId: randomUUID(), sourceId: String(id), returnDate: RECEIPT_DATE, reason: "私人整合測試退供",
      lines: [{ sourceDetailId: String(source.id), baseQuantity: "1", binId: String(f.b1), stockStatus: "AVAILABLE" }]
    } });
    assert.equal(returnDraft.status, 200, JSON.stringify(returnDraft.body));
    assert.deepEqual(await supplierDocuments(), documentsBefore);
    const posted = await f.send(`/api/v1/supplier-returns/${returnDraft.body.data.id}/post`, { token: supplier.token,
      body: { eventId: randomUUID(), version: 1 } });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal(posted.body.data.status, "POSTED");
    assert.deepEqual(await f.stock(), [moves + 1, onHand - 1]);
    assert.deepEqual(await supplierDocuments(), documentsBefore);
  };
  const draftOccupation = await readInvoiceOccupation();
  assert.equal(draftOccupation.length, 1);
  assert.deepEqual([draftOccupation[0].status, Number(draftOccupation[0].active_goods_receipt_line_id), Number(draftOccupation[0].quantity)],
    ["DRAFT", Number(source.goods_receipt_line_id), 12]);
  await postSupplierReturn();
  assert.deepEqual(await readInvoiceOccupation(), draftOccupation);

  const confirmed = await ap(`/${confirmedId}/confirm`, { version: 1 });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const invoiceBefore = await readInvoiceOccupation();
  assert.equal(invoiceBefore.length, 1);
  const [invoice] = invoiceBefore;
  assert.deepEqual(
    [invoice.status, Number(invoice.version), invoice.total_amount, invoice.supplier_total_amount, invoice.outstanding_amount, invoice.line_amount],
    ["CONFIRMED", 2, "1.0000", "1.0000", "1.0000", "1.0000"]);
  assert.deepEqual(
    [Number(invoice.goods_receipt_id), Number(invoice.goods_receipt_line_id), Number(invoice.active_goods_receipt_line_id), Number(invoice.quantity)],
    [id, Number(source.goods_receipt_line_id), Number(source.goods_receipt_line_id), 12]);
  const assertInvoicedReversalBlocked = () => assert.rejects(() => f.db.context.storage.run({}, () => reversal.create({
    id, claims, input: { ...input, eventId: randomUUID() }
  })), { code: "GR_REVERSAL_INVOICED", statusCode: 409 });
  await assertInvoicedReversalBlocked();

  await postSupplierReturn();
  assert.deepEqual(await readInvoiceOccupation(), invoiceBefore);

  const afterReturn = await snapshot(f, order);
  await assertInvoicedReversalBlocked();
  assert.equal((await f.header(id)).status, "CONFIRMED");
  assert.deepEqual(await snapshot(f, order), afterReturn);
  assert.deepEqual(await readInvoiceOccupation(), invoiceBefore);
  t.diagnostic("§7 L102/L103: supplier return posts 1 EA from the invoiced receipt; confirmed AP amounts and line occupation are unchanged; receipt reversal remains blocked");
  t.diagnostic("§7 L90/L103: supplier return creates no financial documents and posts 1 EA under a real DRAFT AP invoice without releasing occupation");
});

integrationTest("沖銷等採購單鎖期間提交退供已過帳行時，以真 Returns 當前讀取限制沖銷數量", async () => {
  const f = await fixture(), receipt = await reversalRaceFixture(f);
  const { id, order, source, claims, reversal } = receipt, now = Date.now();
  const returnId = await f.insert("supplier_returns", { goods_receipt_id: id, purchase_order_id: order.id, supplier_id: f.supplier,
    supplier_code_snapshot: source.supplier_code_snapshot, supplier_name_snapshot: source.supplier_name_snapshot, return_date: RECEIPT_DATE,
    reason: "私人測試退供行", created_by_label: "fixture", created_at: now, updated_at: now });
  const count = async tx => Number((await tx.query(`SELECT COUNT(*) AS total FROM supplier_return_lines
    WHERE return_id = ? AND inventory_movement_id IS NOT NULL`, [returnId]))[0][0].total);
  const occupy = async tx => {
    await tx.query(`INSERT INTO supplier_return_lines
      (return_id, goods_receipt_id, line_no, goods_receipt_detail_id, base_quantity, bin_id, stock_status, inventory_movement_id)
      VALUES (?, ?, 1, ?, 11, ?, 'AVAILABLE', ?)`, [returnId, id, source.id, f.b1, source.inventory_movement_id]);
    await tx.query("UPDATE supplier_returns SET status = 'POSTED', posted_event_id = ?, posted_at = ?, version = 2 WHERE id = ?",
      [randomUUID(), now, returnId]);
  };
  await assertConcurrentReversalRejected(f, receipt, count, occupy, "GR_REVERSAL_QUANTITY_EXCEEDED");
  const result = await f.db.context.storage.run({}, () => reversal.preview({ id, claims }));
  assert.deepEqual(result, { version: 2, details: [{ id: Number(source.id), remainingBaseQuantity: "1" }] });
  assert.equal((await f.read(`/api/v1/goods-receipts/${id}/reversals/preview`, f.viewer.token)).status, 403);
});

// Pause the HTTP request that acquired the PO lock until the other sends its own
// locking query. Both queries still go to MySQL through the production services.
async function postInLockOrder(f, orderId, first, second) {
  const statements = {
    reversal: "SELECT id, status, version FROM purchase_orders WHERE id = ? FOR UPDATE",
    supplier: "SELECT id, supplier_id FROM purchase_orders WHERE id = ? FOR UPDATE"
  };
  const firstLocked = Promise.withResolvers(), secondWaiting = Promise.withResolvers();
  let sawSecondLock = false;
  const transact = f.db.withTransaction;
  f.db.withTransaction = (work, options) => transact.call(f.db, async (tx, context) => {
    const query = tx.query.bind(tx);
    tx.query = async (sql, params) => {
      const pending = query(sql, params);
      if (Number(params?.[0]) !== orderId) return pending;
      if (sql === statements[first.kind]) {
        const rows = await pending;
        firstLocked.resolve();
        await secondWaiting.promise;
        return rows;
      }
      if (sql === statements[second.kind]) {
        sawSecondLock = true;
        secondWaiting.resolve();
      }
      return pending;
    };
    try { return await work(tx, context); }
    finally { delete tx.query; }
  }, options);
  const winner = first.post().finally(firstLocked.resolve);
  const contender = firstLocked.promise.then(second.post).finally(secondWaiting.resolve);
  try {
    const results = await Promise.all([winner, contender]);
    assert.ok(sawSecondLock, JSON.stringify(results));
    return results;
  } finally {
    await Promise.allSettled([winner, contender]);
    f.db.withTransaction = transact;
  }
}

for (const winnerKind of ["reversal", "supplier"]) {
  integrationTest(`真 HTTP 收貨沖銷與退供競爭，${winnerKind} 先鎖單時合計仍不超實收`, async t => {
    const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
    const lines = winnerKind === "reversal" ? twoLines(f, order)
      : [{ purchaseOrderLineId: order.lineA, details: [detail(f, { inputUomId: f.box })] }];
    const confirmed = await f.confirm(id, 1, lines);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const [[source, secondSource]] = await f.db.query(`SELECT id, purchase_order_line_id, sku_id, inventory_movement_id
      FROM goods_receipt_details WHERE goods_receipt_id = ? ORDER BY detail_number`, [id]);
    const before = await f.stock();

    const password = `Synthetic-${randomUUID()}-A1!`;
    const adjust = ["purchasing.view", "inventory.adjust"];
    const actor = await f.person(`race_reversal_${id}`, adjust, password), device = await createTestDevice();
    const deviceRow = await f.insert("user_devices", { user_id: actor.id, device_id: device.deviceId, public_key: device.publicKeyDer,
      status: "approved", requested_at: Date.now() });
    f.cleanups.push(() => f.db.query("DELETE FROM user_devices WHERE id = ?", [deviceRow]));
    const token = await actor.issue(adjust, { did: device.deviceId });
    const supplier = await f.person(`race_returns_${id}`, ["returns.view", "returns.supplier.mgmt"]);
    const returnLine = (original, amount) => ({
      sourceDetailId: String(original.id), baseQuantity: String(amount), binId: String(f.b1), stockStatus: "AVAILABLE"
    });
    const draftReturn = returnLines => f.send("/api/v1/supplier-returns", { token: supplier.token, body: {
      eventId: randomUUID(), sourceId: String(id), returnDate: RECEIPT_DATE, reason: "私人整合測試退供",
      lines: returnLines
    } });
    const supplierDraft = await draftReturn([returnLine(source, 8)]);
    assert.equal(supplierDraft.status, 200, JSON.stringify(supplierDraft.body));
    const postReturn = returnId => f.send(`/api/v1/supplier-returns/${returnId}/post`, { token: supplier.token,
      body: { eventId: randomUUID(), version: 1 } });
    const postReversal = async amount => {
      const path = `/api/v1/goods-receipts/${id}/reversals/create`;
      const body = { eventId: randomUUID(), version: 2, reason: "更正重複入庫記錄", password,
        details: [{ goodsReceiptDetailId: Number(source.id), baseQuantity: amount }] };
      const headers = await device.headers({ method: "POST", path, body: JSON.stringify(body), token });
      return f.send(path, { token, body, headers });
    };
    const commands = [{ kind: "reversal", post: () => postReversal(8) }, { kind: "supplier", post: () => postReturn(supplierDraft.body.data.id) }];
    if (winnerKind === "supplier") commands.reverse();

    const [posted, blocked] = await postInLockOrder(f, order.id, ...commands);
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, winnerKind === "reversal" ? "RETURN_QUANTITY_EXCEEDED" : "GR_REVERSAL_QUANTITY_EXCEEDED");
    assert.deepEqual(await f.stock(), [before[0] + 1, before[1] - 8]);
    if (winnerKind === "reversal") {
      assert.equal((await f.header(id)).status, "PARTIALLY_REVERSED");
      const tooMuch = await draftReturn([returnLine(source, 2), returnLine(source, 3), returnLine(secondSource, 2)]);
      assert.equal(tooMuch.status, 409, JSON.stringify(tooMuch.body));
      assert.equal(tooMuch.body.error.code, "RETURN_QUANTITY_EXCEEDED");
      assert.deepEqual(await f.stock(), [before[0] + 1, before[1] - 8]);

      const remainder = await draftReturn([returnLine(source, 4), returnLine(secondSource, 2)]);
      assert.equal(remainder.status, 200, JSON.stringify(remainder.body));
      const returnId = remainder.body.data.id;
      const result = await postReturn(returnId);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.data.status, "POSTED");
      assert.deepEqual(await f.stock(), [before[0] + 3, before[1] - 14]);

      const [postedLines] = await f.db.query(`SELECT l.goods_receipt_id, l.goods_receipt_detail_id, d.purchase_order_line_id,
        d.sku_id, p.sku_id AS po_sku_id, m.sku_id AS out_sku_id, original_movement.sku_id AS original_sku_id,
        d.inventory_movement_id AS receipt_movement_id, original_cost.movement_id AS cost_source_movement_id,
        l.base_quantity, m.quantity, m.direction, cost.entry_kind, cost.value_delta_hkd
        FROM supplier_return_lines l
        JOIN goods_receipt_details d ON d.id = l.goods_receipt_detail_id AND d.goods_receipt_id = l.goods_receipt_id
        JOIN purchase_order_lines p ON p.id = d.purchase_order_line_id AND p.purchase_order_id = d.purchase_order_id
        JOIN inventory_movements m ON m.id = l.inventory_movement_id
        JOIN inventory_cost_entries cost ON cost.movement_id = m.id
        JOIN inventory_cost_entries original_cost ON original_cost.id = cost.original_entry_id
        JOIN inventory_movements original_movement ON original_movement.id = original_cost.movement_id
        WHERE l.return_id = ? ORDER BY l.line_no`, [returnId]);
      assert.deepEqual(postedLines.map(row => [row.goods_receipt_id, row.goods_receipt_detail_id, row.purchase_order_line_id,
        row.sku_id, row.po_sku_id, row.out_sku_id, row.original_sku_id, row.receipt_movement_id, row.cost_source_movement_id,
        row.base_quantity, row.quantity, row.direction, row.entry_kind, row.value_delta_hkd].map(String)),
      [[source, order.lineA, 4, "-0.3333"], [secondSource, order.lineB, 2, "-2.0000"]].map(([original, poLine, quantity, cost]) =>
        [id, original.id, poLine, original.sku_id, original.sku_id, original.sku_id, original.sku_id,
          original.inventory_movement_id, original.inventory_movement_id, quantity, quantity, "OUT", "SUPPLIER_RETURN", cost].map(String)));
      t.diagnostic("§7 L100 PARTIALLY_REVERSED: line A 12 − 8 − 4, line B 10 − 2; original movement and cost verified per line; split 2 + 3 rejected against A's remaining 4");
    } else {
      const remainder = await postReversal(4);
      assert.equal(remainder.status, 200, JSON.stringify(remainder.body));
      assert.deepEqual(await f.stock(), [before[0] + 2, before[1] - 12]);
    }

    const [[receipt]] = await f.db.query("SELECT status, total_received_base_quantity, total_reversed_base_quantity FROM goods_receipts WHERE id = ?", [id]);
    const [[returned]] = await f.db.query(`SELECT SUM(l.base_quantity) AS quantity FROM supplier_return_lines l
      JOIN supplier_returns r ON r.id = l.return_id WHERE l.goods_receipt_detail_id = ? AND r.status = 'POSTED' AND l.inventory_movement_id IS NOT NULL`, [source.id]);
    assert.deepEqual([receipt.status, Number(receipt.total_received_base_quantity), Number(receipt.total_reversed_base_quantity), Number(returned.quantity)],
      ["PARTIALLY_REVERSED", winnerKind === "reversal" ? 22 : 12, winnerKind === "reversal" ? 8 : 4, winnerKind === "reversal" ? 4 : 8]);
    const [costs] = await f.db.query(`SELECT m.direction, m.quantity, e.entry_kind, e.value_delta_hkd
      FROM inventory_cost_entries e JOIN inventory_movements m ON e.movement_id = m.id
      WHERE e.original_entry_id = (SELECT id FROM inventory_cost_entries WHERE movement_id = ?) ORDER BY m.id`, [source.inventory_movement_id]);
    const kinds = winnerKind === "reversal" ? ["RECEIPT_REVERSAL", "SUPPLIER_RETURN"] : ["SUPPLIER_RETURN", "RECEIPT_REVERSAL"];
    assert.deepEqual(costs.map(row => [row.direction, Number(row.quantity), row.entry_kind, row.value_delta_hkd]),
      [["OUT", 8, kinds[0], "-0.6667"], ["OUT", 4, kinds[1], "-0.3333"]]);
  });
}

integrationTest("收貨沖銷部分與全部過帳可重送，已開票或退回超限時拒絕，稽核失敗整筆回滾", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id);
  const receiptLines = twoLines(f, poRow);
  receiptLines[0].details[0].receivedQuantity = "2";
  const confirmed = await f.confirm(id, 1, receiptLines);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await f.po(poRow.id)).status, "FULLY_RECEIVED");
  const originalConfirmedAt = Number((await f.header(id)).confirmed_at);
  const [source] = await f.db.query("SELECT id FROM goods_receipt_details WHERE goods_receipt_id = ? ORDER BY id", [id]);
  const [detailA, detailB] = source.map(row => Number(row.id));

  const permissions = ["purchasing.view", "inventory.adjust"], holder = await f.person("reversal", permissions);
  const time = f.application.services.require("time"), context = f.application.services.require("context");
  const logger = f.application.services.require("logging").logger, authTime = Math.floor(time.nowMs() / 1000);
  const did = randomUUID().replaceAll("-", "").repeat(2), key = Buffer.from("Synthetic service-level reversal fixture");
  const device = await f.insert("user_devices", { user_id: holder.id, device_id: did, public_key: key, status: "approved", requested_at: time.nowMs() });
  f.cleanups.push(() => f.db.query("DELETE FROM user_devices WHERE id = ?", [device]));
  const inventory = new InventoryPostingService({ database: f.db, logger, time });
  const audit = new PurchasingAuditService({ auditDetailMaxBytes: 8192 });
  let invoiced = false, returned = "0", injectAuditFailure = false, postingCalls = 0;
  const operations = new PurchasingOperationService();
  const reversal = new ReceiptReversalService({
    database: f.db, logger, time, operations,
    audit: { record: (...args) => {
      if (injectAuditFailure) throw new Error("Synthetic reversal audit failure");
      return audit.record(...args);
    }, recordRejected: (...args) => audit.recordRejected(...args) },
    hasActiveInvoice: async () => invoiced,
    readReturnedQuantities: async (_tx, { goodsReceiptDetailIds }) => new Map(goodsReceiptDetailIds.map(key => [key, returned])),
    postInventory: (tx, req, command, ownerProof) => {
      postingCalls += 1;
      command.context = issuePurchaseReversalContext(req, tx, command, { database: f.db, time, ownerProof,
        sessionMaxAgeSeconds: 86400, clockToleranceSeconds: 0, signatureMaxSkewSeconds: 300 });
      return inventory.reversePurchaseReceiptBatchInTransaction(tx, command);
    }
  });
  const submit = (input) => {
    const apiRoute = { path: "/api/v1/goods-receipts/:id/reversals/create", authType: "jwt-device-password" };
    const claims = { sub: String(holder.id), roles: [holder.name], permissions, ver: holder.version, did, exp: authTime + 3600, auth_time: authTime };
    const auth = { type: apiRoute.authType, claims, deviceBinding: { id: device, user_id: holder.id, device_id: did, public_key: key, status: "approved" } };
    const requestContext = { auth, apiRoute, databaseTransaction: null };
    const req = { context: requestContext, auth, apiRoute, method: "POST", input: { params: { id: String(id) } }, get: () => String(time.nowMs()) };
    return context.storage.run(requestContext, () => reversal.create({ id, claims, input, req }));
  };
  const body = (version, details) => ({ version, details, eventId: randomUUID(), reason: "更正重複入庫記錄" });
  const partial = body(2, [{ goodsReceiptDetailId: detailA, baseQuantity: 2 }]);
  const before = await snapshot(f, poRow);
  invoiced = true;
  await assert.rejects(() => submit(partial), { code: "GR_REVERSAL_INVOICED" });
  invoiced = false;
  returned = "23";
  await assert.rejects(() => submit(partial), { code: "GR_REVERSAL_QUANTITY_EXCEEDED" });
  assert.equal(postingCalls, 0);
  returned = "0";
  injectAuditFailure = true;
  await assert.rejects(() => submit(partial), error => error.cause?.message === "Synthetic reversal audit failure");
  assert.deepEqual(await snapshot(f, poRow), before);
  assert.equal((await f.header(id)).status, "CONFIRMED");
  injectAuditFailure = false;

  const posted = await submit(partial);
  assert.deepEqual([posted.number, posted.status, posted.version, posted.replayed], [`${confirmed.body.data.number}-R01`, "POSTED", 3, false]);
  assert.deepEqual([await f.progress(poRow.id), (await f.header(id)).status, (await f.po(poRow.id)).status],
    [[[24, 22, 1, 0], [10, 10, 0, 0]], "PARTIALLY_REVERSED", "PARTIALLY_RECEIVED"]);
  assert.deepEqual(await submit(partial), { ...posted, replayed: true });
  await assert.rejects(() => submit({ ...partial, reason: "同一操作但內容改變" }), { code: "PURCHASING_EVENT_CONFLICT" });
  assert.equal((await f.lookup(partial.eventId, holder.token)).body.data?.resultType, "REVERSAL");
  assert.equal((await f.lookup(partial.eventId, f.viewer.token)).status, 404);
  const afterFull = await submit(body(3, [{ goodsReceiptDetailId: detailA, baseQuantity: 22 }, { goodsReceiptDetailId: detailB, baseQuantity: 10 }]));
  assert.deepEqual([afterFull.number, (await f.header(id)).status, (await f.po(poRow.id)).status, postingCalls],
    [`${confirmed.body.data.number}-R02`, "REVERSED", "CONFIRMED", 3]);
  assert.equal(Number((await f.po(poRow.id)).has_confirmed_receipt), 1);
  const receipt = await f.read(`/api/v1/goods-receipts/${id}`, f.viewer.token);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.deepEqual([receipt.body.data.confirmedByLabel, receipt.body.data.confirmedAt, receipt.body.data.updatedByLabel, receipt.body.data.allowedActions],
    [f.receiver.name, originalConfirmedAt, holder.name, []]);
  assert.deepEqual(receipt.body.data.reversals.map(({ number, confirmedByLabel }) => [number, confirmedByLabel]),
    [[afterFull.number, holder.name], [posted.number, holder.name]]);
  const [rows] = await f.db.query(`SELECT r.reversal_reference, d.original_inventory_movement_id, m.direction, m.movement_type
    FROM goods_receipt_reversals r JOIN goods_receipt_reversal_details d ON d.reversal_id = r.id
    JOIN inventory_movements m ON m.id = d.reversal_inventory_movement_id WHERE r.goods_receipt_id = ? ORDER BY r.reversal_sequence, d.id`, [id]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.direction === "OUT" && row.movement_type === "REVERSAL"));
  await assert.rejects(f.db.query("UPDATE goods_receipt_reversals SET reason = 'altered' WHERE id = ?", [posted.id]),
    error => error.cause?.sqlState === "45000");
});

async function assertConfirmedReceiptProtectsItem(f, orderId, receiptIds) {
  const [sku] = await rowsFor(f, "SELECT item_id, status, version FROM item_skus WHERE id = ?", f.skuA);
  const [item] = await rowsFor(f, "SELECT status, version FROM items WHERE id = ?", sku.item_id);
  const services = f.application.services;
  const itemAdmin = new ItemAdminService({ database: f.db, logger: services.require("logging").logger, time: services.require("time") });
  const command = { actorId: f.receiver.id, claimedRoles: [f.receiver.name], claimedPermissions: ["purchasing.view", "receiving.operation"],
    reason: "合成收貨單主檔刪除驗證" };
  const targets = [
    { type: "SKU", remove: () => itemAdmin.deleteSku({ ...command, id: f.skuA, version: Number(sku.version) }) },
    { type: "ITEM", remove: () => itemAdmin.deleteItem({ ...command, id: Number(sku.item_id), version: Number(item.version) }) }
  ];
  const deleteEffects = async () => ({
    items: await rowsFor(f, "SELECT * FROM items WHERE id = ?", sku.item_id),
    skus: await rowsFor(f, "SELECT * FROM item_skus WHERE item_id = ? ORDER BY id", sku.item_id),
    uoms: await rowsFor(f, "SELECT u.* FROM item_sku_uoms u JOIN item_skus s ON s.id = u.sku_id WHERE s.item_id = ? ORDER BY u.id", sku.item_id),
    audits: await rowsFor(f, "SELECT * FROM item_audit_logs WHERE actor_user_id = ? AND action IN ('sku.delete', 'item.delete') ORDER BY id", f.receiver.id)
  });
  const history = async () => {
    const documents = [];
    for (const path of [poEndpoint(orderId), ...receiptIds.map(id => grEndpoint(id))]) {
      const response = await f.read(path, f.viewer.token);
      assert.equal(response.status, 200, path);
      documents.push(response.body.data);
    }
    return documents;
  };

  const before = await deleteEffects(), beforeHistory = await history(), beforeStock = await f.stock();
  assert.deepEqual(beforeHistory.map(doc => doc.status), ["FULLY_RECEIVED", "CONFIRMED", "CONFIRMED"]);
  for (const { type, remove } of targets) {
    await assert.rejects(remove, { statusCode: 409, publicCode: type + "_DELETE_REQUIRES_DRAFT" });
  }
  assert.deepEqual(await deleteEffects(), before);

  const mappings = await rowsFor(f, "SELECT * FROM item_sku_uoms WHERE sku_id = ? ORDER BY id", f.skuA);
  const base = mappings.find((row) => Number(row.uom_id) === f.each);
  const pack = mappings.find((row) => Number(row.uom_id) === f.box);
  const barcode = `GRC-PACK-${f.tag}`, now = services.require("time").nowMs();
  const barcodeId = await f.insert("item_sku_barcodes", { sku_id: f.skuA, sku_uom_id: pack.id,
    barcode, normalized_barcode: barcode, barcode_type: "internal", is_primary: 1, created_at: now, updated_at: now });
  try {
    const updateEffects = async () => ({
      ...await deleteEffects(),
      barcodes: await rowsFor(f, "SELECT * FROM item_sku_barcodes WHERE sku_id = ? ORDER BY id", f.skuA),
      updates: await rowsFor(f, "SELECT * FROM item_audit_logs WHERE actor_user_id = ? AND action = 'sku.update' ORDER BY id", f.receiver.id)
    });
    const priorUpdate = await updateEffects();
    // Even dropping the barcode from this update cannot remove its referenced purchase mapping.
    await assert.rejects(itemAdmin.updateSku({
      ...command, id: f.skuA, version: Number(sku.version), skuName: "Confirm SKU a", trackingPolicy: "none",
      purchasable: true, sellable: false, inventoryTracked: true, barcodes: [],
      uoms: [{ id: Number(base.id), uomId: f.each, toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: false }]
    }), (error) => {
      assert.deepEqual([error.statusCode, error.publicCode], [409, "UOM_CHANGE_BLOCKED"]);
      assert.ok(error.publicDetails.referenceTypes.includes("purchase_order_lines"));
      assert.ok(error.publicDetails.referenceTypes.includes("item_sku_barcodes"));
      return true;
    });
    assert.deepEqual(await updateEffects(), priorUpdate);
  } finally {
    await f.db.query("DELETE FROM item_sku_barcodes WHERE id = ?", [barcodeId]);
  }

  // A real receipt requires active masters. Emulate a draft reference only here to reach the second guard.
  // The product has no active-to-draft transition.
  try {
    await f.db.query("UPDATE items SET status = 'draft' WHERE id = ?", [sku.item_id]);
    await f.db.query("UPDATE item_skus SET status = 'draft' WHERE id = ?", [f.skuA]);
    const draft = await deleteEffects();
    for (const { type, remove } of targets) {
      await assert.rejects(remove, error => {
        assert.deepEqual([error.statusCode, error.publicCode], [409, type + "_REFERENCED"]);
        assert.ok(error.publicDetails.referenceTypes.includes("goods_receipt_details"));
        assert.ok(error.publicDetails.referenceTypes.includes("purchase_order_lines"));
        return true;
      });
      assert.deepEqual(await deleteEffects(), draft);
    }
  } finally {
    await f.db.query("UPDATE item_skus SET status = ? WHERE id = ?", [sku.status, f.skuA]);
    await f.db.query("UPDATE items SET status = ? WHERE id = ?", [item.status, sku.item_id]);
  }
  assert.deepEqual(await deleteEffects(), before);
  assert.deepEqual(await history(), beforeHistory);
  assert.deepEqual(await f.stock(), beforeStock);
}

integrationTest("TASK-032 C1 確認兩行：一次 Inventory 過帳、GR CONFIRMED、PO progress 及狀態、history、Audit；收齊後 FULLY_RECEIVED（AC-036、AC-040）", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), [moves, onHand] = await f.stock();
  const done = await f.confirm(id, 1, twoLines(f, poRow));
  assert.deepEqual([done.status, done.body.data.status, done.body.data.version, done.body.data.replayed], [200, "CONFIRMED", 2, false], JSON.stringify(done.body));
  const stored = await f.header(id);
  assert.deepEqual([stored.status, Number(stored.version), stored.confirmed_at !== null, stored.supplier_status_at_confirm, Number(stored.has_over_receipt)],
    ["CONFIRMED", 2, true, "active", 0]);
  const rows = await f.details(id);
  assert.deepEqual(rows.map((row) => Number(row.received_base_quantity)), [12, 10]);
  assert.ok(rows.every((row) => row.inventory_movement_id !== null && row.inventory_operation_request_id !== null && row.confirmed_at !== null));
  assert.deepEqual(await f.progress(poRow.id), [[12, 12, 1, 0], [10, 10, 0, 0]]);
  const order = await f.po(poRow.id);
  assert.deepEqual([order.status, Number(order.version), Number(order.has_outstanding), Number(order.has_confirmed_receipt)], ["PARTIALLY_RECEIVED", 2, 1, 1]);
  assert.deepEqual(await f.stock(), [moves + 2, onHand + 22]);
  assert.equal(await f.audits(id), 1);
  const [history] = await f.db.query("SELECT from_status, to_status, action FROM purchase_order_status_history WHERE purchase_order_id = ? ORDER BY sequence_no", [poRow.id]);
  assert.deepEqual(history.map((row) => [row.from_status, row.to_status, row.action]), [["CONFIRMED", "PARTIALLY_RECEIVED", "RECEIVE"]]);

  const rest = await f.draft(poRow.id);
  // Line B 已收齊（net 10＝ordered 10）：再收 1 件，outstanding 要按已鎖定 net 計成 0，所以係超收。
  assert.deepEqual(failure(await f.confirm(rest, 1, [{ purchaseOrderLineId: poRow.lineB, details: [detail(f, { lotNumber: "L1" })] }])),
    [409, "OVER_RECEIPT_REASON_REQUIRED", "lines.0.overReceiptReason"]);
  const second = await f.confirm(rest, 1, [{ purchaseOrderLineId: poRow.lineA, details: [detail(f, { receivedQuantity: "12", binId: f.b3 })] }]);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(await f.progress(poRow.id), [[24, 24, 0, 0], [10, 10, 0, 0]]);
  assert.deepEqual([(await f.po(poRow.id)).status, Number((await f.po(poRow.id)).has_outstanding)], ["FULLY_RECEIVED", 0]);
  await assertConfirmedReceiptProtectsItem(f, poRow.id, [id, rest]);
});

integrationTest("Goods receipt confirmation posts stock over HTTP with a 190-code-point Unicode role", async () => {
  const f = await fixture(), permissions = ["purchasing.view", "receiving.operation"];
  const actor = await f.person("unicode", permissions);
  const role = "倉".repeat(189) + "𠮷";
  await f.db.execute("UPDATE roles SET name=? WHERE id=?", [role, actor.role]);
  const token = await actor.issue(permissions, { roles: [role] });
  const po = await f.order(), id = await f.draft(po.id), [moves, onHand] = await f.stock();

  const result = await f.confirm(id, 1, [{ purchaseOrderLineId: po.lineA, details: [detail(f)] }], { token });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await f.header(id)).status, "CONFIRMED");
  const [posted] = await f.details(id);
  assert.ok(posted.inventory_movement_id != null && posted.inventory_operation_request_id != null);
  assert.deepEqual(await f.stock(), [moves + 1, onHand + 1]);
});

integrationTest("TASK-032 C2 同 event 同內容重送回原結果而且冇第二次庫存效果；同 event 唔同內容 409", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), eventId = randomUUID();
  assert.equal((await f.confirm(id, 1, twoLines(f, poRow), { eventId })).status, 200);
  const after = await snapshot(f, poRow);
  const again = await f.confirm(id, 1, twoLines(f, poRow), { eventId });
  assert.deepEqual([again.status, again.body.data.status, again.body.data.version], [200, "CONFIRMED", 2], JSON.stringify(again.body));
  assert.deepEqual(await snapshot(f, poRow), after);
  assert.deepEqual(failure(await f.confirm(id, 1, twoLines(f, poRow, { lotNumber: "L2" }), { eventId })).slice(0, 2), [409, "IDEMPOTENCY_CONFLICT"]);
  assert.deepEqual(await snapshot(f, poRow), after);
});

async function receiptAudit(db, id, action, outcome = "SUCCEEDED") {
  const [rows] = await db.query("SELECT reason, detail FROM purchasing_audit_logs WHERE goods_receipt_id = ? AND action = ? AND outcome = ? ORDER BY id",
    [id, action, outcome]);
  return rows;
}

integrationTest("TASK-032 C3 超收冇原因整張拒絕、零效果；有原因就確認並標記超收（AC-039）", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  const over = [{ purchaseOrderLineId: poRow.lineB, details: [detail(f, { receivedQuantity: "12", lotNumber: "L1" })] }];
  assert.deepEqual(failure(await f.confirm(id, 1, over)), [409, "OVER_RECEIPT_REASON_REQUIRED", "lines.0.overReceiptReason"]);
  await assertUntouched(f, id, poRow, before);
  assert.equal(await f.audits(id, "REJECTED"), 1);
  const [rejected] = await receiptAudit(f.db, id, "goods_receipt.confirmed", "REJECTED");
  assert.deepEqual(rejected.detail, { code: "OVER_RECEIPT_REASON_REQUIRED", source: "PURCHASING_RECEIVING" });
  over[0].overReceiptReason = "供應商按整箱多送兩件";
  const done = await f.confirm(id, 1, over);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(Number((await f.header(id)).has_over_receipt), 1);
  assert.deepEqual((await f.progress(poRow.id))[1], [12, 12, 0, 1]);
  const [[line]] = await f.db.query("SELECT po_outstanding_before_base_quantity AS before_qty, over_received_base_quantity AS over_qty, over_receipt_reason FROM goods_receipt_lines WHERE goods_receipt_id = ?", [id]);
  assert.deepEqual([Number(line.before_qty), Number(line.over_qty), line.over_receipt_reason], [10, 2, "供應商按整箱多送兩件"]);
  const [confirmation] = await receiptAudit(f.db, id, "goods_receipt.confirmed");
  assert.deepEqual(confirmation.detail.before, { status: "DRAFT", version: 1, receivedBaseQuantity: "0" });
  assert.deepEqual(confirmation.detail.after, { status: "CONFIRMED", version: 2, receivedBaseQuantity: "12" });
  const [exception] = await receiptAudit(f.db, id, "goods_receipt.over_received");
  assert.equal(exception.reason, over[0].overReceiptReason);
  assert.equal(exception.detail.source, "PURCHASING_RECEIVING");
  assert.equal(exception.detail.evidence.count, 1);
  assert.deepEqual(exception.detail.evidence.sample, [{ purchaseOrderLineId: poRow.lineB, outstandingBaseQuantity: 10, receivedBaseQuantity: 12, overReceivedBaseQuantity: 2 }]);
});

integrationTest("TASK-032 C4 Inventory 第二個 detail 失敗（停用 Bin、停用倉）同 Bin 唔屬倉都對照成公開錯誤，GR 保持 Draft、零 Movement／Balance（TASK-028 移入）", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  await f.db.query("UPDATE inventory_bins SET status = 'INACTIVE' WHERE id = ?", [f.b3]);
  try {
    assert.deepEqual(failure(await f.confirm(id, 1, twoLines(f, poRow, { binId: f.b3 }))).slice(0, 2), [409, "BIN_INVALID"]);
    await assertUntouched(f, id, poRow, before);
  } finally { await f.db.query("UPDATE inventory_bins SET status = 'ACTIVE' WHERE id = ?", [f.b3]); }
  await f.db.query("UPDATE inventory_warehouses SET status = 'INACTIVE' WHERE id = ?", [f.w2]);
  try {
    assert.deepEqual(failure(await f.confirm(id, 1, twoLines(f, poRow, { warehouseId: f.w2, binId: f.b2 }))).slice(0, 2), [409, "WAREHOUSE_INVALID"]);
    await assertUntouched(f, id, poRow, before);
  } finally { await f.db.query("UPDATE inventory_warehouses SET status = 'ACTIVE' WHERE id = ?", [f.w2]); }
  assert.deepEqual(failure(await f.confirm(id, 1, twoLines(f, poRow, { binId: f.b2 }))), [409, "BIN_WAREHOUSE_MISMATCH", "lines.1.details.0.binId"]);
  await assertUntouched(f, id, poRow, before);
});

/** Commit the real transaction, then fail its acknowledgement for this receipt only. */
async function withLostReceiptCommitAck(db, id, work) {
  const pool = db.pool, getConnection = pool.getConnection;
  let lost = false;
  pool.getConnection = async function () {
    const connection = await getConnection.call(this);
    const execute = connection.execute.bind(connection), commit = connection.commit.bind(connection);
    let matching = false;
    connection.execute = async (sql, params) => {
      const result = await execute(sql, params);
      if (String(sql.sql ?? sql).includes("UPDATE purchasing_operation_requests SET result_type") && params[0] === "GR" && Number(params[1]) === id) matching = true;
      return result;
    };
    connection.commit = async () => {
      const result = await commit();
      if (!matching || lost) return result;
      lost = true;
      throw Object.assign(new Error("Synthetic lost GR commit acknowledgement"), { code: "PROTOCOL_CONNECTION_LOST" });
    };
    return connection;
  };
  try {
    const result = await work();
    assert.ok(lost, "Receipt COMMIT acknowledgement was not dropped");
    return result;
  } finally { pool.getConnection = getConnection; }
}

integrationTest("TASK-032 C5 Inventory 結果少一行或多一行、Audit 失敗、PO progress 失敗都令真實 Inventory 寫入一齊 rollback", async (t) => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  const original = InventoryPostingService.prototype.postPurchaseReceiptBatchInTransaction;
  for (const [label, mutate] of [["missing", (lines) => lines.slice(1)], ["extra", (lines) => [...lines, { ...lines[0], sourceLineId: "999999999" }]]]) {
    InventoryPostingService.prototype.postPurchaseReceiptBatchInTransaction = async function (tx, command) {
      const result = await original.call(this, tx, command);
      return { ...result, lines: mutate(result.lines) };
    };
    try {
      assert.deepEqual(failure(await f.confirm(id, 1, twoLines(f, poRow))).slice(0, 2), [503, "PURCHASING_DEPENDENCY_UNAVAILABLE"], label);
    } finally { InventoryPostingService.prototype.postPurchaseReceiptBatchInTransaction = original; }
    await assertUntouched(f, id, poRow, before);
  }

  const failedBefore = (await receiptAudit(f.db, id, "goods_receipt.confirmed", "FAILED")).length;
  const record = PurchasingAuditService.prototype.record;
  PurchasingAuditService.prototype.record = async function (tx, entry) {
    if (entry.action === "goods_receipt.confirmed") throw new Error("Synthetic confirm audit failure");
    return record.call(this, tx, entry);
  };
  try {
    assert.equal((await f.confirm(id, 1, twoLines(f, poRow))).status, 500);
  } finally { PurchasingAuditService.prototype.record = record; }
  await assertUntouched(f, id, poRow, before);
  assert.deepEqual(await receiptAudit(f.db, id, "goods_receipt.confirmed"), []);
  assert.deepEqual(await receiptAudit(f.db, id, "goods_receipt.over_received"), []);
  const failures = await receiptAudit(f.db, id, "goods_receipt.confirmed", "FAILED");
  assert.equal(failures.length, failedBefore + 1);
  assert.deepEqual(failures.at(-1).detail, { code: "DATABASE_TRANSACTION_FAILED" });

  // Binary logging requires the fixture administrator for trigger DDL. The HTTP application keeps its own DB account.
  assert.ok(process.env.DB_ADMIN_USER, "DB_ADMIN_USER is required for the rollback trigger fixture");
  const ddl = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET_PATH, database: process.env.DB_NAME, user: process.env.DB_ADMIN_USER, password: process.env.DB_ADMIN_PASSWORD });
  t.after(() => ddl.end());
  await ddl.query(`CREATE TRIGGER test_gr_confirm_progress_failure BEFORE UPDATE ON purchase_order_lines FOR EACH ROW
    BEGIN IF NEW.id = ${Number(poRow.lineB)} AND NEW.gross_received_base_quantity <> OLD.gross_received_base_quantity THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic PO progress failure'; END IF; END`);
  try {
    assert.equal((await f.confirm(id, 1, twoLines(f, poRow))).status, 500);
  } finally { await ddl.query("DROP TRIGGER test_gr_confirm_progress_failure"); }
  await assertUntouched(f, id, poRow, before);

  const failedAfter = await receiptAudit(f.db, id, "goods_receipt.confirmed", "FAILED");
  const eventId = randomUUID();
  const unknown = await withLostReceiptCommitAck(f.db, id, () => f.confirm(id, 1, twoLines(f, poRow), { eventId }));
  assert.equal(unknown.body.error?.code, "TRANSACTION_OUTCOME_UNKNOWN", JSON.stringify(unknown.body));
  assert.deepEqual(await receiptAudit(f.db, id, "goods_receipt.confirmed", "FAILED"), failedAfter);
  assert.equal(await f.audits(id), 1);
  const replay = await f.confirm(id, 1, twoLines(f, poRow), { eventId });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.replayed, true);
  assert.equal(await f.audits(id), 1);
});

integrationTest("TASK-032 C6 Blocked Supplier：冇原因拒絕；有原因但唔係 QUARANTINED 拒絕；兩者都齊就確認（§3.6）", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  await f.db.query("UPDATE suppliers SET status = 'blocked' WHERE id = ?", [f.supplier]);
  try {
    const lines = [{ purchaseOrderLineId: poRow.lineA, details: [detail(f)] }];
    assert.deepEqual(failure(await f.confirm(id, 1, lines)), [409, "SUPPLIER_EXCEPTION_REASON_REQUIRED", "supplierExceptionReason"]);
    const reason = { supplierExceptionReason: "供應商已封鎖，本批先隔離" };
    assert.deepEqual(failure(await f.confirm(id, 1, lines, reason)), [409, "BLOCKED_SUPPLIER_QUARANTINE_REQUIRED", "lines.0.details.0.stockStatus"]);
    await assertUntouched(f, id, poRow, before);
    lines[0].details[0].stockStatus = "QUARANTINED";
    assert.equal((await f.confirm(id, 1, lines, reason)).status, 200);
    const stored = await f.header(id);
    assert.deepEqual([stored.supplier_status_at_confirm, stored.supplier_exception_reason], ["blocked", "供應商已封鎖，本批先隔離"]);
    const [exception] = await receiptAudit(f.db, id, "goods_receipt.supplier_exception");
    assert.equal(exception.reason, reason.supplierExceptionReason);
    assert.deepEqual(exception.detail.evidence.sample, [{ supplierId: f.supplier, supplierStatus: "blocked" }]);
    const rejected = await receiptAudit(f.db, id, "goods_receipt.confirmed", "REJECTED");
    assert.deepEqual(rejected.map((row) => row.detail.code), ["SUPPLIER_EXCEPTION_REASON_REQUIRED", "BLOCKED_SUPPLIER_QUARANTINE_REQUIRED"]);
  } finally { await f.db.query("UPDATE suppliers SET status = 'active' WHERE id = ?", [f.supplier]); }
});

integrationTest("TASK-032 C7 Draft 准留空嘅批號喺 Confirm 必填；冇 receiving.operation 403；舊 version 409；已確認 GR 唔可以再確認", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  assert.deepEqual(failure(await f.confirm(id, 1, [])), [400, "PURCHASING_INPUT_INVALID", "lines"]);
  const ofLine = (purchaseOrderLineId, fields) => [{ purchaseOrderLineId, details: [detail(f, fields)] }];
  for (const receivedQuantity of ["-1", "0", "999999999999999", "0.01"]) {
    const invalidAmount = await f.confirm(id, 1, ofLine(poRow.lineA, { inputUomId: f.box, receivedQuantity }));
    assert.equal(invalidAmount.body.error?.details?.field, "lines.0.details.0.receivedQuantity", JSON.stringify(invalidAmount.body));
    assert.ok(["PURCHASING_QUANTITY_INVALID", "UOM_CONVERSION_INVALID"].includes(invalidAmount.body.error?.code), JSON.stringify(invalidAmount.body));
  }
  const foreign = await f.order("CONFIRMED", { trackingB: "batch_expiry", factorA: 100 });
  assert.deepEqual(failure(await f.confirm(id, 1, ofLine(foreign.lineA))),
    [409, "PO_LINE_NOT_RECEIVABLE", "lines.0.purchaseOrderLineId"]);
  const expiryDraft = await f.draft(foreign.id), expiryBefore = await snapshot(f, foreign);
  const expiryLine = (fields) => ofLine(foreign.lineB, fields);
  assert.deepEqual(failure(await f.confirm(expiryDraft, 1, expiryLine({ lotNumber: "EXP-MISSING-DATE" }))),
    [409, "EXPIRY_REQUIRED", "lines.0.details.0.expiryDate"]);
  assert.deepEqual(failure(await f.confirm(expiryDraft, 1, expiryLine({ expiryDate: f.today }))),
    [409, "LOT_REQUIRED", "lines.0.details.0.lotNumber"]);
  await assertUntouched(f, expiryDraft, foreign, expiryBefore);
  const excessive = ofLine(foreign.lineA, { inputUomId: f.box, receivedQuantity: "90071992547409.92" });
  const aboveLimit = await f.confirm(expiryDraft, 1, excessive);
  assert.deepEqual(failure(aboveLimit), [400, "PURCHASING_QUANTITY_INVALID", "lines.0.details.0.receivedQuantity"]);
  await assertUntouched(f, expiryDraft, foreign, expiryBefore);
  const maximum = ofLine(foreign.lineA, { inputUomId: f.box, receivedQuantity: "90071992547409.91" });
  const saved = await f.send(grEndpoint(expiryDraft, "update"), {
    body: { eventId: randomUUID(), version: 1, businessReceiptDate: f.today, lines: maximum }
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(Number((await f.details(expiryDraft))[0].received_base_quantity), Number.MAX_SAFE_INTEGER);
  assert.deepEqual(await snapshot(f, foreign), expiryBefore);

  const injected = await f.confirm(id, 1, ofLine(poRow.lineA, { skuId: f.skuA }));
  assert.deepEqual(failure(injected).slice(0, 2), [400, "PURCHASING_INPUT_INVALID"]);
  assert.deepEqual(failure(await f.confirm(id, 1, ofLine(poRow.lineB, { inputUomId: f.box }))),
    [409, "GR_DETAIL_MISMATCH", "lines.0.details.0.inputUomId"]);
  await assertUntouched(f, id, poRow, before);
  assert.deepEqual(failure(await f.confirm(id, 1, twoLines(f, poRow, { lotNumber: "" }))), [409, "LOT_REQUIRED", "lines.1.details.0.lotNumber"]);
  assert.equal((await f.confirm(id, 1, twoLines(f, poRow), { token: f.viewer.token })).status, 403);
  assert.deepEqual(failure(await f.confirm(id, 2, twoLines(f, poRow))).slice(0, 2), [409, "VERSION_CONFLICT"]);
  await assertUntouched(f, id, poRow, before);
  assert.equal((await f.confirm(id, 1, twoLines(f, poRow))).status, 200);
  assert.deepEqual(failure(await f.confirm(id, 2, twoLines(f, poRow))).slice(0, 2), [409, "GR_STATE_CONFLICT"]);
});

integrationTest("TASK-032 C9 PO 確認後 SKU 追蹤方式改變：冇原因拒絕、零效果；有原因就按 PO 快照確認並標記 SKU 例外（§3.6；兩邊各自判斷 drift）", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  const lines = [{ purchaseOrderLineId: poRow.lineA, details: [detail(f, { inputUomId: f.box })] }];
  const reason = "追蹤方式已改，仍按採購單收貨";
  try {
    await f.db.query("UPDATE item_skus SET tracking_policy = 'serial' WHERE id = ?", [f.skuA]);
    const serial = await f.confirm(id, 1, [{ ...lines[0], skuExceptionReason: reason }], { token: f.overrider.token });
    assert.deepEqual(failure(serial).slice(0, 2), [409, "SKU_NOT_USABLE"], JSON.stringify(serial.body));
    assert.ok(serial.body.error.details.reasons.includes("SERIAL_NOT_SUPPORTED"));
    await assertUntouched(f, id, poRow, before);
    await f.db.query("UPDATE item_skus SET tracking_policy = 'none' WHERE id = ?", [f.skuA]);
    await f.db.query("UPDATE item_uoms SET status = 'inactive' WHERE id = ?", [f.box]);
    try {
      assert.deepEqual(failure(await f.confirm(id, 1, lines)),
        [409, "SKU_COMMITMENT_REASON_REQUIRED", "lines.0.skuExceptionReason"]);
      await assertUntouched(f, id, poRow, before);
    } finally {
      await f.db.query("UPDATE item_uoms SET status = 'active' WHERE id = ?", [f.box]);
    }
    await f.db.query("UPDATE item_skus SET tracking_policy = 'batch' WHERE id = ?", [f.skuA]);
    assert.deepEqual(failure(await f.confirm(id, 1, lines)), [409, "SKU_COMMITMENT_REASON_REQUIRED", "lines.0.skuExceptionReason"]);
    await assertUntouched(f, id, poRow, before);
    lines[0].skuExceptionReason = reason;
    const done = await f.confirm(id, 1, lines);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(Number((await f.header(id)).has_sku_exception), 1);
    const [exception] = await receiptAudit(f.db, id, "goods_receipt.sku_exception");
    assert.equal(exception.reason, lines[0].skuExceptionReason);
    assert.deepEqual(exception.detail.evidence.sample, [{ purchaseOrderLineId: poRow.lineA, skuId: f.skuA }]);
    const rejected = await receiptAudit(f.db, id, "goods_receipt.confirmed", "REJECTED");
    assert.equal(rejected.at(-1).detail.code, "SKU_COMMITMENT_REASON_REQUIRED");
  } finally { await f.db.query("UPDATE item_skus SET tracking_policy = 'none' WHERE id = ?", [f.skuA]); }
});

integrationTest("TASK-032 C10 剩餘效期不足：冇放行權限拒絕、有權冇原因拒絕、權限及原因齊就確認並標記效期放行（§3.6；Inventory 再驗）", async () => {
  const f = await fixture();
  const poRow = await f.order("CONFIRMED", { minLifeB: 30 }), id = await f.draft(poRow.id), before = await snapshot(f, poRow);
  const expiryDate = new Date(Date.parse(`${f.today}T00:00:00Z`) + 10 * 86_400_000).toISOString().slice(0, 10);
  const lines = (reason) => [{ purchaseOrderLineId: poRow.lineB,
    details: [detail(f, { receivedQuantity: "10", lotNumber: `EXP-${id}`, expiryDate, ...(reason ? { expiryOverrideReason: reason } : {}) })] }];
  const at = { businessReceiptDate: f.today };
  const preview = await f.read(`/api/v1/goods-receipts/${id}`, f.receiver.token);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.expiryPreview, {
    date: f.today, lines: [{ purchaseOrderLineId: poRow.lineB, minimumLifeDays: 30 }]
  });
  const overrideOnly = await f.person("override_only", ["purchasing.view", "receiving.expiry.override"]);
  const unauthorized = await f.confirm(id, 1, lines("短效期貨品經主管放行"), { ...at, token: overrideOnly.token });
  assert.equal(unauthorized.status, 403, JSON.stringify(unauthorized.body));
  await assertUntouched(f, id, poRow, before);
  const expiringToday = lines("");
  expiringToday[0].details[0].expiryDate = f.today;
  assert.deepEqual(failure(await f.confirm(id, 1, expiringToday, { ...at, token: f.overrider.token })),
    [409, "MINIMUM_RECEIPT_LIFE_FAILED", "lines.0.details.0.expiryOverrideReason"]);
  await assertUntouched(f, id, poRow, before);
  const forbidden = lines("短效期貨品經主管放行");
  forbidden[0].details[0].expiryDate = new Date(Date.parse(`${f.today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(failure(await f.confirm(id, 1, forbidden, { ...at, token: f.overrider.token })),
    [409, "LOT_EXPIRED", "lines.0.details.0.expiryDate"]);
  await assertUntouched(f, id, poRow, before);
  const badTracking = lines("短效期貨品經主管放行");
  badTracking[0].details[0].manufactureDate = new Date(Date.parse(`${expiryDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(failure(await f.confirm(id, 1, badTracking, { ...at, token: f.overrider.token })),
    [409, "LOT_DATA_CONFLICT", "lines.0.details.0.manufactureDate"]);
  await assertUntouched(f, id, poRow, before);
  await f.db.query("UPDATE inventory_bins SET status = 'INACTIVE' WHERE id = ?", [f.b1]);
  try {
    const blocked = await f.confirm(id, 1, lines("短效期貨品經主管放行"), { ...at, token: f.overrider.token });
    assert.deepEqual(failure(blocked).slice(0, 2), [409, "BIN_INVALID"]);
    await assertUntouched(f, id, poRow, before);
  } finally {
    await f.db.query("UPDATE inventory_bins SET status = 'ACTIVE' WHERE id = ?", [f.b1]);
  }
  assert.deepEqual(failure(await f.confirm(id, 1, lines("短效期貨品經主管放行"), at)), [403, "EXPIRY_OVERRIDE_DENIED", "lines.0.details.0.expiryOverrideReason"]);
  assert.deepEqual(failure(await f.confirm(id, 1, lines(""), { ...at, token: f.overrider.token })), [409, "MINIMUM_RECEIPT_LIFE_FAILED", "lines.0.details.0.expiryOverrideReason"]);
  await assertUntouched(f, id, poRow, before);
  const done = await f.confirm(id, 1, lines("短效期貨品經主管放行"), { ...at, token: f.overrider.token });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(Number((await f.header(id)).has_expiry_override), 1);
  const [[row]] = await f.db.query("SELECT minimum_life_days_applied, actual_remaining_life_days, expiry_override_by FROM goods_receipt_details WHERE goods_receipt_id = ?", [id]);
  assert.deepEqual([Number(row.minimum_life_days_applied), Number(row.actual_remaining_life_days), Number(row.expiry_override_by)], [30, 10, f.overrider.id]);
  const historical = await f.read(`/api/v1/goods-receipts/${id}`, f.viewer.token);
  assert.equal(historical.status, 200, JSON.stringify(historical.body));
  assert.equal(historical.body.data.expiryPreview, null);
  const [storedDetail] = historical.body.data.lines[0].details;
  assert.deepEqual([storedDetail.minimumLifeDaysApplied, storedDetail.actualRemainingLifeDays], [30, 10]);
  const [exception] = await receiptAudit(f.db, id, "goods_receipt.expiry_overridden");
  assert.equal(exception.reason, "短效期貨品經主管放行");
  const [sample] = exception.detail.evidence.sample;
  assert.ok(sample.goodsReceiptDetailId > 0);
  assert.deepEqual([sample.minimumLifeDays, sample.remainingLifeDays], [30, 10]);
  const conflictDraft = await f.draft(poRow.id), conflictBefore = await snapshot(f, poRow);
  for (const changed of [
    { expiryDate: new Date(Date.parse(`${expiryDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) },
    { manufactureDate: f.today }
  ]) {
    const conflictingLot = [{ purchaseOrderLineId: poRow.lineB, overReceiptReason: "用原批次驗證跨倉日期",
      details: [detail(f, { lotNumber: `EXP-${id}`, expiryDate, expiryOverrideReason: "短效期貨品經主管放行",
        warehouseId: f.w2, binId: f.b2, ...changed })] }];
    const conflict = await f.confirm(conflictDraft, 1, conflictingLot, { ...at, token: f.overrider.token });
    assert.deepEqual(failure(conflict).slice(0, 2), [409, "LOT_DATA_CONFLICT"], JSON.stringify(conflict.body));
    await assertUntouched(f, conflictDraft, poRow, conflictBefore);
  }
  const rejected = await receiptAudit(f.db, id, "goods_receipt.confirmed", "REJECTED");
  assert.deepEqual(rejected.map((entry) => entry.detail.code), ["MINIMUM_RECEIPT_LIFE_FAILED", "LOT_EXPIRED", "LOT_DATA_CONFLICT",
    "BIN_INVALID", "EXPIRY_OVERRIDE_DENIED", "MINIMUM_RECEIPT_LIFE_FAILED"]);
});

integrationTest("TASK-033 C8 按原 eventId 查確認結果：本人回 COMPLETED 及摘要；其他用戶、冇原命令權限、唔存在都係 404；格式錯 400（§2.7、§5.4）", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id), eventId = randomUUID();
  const done = await f.confirm(id, 1, twoLines(f, poRow), { eventId });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const found = await f.lookup(eventId);
  assert.equal(found.status, 200, JSON.stringify(found.body));
  const { completedAt, ...rest } = found.body.data;
  assert.ok(Number.isSafeInteger(completedAt) && completedAt > 0);
  assert.deepEqual(rest, { status: "COMPLETED", resultType: "GR", resultId: String(id),
    resultSummary: { id, number: done.body.data.number, status: "CONFIRMED", version: 2 } });
  for (const token of [f.other.token, f.viewer.token]) assert.deepEqual(failure(await f.lookup(eventId, token)).slice(0, 2), [404, "PURCHASING_OPERATION_NOT_FOUND"]);
  assert.deepEqual(failure(await f.lookup(randomUUID())).slice(0, 2), [404, "PURCHASING_OPERATION_NOT_FOUND"]);
  assert.equal((await f.lookup("not-a-uuid")).status, 400);

  // 同一個用戶之後失去原命令權限（receiving.operation）：用新 token 查自己嘅結果都係 404。
  const lapsed = await f.person(`lapsed${randomUUID().slice(0, 4)}`, ["purchasing.view", "receiving.operation"]);
  const ownPo = await f.order(), own = await f.draft(ownPo.id), ownEvent = randomUUID();
  assert.equal((await f.confirm(own, 1, twoLines(f, ownPo), { eventId: ownEvent, token: lapsed.token })).status, 200);
  assert.equal((await f.lookup(ownEvent, lapsed.token)).status, 200);
  await f.db.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ? AND p.name = 'receiving.operation'", [lapsed.role]);
  assert.deepEqual(failure(await f.lookup(ownEvent, await lapsed.issue(["purchasing.view"]))).slice(0, 2), [404, "PURCHASING_OPERATION_NOT_FOUND"]);
});

integrationTest("收貨單最小 list／detail GET：Draft 有編輯動作、確認後冇；detail 帶 lines／details 及 Inventory movement；list 按 PO 及狀態篩；錯 status 400、唔存在 404", async () => {
  const f = await fixture();
  const poRow = await f.order(), id = await f.draft(poRow.id);
  const before = await f.read(`/api/v1/goods-receipts/${id}`);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual([before.body.data.status, before.body.data.allowedActions, before.body.data.lines], ["DRAFT", ["update", "cancel", "confirm"], []]);
  assert.equal((await f.confirm(id, 1, twoLines(f, poRow))).status, 200);
  const after = (await f.read(`/api/v1/goods-receipts/${id}`)).body.data;
  assert.deepEqual([after.status, after.version, after.allowedActions, after.purchaseOrderId, after.businessReceiptDate], ["CONFIRMED", 2, [], poRow.id, RECEIPT_DATE]);
  assert.deepEqual(after.lines.map((line) => [line.purchaseOrderLineId, line.receivedBaseQuantity, line.details.length]), [[poRow.lineA, "12", 1], [poRow.lineB, "10", 1]]);
  const [a, b] = after.lines.map((line) => line.details[0]);
  assert.deepEqual([a.inputUomId, a.receivedQuantity, a.binId, b.lotNumber, b.stockStatus], [f.box, "1.000000", f.b1, "L1", "AVAILABLE"]);
  assert.ok(Number.isSafeInteger(a.inventoryMovementId) && Number.isSafeInteger(b.inventoryMovementId));
  const list = (await f.read(`/api/v1/goods-receipts?purchaseOrderId=${poRow.id}&status=CONFIRMED`)).body.data;
  assert.deepEqual([list.total, list.items.map((item) => [item.id, item.status, item.purchaseOrderNumber.startsWith("PO-")])], [1, [[id, "CONFIRMED", true]]]);
  assert.equal((await f.read(`/api/v1/goods-receipts?purchaseOrderId=${poRow.id}&status=DRAFT`)).body.data.total, 0);
  assert.equal((await f.read("/api/v1/goods-receipts?status=NOPE")).status, 400);
  assert.equal((await f.read(`/api/v1/goods-receipts/${Number.MAX_SAFE_INTEGER}`)).status, 404);
  assert.equal((await f.read(`/api/v1/goods-receipts/${id}`, f.overrider.token)).status, 200);
});

integrationTest("收貨報表按單頭及同筆明細組合篩選，不重複計單並拒絕錯誤條件", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const lines = twoLines(f, order, { warehouseId: f.w2, binId: f.b2 });
  lines[0].details.push(detail(f, { binId: f.b3 }));
  const result = await f.confirm(id, 1, lines);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const gr = (await f.read(`/api/v1/goods-receipts/${id}`)).body.data;
  const base = `/api/v1/goods-receipts?purchaseOrderId=${order.id}`;
  const filters = { grNumber: gr.number, purchaseOrderNumber: gr.purchaseOrderNumber, supplierCode: gr.supplierCode,
    skuCode: `GRC-${f.tag}-a`, warehouseCode: `C${f.tag}1`, businessReceiptDateFrom: RECEIPT_DATE, businessReceiptDateTo: RECEIPT_DATE,
    hasOverReceipt: "false", hasExpiryOverride: "false" };
  const list = async changes => {
    const response = await f.read(`${base}&status=DRAFT&status=CONFIRMED&${new URLSearchParams({ ...filters, ...changes })}`, f.viewer.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return [response.body.data.total, response.body.data.items.map(row => row.id)];
  };
  assert.deepEqual(await list({}), [1, [id]]);
  for (const change of [{ warehouseCode: `C${f.tag}2` }, { skuCode: `GRC-${f.tag}-b` }, { grNumber: "GR-200001-000001" },
    { purchaseOrderNumber: "PO-200001-000001" }, { supplierCode: "absent" }, { hasOverReceipt: "true" }, { hasExpiryOverride: "true" },
    { businessReceiptDateFrom: ORDER_DATE, businessReceiptDateTo: ORDER_DATE }]) assert.deepEqual(await list(change), [0, []], JSON.stringify(change));
  for (const invalid of ["businessReceiptDateTo=2025-02-29", "businessReceiptDateFrom=2025-12-05&businessReceiptDateTo=2025-12-04",
    "skuCode=A&skuCode=B", "hasExpiryOverride=1", "hasOverReceipt=no"]) assert.equal((await f.read(`${base}&${invalid}`)).status, 400, invalid);
  for (const [field, value] of [["grNumber", "貨"], ["purchaseOrderNumber", "ＰＯ"]]) {
    assert.deepEqual(failure(await f.read(`${base}&${field}=${encodeURIComponent(value)}`)), [400, "PURCHASING_INPUT_INVALID", field]);
  }
});

integrationTest("收貨 CSV 依清單條件匯出整單與空單，保留單位快照、防公式並記錄稽核", async () => {
  const f = await fixture(), now = Date.now();
  const supplierId = await f.insert("suppliers", { supplier_code: `CSV-${f.tag}`, supplier_code_key: `csv-${f.tag}`, supplier_name: "=1+1",
    supplier_name_key: "=1+1", default_currency_code: "HKD", status: "active", created_at: now, updated_at: now });
  const order = await f.order("CONFIRMED", { supplierId }), id = await f.draft(order.id);
  const lines = twoLines(f, order);
  lines[0].details = [detail(f)];
  const result = await f.confirm(id, 1, lines);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const empty = await f.draft(order.id);
  const gr = (await f.read(`/api/v1/goods-receipts/${id}`)).body.data;
  const path = `/api/v1/goods-receipts/export?purchaseOrderId=${order.id}`;
  const download = async query => {
    const response = await fetch(f.url + path + query, { headers: { Authorization: `Bearer ${f.viewer.token}` } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition"), /goods-receipts\.csv/u);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.toString("utf8").charCodeAt(0), 0xfeff);
    return parse(bytes, { bom: true });
  };
  const sku = `GRC-${f.tag}-a`, each = `E${f.tag}`, warehouse = `C${f.tag}1`;
  const [header, ...rows] = await download(`&skuCode=${sku}&hasOverReceipt=false&status=CONFIRMED&status=PARTIALLY_REVERSED`);
  assert.deepEqual(header, ["goodsReceiptNumber", "businessReceiptDate", "purchaseOrderNumber", "supplierCode", "supplierName", "status", "currencyCode",
    "hasOverReceipt", "hasExpiryOverride", "detailNumber", "skuCode", "warehouseCode", "receivedQuantity", "inputUomCode", "purchaseUomCode",
    "receivedBaseQuantity", "baseUomCode", "reversedBaseQuantity"]);
  const common = [gr.number, RECEIPT_DATE, gr.purchaseOrderNumber, gr.supplierCode, "'=1+1", "CONFIRMED", "HKD", "false", "false"];
  assert.deepEqual(rows, [[...common, "1", sku, warehouse, "1.000000", each, `X${f.tag}`, "1", each, "0"],
    [...common, "2", `GRC-${f.tag}-b`, warehouse, "10.000000", each, each, "10", each, "0"]]);
  const [[audit]] = await f.db.query(`SELECT detail FROM purchasing_audit_logs WHERE action = 'purchasing.exported'
    AND target_label = 'goods-receipts' AND actor_user_id = ? ORDER BY id DESC LIMIT 1`, [f.viewer.id]);
  assert.deepEqual(audit.detail.filters, { purchaseOrderId: order.id, skuCode: sku, hasOverReceipt: false, status: ["CONFIRMED", "PARTIALLY_REVERSED"] });
  assert.equal(audit.detail.rowCount, 2);
  const draft = (await f.read(`/api/v1/goods-receipts/${empty}`)).body.data;
  assert.deepEqual(await download("&status=DRAFT"), [header, [draft.number, ...common.slice(1, 5), "DRAFT", ...common.slice(6), ...Array(9).fill("")]]);
  assert.deepEqual(await download("&status=CANCELLED"), [header]);
  assert.equal((await f.read(path, await f.viewer.issue([]))).status, 403);
  assert.equal((await f.read(path + "&page=1")).status, 400);
  assert.deepEqual(failure(await f.read(path + "&grNumber=貨")), [400, "PURCHASING_INPUT_INVALID", "grNumber"]);
});

integrationTest("P1 收貨清單以供應商、採購單及狀態合併篩選，回傳採購單幣別", async () => {
  const f = await fixture();
  const poRow = await f.order();
  const id = await f.draft(poRow.id);
  const base = `/api/v1/goods-receipts?purchaseOrderId=${poRow.id}&status=DRAFT&pageSize=1`;
  const selected = await f.read(`${base}&supplierId=${f.supplier}`, f.viewer.token);
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  const { total, items } = selected.body.data;
  assert.deepEqual([total, items.map(item => [item.id, item.currencyCode])], [1, [[id, "HKD"]]]);
  assert.equal((await f.read(`${base}&supplierId=${Number.MAX_SAFE_INTEGER}`)).body.data.total, 0);
  assert.deepEqual(failure(await f.read(`${base}&supplierId=0`)), [400, "PURCHASING_INPUT_INVALID", "supplierId"]);
  const unauthorized = await f.person("no_purchasing", []);
  assert.equal((await f.read(`${base}&supplierId=${f.supplier}`, unauthorized.token)).status, 403);
});

integrationTest("P1 發票來源讀取確認收貨快照，序列化採購單及收貨鎖，拒絕不合資格的整批來源", async () => {
  const f = await fixture();
  const now = Date.now();
  const term = { code: `AP-${f.tag}`, name: "On purchase order", calculationType: "NET_DAYS", dueDays: 30 };
  const termId = await f.insert("payment_terms", { code: term.code, code_key: term.code.toLowerCase(), name: term.name,
    calculation_type: term.calculationType, due_days: term.dueDays, status: "ACTIVE", version: 1, created_at: now, updated_at: now });
  const poRow = await f.order("CONFIRMED", { paymentTerm: { id: termId, snapshot: term } });
  const olderOrder = await f.order();
  const olderReceipt = String(await f.draft(olderOrder.id));
  const receiptId = String(await f.draft(poRow.id));
  const rc = { isolationLevel: "READ COMMITTED" };
  const read = goodsReceiptIds => f.transaction(tx => readSupplierInvoiceSourcesInTransaction(tx, { goodsReceiptIds }), rc);
  await assert.rejects(() => read([receiptId]), { code: "GR_STATE_CONFLICT" });
  for (const ids of [[], [receiptId, receiptId], [Number(receiptId)], ["18446744073709551616"], Array.from({ length: 21 }, (_, i) => String(i + 1))]) {
    await assert.rejects(() => read(ids), { code: "PURCHASING_INPUT_INVALID" });
  }
  await assert.rejects(() => read(["18446744073709551615"]), { code: "GOODS_RECEIPT_NOT_FOUND" });
  await assert.rejects(() => f.transaction(tx => readSupplierInvoiceSourcesInTransaction(tx, { goodsReceiptIds: [receiptId] })),
    error => error.cause instanceof TypeError);

  const first = twoLines(f, poRow);
  first[0].details[0].receivedQuantity = "2";
  const confirmed = await f.confirm(receiptId, 1, first);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await f.po(poRow.id)).status, "FULLY_RECEIVED");
  const second = await f.confirm(olderReceipt, 1, twoLines(f, olderOrder));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  await f.db.query("UPDATE payment_terms SET name = ?, due_days = 60 WHERE id = ?", ["Changed master term", termId]);

  let closedTransaction;
  await f.transaction(async tx => {
    closedTransaction = tx;
    const [older, source] = await readSupplierInvoiceSourcesInTransaction(tx, { goodsReceiptIds: [receiptId, olderReceipt] });
    assert.deepEqual([older.id, older.paymentTerm, source.id, source.number, source.businessReceiptDate, source.purchaseOrderId, source.supplierId,
      source.currencyCode, source.currencyDecimalPlaces, source.paymentTerm], [olderReceipt, null, receiptId, confirmed.body.data.number, RECEIPT_DATE,
      String(poRow.id), String(f.supplier), "HKD", 2, { id: String(termId), ...term }]);
    assert.deepEqual(source.lines.map(line => [line.lineNumber, line.purchaseOrderLineId, line.toBaseFactor, line.receivedBaseQuantity, line.unitPrice]),
      [[1, String(poRow.lineA), 12, "24", "1.0000"], [2, String(poRow.lineB), 1, "10", "1.0000"]]);
    assert.deepEqual([source.lines[0].skuId, source.lines[0].baseUomCodeSnapshot, source.lines[0].purchaseUomCodeSnapshot],
      [String(f.skuA), `E${f.tag}`, `X${f.tag}`]);

    for (const [sql, id] of [
      ["SELECT id FROM purchase_orders WHERE id = ? FOR UPDATE NOWAIT", poRow.id],
      ["SELECT id FROM purchase_orders WHERE id = ? FOR UPDATE NOWAIT", olderOrder.id],
      ["SELECT id FROM goods_receipts WHERE id = ? FOR UPDATE NOWAIT", receiptId]
    ]) {
      await assert.rejects(() => f.transaction(other => other.query(sql, [id])), error => error.cause?.code === "ER_LOCK_NOWAIT");
    }
  }, rc);
  await assert.rejects(() => readSupplierInvoiceSourcesInTransaction(closedTransaction, { goodsReceiptIds: [receiptId] }), TypeError);

  const draft = String(await f.draft(olderOrder.id));
  await assert.rejects(() => read([receiptId, draft]), { code: "GR_STATE_CONFLICT" });
  const cancelled = await f.cancel(draft);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  await assert.rejects(() => read([receiptId, draft]), { code: "GR_STATE_CONFLICT" });
  const otherSupplier = await f.insert("suppliers", { supplier_code: `OTHER-${f.tag}`, supplier_code_key: `other-${f.tag}`, supplier_name: "Other supplier",
    supplier_name_key: "other supplier", default_currency_code: "HKD", status: "active", created_at: now, updated_at: now });
  const otherPo = await f.order("CONFIRMED", { supplierId: otherSupplier });
  const otherReceipt = String(await f.draft(otherPo.id));
  const otherConfirmation = await f.confirm(otherReceipt, 1, twoLines(f, otherPo));
  assert.equal(otherConfirmation.status, 200, JSON.stringify(otherConfirmation.body));
  await assert.rejects(() => read([receiptId, otherReceipt]), { code: "GR_INVOICE_SOURCE_MISMATCH" });
  const filtered = await f.read(`/api/v1/goods-receipts?supplierId=${otherSupplier}&status=CONFIRMED&pageSize=1`);
  assert.deepEqual([filtered.body.data.total, filtered.body.data.items.map(item => String(item.id))], [1, [otherReceipt]]);

  await f.db.query("INSERT IGNORE INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES ('BMD', 'Bermudian Dollar', 2, 'ACTIVE', 1, ?, ?)", [now, now]);
  const otherCurrencyPo = await f.order("CONFIRMED", { currencyCode: "BMD" });
  const otherCurrencyReceipt = String(await f.draft(otherCurrencyPo.id));
  // 合成成本啟用前的歷史外幣收貨，只供來源幣別檢查。
  await f.transaction(async (tx) => {
    await tx.query(`INSERT INTO goods_receipt_lines (goods_receipt_id, purchase_order_id, purchase_order_line_id, line_number,
      sku_id, sku_code_snapshot, sku_name_snapshot, received_base_quantity, created_at, updated_at)
      SELECT ?, purchase_order_id, id, line_number, sku_id, sku_code_snapshot, sku_name_snapshot, 1, ?, ?
      FROM purchase_order_lines WHERE id = ?`, [otherCurrencyReceipt, now, now, otherCurrencyPo.lineA]);
    await tx.query(`UPDATE goods_receipts SET status = 'CONFIRMED', version = 2, total_received_base_quantity = 1,
      supplier_status_at_confirm = 'active', confirmed_at = ?, confirm_event_id = ? WHERE id = ?`, [now, randomUUID(), otherCurrencyReceipt]);
  });
  const [historicalSource] = await read([otherCurrencyReceipt]);
  assert.equal(historicalSource.currencyCode, "BMD");
  await assert.rejects(() => read([receiptId, otherCurrencyReceipt]), { code: "GR_INVOICE_SOURCE_MISMATCH" });
  const otherCurrencyList = await f.read(`/api/v1/goods-receipts?purchaseOrderId=${otherCurrencyPo.id}&supplierId=${f.supplier}&status=CONFIRMED`);
  assert.deepEqual(otherCurrencyList.body.data.items.map(item => [String(item.id), item.currencyCode]), [[otherCurrencyReceipt, "BMD"]]);
});

integrationTest("部分沖銷後應付來源只取正淨量，省略全數沖銷行並拒絕整張已沖銷", async () => {
  const f = await fixture();
  const order = await f.order(), id = await f.draft(order.id);
  assert.equal((await f.confirm(id, 1, twoLines(f, order))).status, 200);
  const read = () => f.transaction(tx => readSupplierInvoiceSourcesInTransaction(tx, { goodsReceiptIds: [String(id)] }),
    { isolationLevel: "READ COMMITTED" });
  const [original] = await read();
  // Applied reversal projections are the Purchasing contract. The reversal service verifies actual inventory posting separately.
  await f.db.query(`UPDATE goods_receipt_details SET reversed_base_quantity =
    CASE WHEN purchase_order_line_id = ? THEN 2 ELSE received_base_quantity END WHERE goods_receipt_id = ?`, [order.lineA, id]);
  await f.db.query("UPDATE goods_receipts SET status = 'PARTIALLY_REVERSED', total_reversed_base_quantity = 12 WHERE id = ?", [id]);
  const [net] = await read();
  assert.deepEqual(net.lines, [{ ...original.lines[0], receivedBaseQuantity: "10" }]);
  const listed = await f.read(`/api/v1/goods-receipts?status=PARTIALLY_REVERSED&purchaseOrderId=${order.id}`);
  assert.deepEqual(listed.body.data.items.map(item => [item.id, item.status]), [[id, "PARTIALLY_REVERSED"]]);
  await f.db.query("UPDATE goods_receipts SET total_reversed_base_quantity = 13 WHERE id = ?", [id]);
  await assert.rejects(() => read(), { code: "PURCHASING_DEPENDENCY_UNAVAILABLE" });
  await f.db.query("UPDATE goods_receipt_details SET reversed_base_quantity = received_base_quantity WHERE goods_receipt_id = ?", [id]);
  await f.db.query("UPDATE goods_receipts SET status = 'REVERSED', total_reversed_base_quantity = 22 WHERE id = ?", [id]);
  await assert.rejects(() => read(), { code: "GR_STATE_CONFLICT" });
});

integrationTest("收貨列表多狀態篩選沿用單狀態行為及統一分頁", async () => {
  const f = await fixture();
  const order = await f.order();
  const ids = {};
  for (const [status, reversed] of [["CONFIRMED", 0], ["PARTIALLY_REVERSED", 2], ["REVERSED", 10], ["DRAFT", 0]]) {
    const id = await f.draft(order.id);
    ids[status] = id;
    if (status !== "DRAFT") {
      await f.db.query(`UPDATE goods_receipts SET status = ?, version = 2, total_received_base_quantity = 10,
        total_reversed_base_quantity = ?, confirmed_at = ?, confirm_event_id = ? WHERE id = ?`,
      [status, reversed, Date.now(), randomUUID(), id]);
    }
  }
  const path = `/api/v1/goods-receipts?purchaseOrderId=${order.id}&supplierId=${f.supplier}`;
  async function list(query = "") {
    const result = await f.read(path + query);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return [result.body.data.total, result.body.data.items.map(({ id }) => id)];
  }
  const combined = "&status=CONFIRMED&status=PARTIALLY_REVERSED";
  assert.deepEqual(await list(combined), [2, [ids.PARTIALLY_REVERSED, ids.CONFIRMED]]);
  assert.deepEqual(await list(`${combined}&pageSize=1&page=1`), [2, [ids.PARTIALLY_REVERSED]]);
  assert.deepEqual(await list(`${combined}&pageSize=1&page=2`), [2, [ids.CONFIRMED]]);
  assert.deepEqual(await list("&status=CONFIRMED"), [1, [ids.CONFIRMED]]);
  assert.deepEqual(await list(), [4, [ids.DRAFT, ids.REVERSED, ids.PARTIALLY_REVERSED, ids.CONFIRMED]]);
  for (const query of ["status=", "status=CONFIRMED&status=", "status=CONFIRMED&status=CONFIRMED", "status=confirmed",
    "status=CONFIRMED&status=UNKNOWN", "status=CONFIRMED%2CPARTIALLY_REVERSED"]) {
    const result = await f.read(`${path}&${query}`);
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.error.code, "PURCHASING_INPUT_INVALID");
    assert.equal(result.body.error.details.field, "status");
  }
});

async function receiptBarcode(t, f, skuId, uomId) {
  const [[mapping]] = await f.db.query("SELECT id FROM item_sku_uoms WHERE sku_id = ? AND uom_id = ?", [skuId, uomId]);
  const barcode = "00" + String(mapping.id).padStart(11, "0"), now = Date.now();
  const id = await f.insert("item_sku_barcodes", { sku_id: skuId, sku_uom_id: mapping.id, barcode, normalized_barcode: barcode,
    barcode_type: "internal", is_primary: 1, created_at: now, updated_at: now });
  t.after(() => f.db.query("DELETE FROM item_sku_barcodes WHERE id = ?", [id]));
  return barcode;
}
const scanPath = (po, barcode) => `/api/v1/receiving-lookups/purchase-orders/${po.id}/barcode?barcode=${encodeURIComponent(barcode)}`;
async function scanOrder(f, po, barcode) {
  const result = await f.read(scanPath(po, barcode));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.data.items;
}

integrationTest("FR-065：精確條碼保留前導零，未命中及其他 PO 的 SKU 同樣回空", async (t) => {
  const f = await fixture(), po = await f.order(), other = await f.order("CONFIRMED", { sameSku: true });
  const [[line]] = await f.db.query("SELECT sku_id FROM purchase_order_lines WHERE id = ?", [po.lineB]);
  const code = await receiptBarcode(t, f, line.sku_id, f.each);
  assert.deepEqual(await scanOrder(f, po, code), [{ purchaseOrderLineId: po.lineB, inputUomId: f.each }]);
  assert.deepEqual(await scanOrder(f, po, code.slice(1)), []);
  assert.deepEqual(await scanOrder(f, other, code), []);
});

integrationTest("FR-065：草稿不可收，缺少收貨權限回 403，拒絕空白和過長條碼", async (t) => {
  const f = await fixture(), po = await f.order(), draftPo = await f.order("DRAFT");
  const code = await receiptBarcode(t, f, f.skuA, f.box);
  assert.deepEqual(await scanOrder(f, draftPo, code), []);
  assert.equal((await f.read(scanPath(po, code), f.viewer.token)).status, 403);
  for (const invalid of [" ", "1".repeat(191)]) assert.equal((await f.read(scanPath(po, invalid))).status, 400);
});

integrationTest("FR-065：基本單位條碼列出同 SKU 全部可收行，部分收貨後排除已收足的行", async (t) => {
  const f = await fixture(), po = await f.order("CONFIRMED", { sameSku: true });
  const code = await receiptBarcode(t, f, f.skuA, f.each);
  const matches = [po.lineA, po.lineB].map((purchaseOrderLineId) => ({ purchaseOrderLineId, inputUomId: f.each }));
  assert.deepEqual(await scanOrder(f, po, code), matches);
  const confirmed = await f.confirm(await f.draft(po.id), 1, [{ purchaseOrderLineId: po.lineA, details: [detail(f, { receivedQuantity: "24" })] }]);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual(await scanOrder(f, po, code), [matches[1]]);
});

integrationTest("FR-065：採購單位須與快照一致，係數漂移或單位停用均不可自選", async (t) => {
  const f = await fixture(), po = await f.order(), changed = await f.order("CONFIRMED", { factorA: 6 });
  const code = await receiptBarcode(t, f, f.skuA, f.box);
  assert.deepEqual(await scanOrder(f, po, code), [{ purchaseOrderLineId: po.lineA, inputUomId: f.box }]);
  assert.deepEqual(await scanOrder(f, changed, code), [{ purchaseOrderLineId: changed.lineA, inputUomId: null }]);
  await f.db.query("UPDATE item_uoms SET status = 'inactive' WHERE id = ?", [f.box]);
  t.after(() => f.db.query("UPDATE item_uoms SET status = 'active' WHERE id = ?", [f.box]));
  assert.deepEqual(await scanOrder(f, po, code), [{ purchaseOrderLineId: po.lineA, inputUomId: null }]);
});

integrationTest("收貨頁面選項：可收貨 PO（q 篩）、Active 倉、倉內 Active Bin；停用 Bin 唔出；冇 receiving.operation 403", async () => {
  const f = await fixture();
  const open = await f.order(), draftPo = await f.order("DRAFT");
  const pos = (await f.read("/api/v1/receiving-lookups/purchase-orders")).body.data.items.map((item) => item.id);
  assert.ok(pos.includes(open.id) && !pos.includes(draftPo.id));
  const [[{ po_number: number }]] = await f.db.query("SELECT po_number FROM purchase_orders WHERE id = ?", [open.id]);
  assert.deepEqual((await f.read(`/api/v1/receiving-lookups/purchase-orders?q=${number}`)).body.data.items.map((item) => item.id), [open.id]);
  assert.ok((await f.read("/api/v1/receiving-lookups/warehouses")).body.data.items.some((item) => item.id === f.w1));
  await f.db.query("UPDATE inventory_bins SET status = 'INACTIVE' WHERE id = ?", [f.b3]);
  try {
    const bins = (await f.read(`/api/v1/receiving-lookups/warehouses/${f.w1}/bins`)).body.data.items.map((item) => item.id);
    assert.ok(bins.includes(f.b1) && !bins.includes(f.b3) && !bins.includes(f.b2));
  } finally { await f.db.query("UPDATE inventory_bins SET status = 'ACTIVE' WHERE id = ?", [f.b3]); }
  assert.equal((await f.read("/api/v1/receiving-lookups/warehouses", f.viewer.token)).status, 403);
});

integrationTest("supply event per GR business line despite split physical details", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const lines = twoLines(f, order);
  lines[1].details = [detail(f, { receivedQuantity: "5", lotNumber: "SUP-GR-LOT-A" }), detail(f, { receivedQuantity: "5", lotNumber: "SUP-GR-LOT-B" })];
  const before = await countsFor(f);
  const eventId = randomUUID();
  const result = await f.confirm(id, 1, lines, { eventId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const [events] = await f.db.query("SELECT event_id, source_line_id FROM supplier_supply_events WHERE source_type = 'goods_receipt' AND source_id = ? ORDER BY source_line_id", [id]);
  assert.equal((await f.details(id)).length, 3);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(row => row.event_id), events.map(row => `goods_receipt:${id}:${row.source_line_id}`));
  const replay = await f.confirm(id, 1, lines, { eventId });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(await countsFor(f), before.map(n => n + 2));
});

const projection = f => new PurchasingSupplyProjectionService({
  database: f.db, logger: f.application.logger, time: f.application.services.require("time")
});
const countsFor = async f => {
  const [[row]] = await f.db.query(`SELECT
    (SELECT COUNT(*) FROM supplier_supply_events WHERE supplier_id=?) events,
    (SELECT COUNT(*) FROM supplier_audit_logs WHERE supplier_id=? AND action='supplier_sku.supply') audits`, [f.supplier, f.supplier]);
  return [Number(row.events), Number(row.audits)];
};

integrationTest("supply reconciliation recovers a previously failed projection after SKU retirement", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const original = SupplierRelationService.prototype.recordSupply;
  const before = await countsFor(f);
  const [moves, onHand] = await f.stock();
  SupplierRelationService.prototype.recordSupply = async () => { throw Error("synthetic projection failure"); };
  try {
    const result = await f.confirm(id, 1, [twoLines(f, order)[0]]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
  } finally { SupplierRelationService.prototype.recordSupply = original; }
  assert.deepEqual(await f.stock(), [moves + 1, onHand + 12]);
  assert.equal((await f.header(id)).status, "CONFIRMED");
  const confirmedSince = Number((await f.header(id)).confirmed_at);
  assert.deepEqual(await countsFor(f), before);
  await f.db.query("UPDATE item_skus SET status='inactive', purchasable=0 WHERE id=?", [f.skuA]);
  try {
    const service = projection(f);
    const pending = [];
    const preview = await service.reconcile({ confirmedSince, onMissing: item => pending.push(item) });
    assert.equal(preview.applied, 0);
    assert.equal(pending.filter(item => item.sourceId === id).length, 1);
    assert.deepEqual(await countsFor(f), before);
    assert.equal((await service.reconcile({ apply: true, confirmedSince })).failed, 0);
    assert.deepEqual(await countsFor(f), before.map(n => n + 1));
    assert.equal((await service.reconcile({ apply: true, confirmedSince })).missing, 0);
    assert.deepEqual(await countsFor(f), before.map(n => n + 1));
    assert.deepEqual(await f.stock(), [moves + 1, onHand + 12]);
    const [[row]] = await f.db.query(`SELECT s.status, s.purchasable, r.relationship_status
      FROM item_skus s JOIN supplier_sku_refs r ON r.sku_id=s.id WHERE s.id=? AND r.supplier_id=?`, [f.skuA, f.supplier]);
    assert.deepEqual([row.status, Number(row.purchasable), row.relationship_status], ["inactive", 0, "alternative"]);
  } finally { await f.db.query("UPDATE item_skus SET status='active', purchasable=1 WHERE id=?", [f.skuA]); }
});

integrationTest("supply verifier refuses draft, mismatched source and forged payload without projection effects", async () => {
  const f = await fixture(), order = await f.order("CONFIRMED", { supplierItemCode: "Historical code" }), id = await f.draft(order.id);
  const before = await countsFor(f);
  const service = projection(f);
  const lines = [twoLines(f, order)[0]];
  const updated = await f.send(`/api/v1/goods-receipts/${id}/update`, { body: {
    eventId: randomUUID(), version: 1, businessReceiptDate: RECEIPT_DATE, lines
  } });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const sourceLine = async () => (await f.db.query(
    `SELECT gr_line.id, po_line.purchase_sku_uom_id, po_line.supplier_item_code_snapshot
      FROM goods_receipt_lines gr_line JOIN purchase_order_lines po_line ON po_line.id=gr_line.purchase_order_line_id
     WHERE gr_line.goods_receipt_id=?`, [id]))[0][0];
  const sourceCommand = (line, suppliedAt) => ({ eventId: `goods_receipt:${id}:${line.id}`, sourceType: "goods_receipt", sourceId: id,
    sourceLineId: Number(line.id), supplierId: f.supplier, skuId: f.skuA, purchaseSkuUomId: Number(line.purchase_sku_uom_id),
    suppliedAt, supplierItemCode: line.supplier_item_code_snapshot });
  const invalid = { publicCode: "SUPPLIER_SUPPLY_INVALID", statusCode: 409 };
  await assert.rejects(service.relations.recordSupply(sourceCommand(await sourceLine(), Date.now())), invalid);
  const original = SupplierRelationService.prototype.recordSupply;
  SupplierRelationService.prototype.recordSupply = async () => { throw Error("synthetic projection failure"); };
  try {
    const posted = await f.confirm(id, 2, lines);
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
  } finally { SupplierRelationService.prototype.recordSupply = original; }
  const command = sourceCommand(await sourceLine(), Number((await f.header(id)).confirmed_at));
  await assert.rejects(service.relations.recordSupply({ ...command, purchaseSkuUomId: command.purchaseSkuUomId + 111 }), invalid);
  await assert.rejects(service.relations.recordSupply({ ...command, supplierItemCode: "Changed code" }), invalid);
  await assert.rejects(service.relations.recordSupply({ ...command, sourceId: id + 1 }), invalid);
  await assert.rejects(service.relations.recordSupply({ ...command, eventId: "other-event" }), invalid);
  assert.deepEqual(await countsFor(f), before);
  const both = await Promise.all([service.relations.recordSupply(command), service.relations.recordSupply(command)]);
  assert.deepEqual(both.map(({ replayed }) => replayed).sort(), [false, true]);
  await assert.rejects(service.relations.recordSupply({ ...command, suppliedAt: command.suppliedAt + 1 }), { publicCode: "IDEMPOTENCY_CONFLICT" });
  assert.deepEqual(await countsFor(f), before.map(n => n + 1));
});

integrationTest("startup supply reconciliation uses the last 30 days and concurrent instances write one event and audit", { timeout: 10_000 }, async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const before = await countsFor(f);
  const original = SupplierRelationService.prototype.recordSupply;
  SupplierRelationService.prototype.recordSupply = async () => { throw new Error("synthetic projection failure"); };
  try {
    const posted = await f.confirm(id, 1, [twoLines(f, order)[0]]);
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
  } finally { SupplierRelationService.prototype.recordSupply = original; }
  const confirmedAt = Number((await f.header(id)).confirmed_at);
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;
  const logger = f.application.logger, database = f.db;
  await reconcileRecentPurchasingSupply({ database, logger, time: { nowMs: () => confirmedAt + thirtyDays + 1 } });
  assert.deepEqual(await countsFor(f), before);
  const run = () => reconcileRecentPurchasingSupply({ database, logger, time: { nowMs: () => confirmedAt + thirtyDays } });
  const lookup = SupplierRelationService.prototype.findRecordedSupplySources;
  const bothRead = Promise.withResolvers();
  let readers = 0, results;
  SupplierRelationService.prototype.findRecordedSupplySources = async function (...args) {
    const recorded = await lookup.apply(this, args);
    if (args[0].sources.some(({ sourceId }) => sourceId === id)) {
      assert.ok(!recorded.some(({ sourceId }) => sourceId === id));
      readers += 1;
      if (readers === 2) bothRead.resolve();
      await bothRead.promise;
    }
    return recorded;
  };
  try { results = await Promise.all([run(), run()]); }
  finally { SupplierRelationService.prototype.findRecordedSupplySources = lookup; }
  assert.equal(readers, 2);
  assert.deepEqual(results.map(({ applied, failed }) => [applied, failed]).sort(), [[0, 0], [1, 0]]);
  assert.deepEqual(await countsFor(f), before.map(n => n + 1));
});

integrationTest("supply history stays fixed when the original receipt is fully reversed", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const posted = await f.confirm(id, 1, [twoLines(f, order)[0]]);
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const [[source]] = await f.db.query("SELECT id FROM goods_receipt_details WHERE goods_receipt_id = ?", [id]);
  const eventRows = async () => (await f.db.query("SELECT event_id, supplied_at FROM supplier_supply_events WHERE source_id = ?", [id]))[0];
  const initialEvents = await eventRows(), initialCounts = await countsFor(f);
  assert.equal(initialEvents.length, 1);
  const [[initialRelation]] = await f.db.query("SELECT last_supplied_at FROM supplier_sku_refs WHERE supplier_id = ? AND sku_id = ?", [f.supplier, f.skuA]);
  const password = `Synthetic-${randomUUID()}-A1!`;
  const permissions = ["purchasing.view", "inventory.adjust"];
  const actor = await f.person(`supply_reverse_${id}`, permissions, password), device = await createTestDevice();
  const deviceRow = await f.insert("user_devices", { user_id: actor.id, device_id: device.deviceId, public_key: device.publicKeyDer,
    status: "approved", requested_at: Date.now() });
  f.cleanups.push(() => f.db.query("DELETE FROM user_devices WHERE id = ?", [deviceRow]));
  const token = await actor.issue(permissions, { did: device.deviceId });
  const path = `/api/v1/goods-receipts/${id}/reversals/create`;
  const body = { eventId: randomUUID(), version: 2, reason: "確認供貨歷史保留", password,
    details: [{ goodsReceiptDetailId: Number(source.id), baseQuantity: 12 }] };
  const headers = await device.headers({ method: "POST", path, body: JSON.stringify(body), token });
  const reversed = await f.send(path, { token, body, headers });
  assert.equal(reversed.status, 200, JSON.stringify(reversed.body));
  assert.equal((await f.header(id)).status, "REVERSED");
  await projection(f).projectReceipt(id);
  assert.deepEqual(await eventRows(), initialEvents);
  assert.deepEqual(await countsFor(f), initialCounts);
  const [[relation]] = await f.db.query("SELECT last_supplied_at FROM supplier_sku_refs WHERE supplier_id = ? AND sku_id = ?", [f.supplier, f.skuA]);
  assert.deepEqual(relation, initialRelation);
});

/** Start the second request while the first is paused after reading the same PO. */
async function raceOnPo(f, poId, firstPost, secondPost) {
  const parentRead = /\bFROM purchase_orders WHERE id = \?/iu;
  const firstRead = Promise.withResolvers(), secondRead = Promise.withResolvers();
  let firstWaiting = false, secondStarted = false, overlapObserved = false;
  const transact = f.db.withTransaction;
  f.db.withTransaction = (work, options) => transact.call(f.db, async (tx, context) => {
    const query = tx.query.bind(tx);
    let observed = false;
    tx.query = async (sql, params) => {
      const pending = query(sql, params);
      // Match the parent read even when a scratch build omits the locking clause.
      if (observed || typeof sql !== "string" || Number(params?.[0]) !== poId || !parentRead.test(sql)) return pending;
      observed = true;
      if (secondStarted) {
        overlapObserved = firstWaiting;
        secondRead.resolve();
        return pending;
      }
      const rows = await pending;
      firstWaiting = true;
      firstRead.resolve();
      await secondRead.promise;
      firstWaiting = false;
      return rows;
    };
    try { return await work(tx, context); } finally { delete tx.query; }
  }, options);

  try {
    const first = Promise.resolve().then(firstPost);
    const releaseFirst = () => {
      firstWaiting = false;
      firstRead.resolve();
    };
    void first.then(releaseFirst, releaseFirst);
    await firstRead.promise;
    secondStarted = true;
    const second = Promise.resolve().then(secondPost);
    void second.then(secondRead.resolve, secondRead.resolve);
    const results = await Promise.allSettled([first, second]);
    assert.ok(overlapObserved, "Race did not form: both HTTP requests must reach the same PO read while the first is paused");
    return results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  } finally {
    f.db.withTransaction = transact;
  }
}

const lineABoxes = (f, po, boxes, fields = {}) => [{
  purchaseOrderLineId: po.lineA, details: [detail(f, { inputUomId: f.box, receivedQuantity: String(boxes) })], ...fields
}];

integrationTest("FR-101 / NFR-008 A 兩張收貨單同收一行，各收 12，淨收為 24 而且各過帳一次", async () => {
  const f = await fixture(), po = await f.order(), a = await f.draft(po.id), b = await f.draft(po.id), [moves, onHand] = await f.stock();
  const results = await raceOnPo(f, po.id, () => f.confirm(a, 1, lineABoxes(f, po, 1)), () => f.confirm(b, 1, lineABoxes(f, po, 1)));
  assert.deepEqual(await f.progress(po.id), [[24, 24, 0, 0], [0, 0, 1, 0]], "The PO line must include all 24 units from both receipts");
  assert.deepEqual(results.map(result => [result.status, result.body.data?.status ?? result.body.error?.code]),
    [[200, "CONFIRMED"], [200, "CONFIRMED"]], "Both receipts within the ordered quantity must post");
  assert.deepEqual(await f.stock(), [moves + 2, onHand + 24]);
  const [[counts]] = await f.db.query(`SELECT COUNT(*) AS details, COUNT(DISTINCT inventory_movement_id) AS movements,
    COUNT(DISTINCT inventory_operation_request_id) AS operations FROM goods_receipt_details
    WHERE goods_receipt_id IN (?) AND inventory_movement_id IS NOT NULL`, [[a, b]]);
  assert.deepEqual([Number(counts.details), Number(counts.movements), Number(counts.operations)], [2, 2, 2]);
  assert.deepEqual([await f.audits(a), await f.audits(b)], [1, 1]);
  const stored = await f.po(po.id);
  assert.deepEqual([stored.status, Number(stored.version)], ["PARTIALLY_RECEIVED", 3]);
});

integrationTest("FR-101 / NFR-008 B 兩張收貨單各收 24，後到者無超收原因時零效果，補原因後淨收 48", async () => {
  const f = await fixture(), po = await f.order(), a = await f.draft(po.id), b = await f.draft(po.id), [moves, onHand] = await f.stock();
  const [first, second] = await raceOnPo(f, po.id, () => f.confirm(a, 1, lineABoxes(f, po, 2)), () => f.confirm(b, 1, lineABoxes(f, po, 2)));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(failure(second), [409, "OVER_RECEIPT_REASON_REQUIRED", "lines.0.overReceiptReason"]);
  assert.deepEqual(await f.progress(po.id), [[24, 24, 0, 0], [0, 0, 1, 0]]);
  assert.deepEqual(await f.stock(), [moves + 1, onHand + 24]);
  const draft = await f.header(b);
  assert.deepEqual([draft.status, Number(draft.version), draft.confirmed_at], ["DRAFT", 1, null]);
  assert.deepEqual(await f.details(b), []);
  assert.equal(await f.audits(b), 0);

  const retry = await f.confirm(b, 1, lineABoxes(f, po, 2, { overReceiptReason: "供應商多送" }));
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(await f.progress(po.id), [[48, 48, 0, 1], [0, 0, 1, 0]]);
  assert.deepEqual(await f.stock(), [moves + 2, onHand + 48]);
  assert.equal(Number((await f.header(b)).has_over_receipt), 1);
});

const postPoLifecycle = (f, buyer, id, action, version) => f.send(`/api/v1/purchase-orders/${id}/${action}`, {
  token: buyer.token, body: { eventId: randomUUID(), version, reason: "收貨整合測試" }
});
let receivingRaceBuyer;
const buyerForReceivingRace = (f) => (receivingRaceBuyer ??= f.person("receiving_race_buyer", ["purchasing.view", "purchasing.mgmt"]));

for (const [name, action, status] of [
  ["FR-100 C1 採購單撤回後，既有收貨草稿的確認整張拒絕、零效果", "confirmation/withdraw", "DRAFT"],
  ["FR-100 C2 採購單取消後，既有收貨草稿的確認整張拒絕、零效果", "cancel", "CANCELLED"]
]) {
  integrationTest(name, async () => {
    const f = await fixture(), buyer = await buyerForReceivingRace(f), po = await f.order(), id = await f.draft(po.id);
    const changed = await postPoLifecycle(f, buyer, po.id, action, 1);
    assert.deepEqual([changed.status, changed.body.data?.status], [200, status], JSON.stringify(changed.body));
    const before = await snapshot(f, po), result = await f.confirm(id, 1, lineABoxes(f, po, 1));
    assert.deepEqual(failure(result).slice(0, 2), [409, "PO_STATE_CONFLICT"]);
    await assertUntouched(f, id, po, before);
    assert.deepEqual(await f.details(id), []);
  });
}

integrationTest("FR-100 C3 採購單結案後，既有收貨草稿的確認整張拒絕、零效果", async () => {
  const f = await fixture(), buyer = await buyerForReceivingRace(f), po = await f.order(), first = await f.draft(po.id);
  assert.equal((await f.confirm(first, 1, lineABoxes(f, po, 1))).status, 200);
  const id = await f.draft(po.id), closed = await postPoLifecycle(f, buyer, po.id, "close-remaining", 2);
  assert.deepEqual([closed.status, closed.body.data?.status], [200, "CLOSED"], JSON.stringify(closed.body));
  const before = await snapshot(f, po), result = await f.confirm(id, 1, lineABoxes(f, po, 1));
  assert.deepEqual(failure(result).slice(0, 2), [409, "PO_STATE_CONFLICT"]);
  await assertUntouched(f, id, po, before);
  assert.deepEqual(await f.details(id), []);
});

for (const [name, confirmFirst] of [
  ["FR-100 / NFR-008 E1 確認收貨與結案競爭，收貨先讀：結案不得覆蓋", true],
  ["FR-100 / NFR-008 E2 確認收貨與結案競爭，結案先讀：收貨不得過帳", false]
]) {
  integrationTest(name, async () => {
    const f = await fixture(), buyer = await buyerForReceivingRace(f), po = await f.order(), first = await f.draft(po.id);
    assert.equal((await f.confirm(first, 1, lineABoxes(f, po, 1))).status, 200);
    const id = await f.draft(po.id), [moves, onHand] = await f.stock();
    const receive = () => f.confirm(id, 1, lineABoxes(f, po, 1));
    const close = () => postPoLifecycle(f, buyer, po.id, "close-remaining", 2);
    const [winner, loser] = await raceOnPo(f, po.id, ...(confirmFirst ? [receive, close] : [close, receive]));

    assert.deepEqual([winner.status, winner.body.data?.status ?? winner.body.error?.code],
      [200, confirmFirst ? "CONFIRMED" : "CLOSED"], "The first command must succeed");
    assert.deepEqual(failure(loser).slice(0, 2), [409, confirmFirst ? "VERSION_CONFLICT" : "PO_STATE_CONFLICT"]);
    const storedPo = await f.po(po.id), storedGr = await f.header(id);
    assert.deepEqual([storedPo.status, Number(storedPo.version), storedGr.status, Number(storedGr.version)],
      confirmFirst ? ["PARTIALLY_RECEIVED", 3, "CONFIRMED", 2] : ["CLOSED", 3, "DRAFT", 1]);
    assert.deepEqual(await f.progress(po.id), confirmFirst ? [[24, 24, 0, 0], [0, 0, 1, 0]] : [[12, 12, 0, 0], [0, 0, 0, 0]]);
    assert.deepEqual(await f.stock(), confirmFirst ? [moves + 1, onHand + 12] : [moves, onHand]);
  });
}

const poEndpoint = (id, action) => "/api/v1/purchase-orders/" + id + (action ? "/" + action : "");
const grEndpoint = (id, action) => "/api/v1/goods-receipts/" + id + (action ? "/" + action : "");
const rowsFor = async (f, sql, id) => (await f.db.query(sql, [id]))[0];

async function poEffects(f, id) {
  return {
    header: (await rowsFor(f, "SELECT * FROM purchase_orders WHERE id = ?", id))[0],
    lines: await rowsFor(f, "SELECT * FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY id", id),
    history: await rowsFor(f, "SELECT * FROM purchase_order_status_history WHERE purchase_order_id = ? ORDER BY id", id),
    approvals: await rowsFor(f, "SELECT * FROM purchase_order_approvals WHERE purchase_order_id = ? ORDER BY id", id),
    audit: await rowsFor(f, "SELECT * FROM purchasing_audit_logs WHERE purchase_order_id = ? AND outcome = 'SUCCEEDED' ORDER BY id", id)
  };
}

async function receiptEffects(f, orderId, receiptId) {
  return {
    po: await poEffects(f, orderId),
    header: (await rowsFor(f, "SELECT * FROM goods_receipts WHERE id = ?", receiptId))[0],
    lines: await rowsFor(f, "SELECT * FROM goods_receipt_lines WHERE goods_receipt_id = ? ORDER BY id", receiptId),
    details: await rowsFor(f, "SELECT * FROM goods_receipt_details WHERE goods_receipt_id = ? ORDER BY id", receiptId),
    stock: await f.stock(),
    balances: await rowsFor(f, "SELECT * FROM inventory_stock_balances WHERE sku_id = ? ORDER BY id", f.skuA),
    inventoryOperations: await rowsFor(f, `SELECT * FROM inventory_operation_requests
      WHERE source_module = 'purchasing' AND source_document_type IN ('GOODS_RECEIPT', 'GOODS_RECEIPT_REVERSAL')
        AND source_document_id = ? ORDER BY id`, String(receiptId)),
    reversal: await rowsFor(f, "SELECT * FROM goods_receipt_reversals WHERE goods_receipt_id = ? ORDER BY id", receiptId),
    reversalDetails: await rowsFor(f, "SELECT * FROM goods_receipt_reversal_details WHERE goods_receipt_id = ? ORDER BY id", receiptId),
    audit: await rowsFor(f, "SELECT * FROM purchasing_audit_logs WHERE goods_receipt_id = ? AND outcome = 'SUCCEEDED' ORDER BY id", receiptId),
    cost: await rowsFor(f, "SELECT * FROM inventory_cost_entries WHERE sku_id = ? ORDER BY id", f.skuA)
  };
}

async function reversalSender(f, permissions = ["purchasing.view", "inventory.adjust"]) {
  const password = "Synthetic-" + randomUUID() + "-A1!";
  const actor = await f.person("native_reversal_" + randomUUID().slice(0, 8), permissions, password);
  const device = await createTestDevice();
  const deviceId = await f.insert("user_devices", { user_id: actor.id, device_id: device.deviceId, public_key: device.publicKeyDer,
    status: "approved", requested_at: Date.now() });
  f.cleanups.push(() => f.db.query("DELETE FROM user_devices WHERE id = ?", [deviceId]));
  const token = await actor.issue(permissions, { did: device.deviceId });
  return {
    actor,
    token,
    post: async (path, body) => {
      const input = { ...body, password };
      const headers = await device.headers({ method: "POST", path, body: JSON.stringify(input), token });
      return f.send(path, { token, body: input, headers });
    }
  };
}

async function withPoApproval(f, work) {
  const [[previous]] = await f.db.query("SELECT require_po_approval FROM purchasing_settings WHERE id = 1");
  await f.db.query("UPDATE purchasing_settings SET require_po_approval = 1 WHERE id = 1");
  try { return await work(); }
  finally {
    await f.db.query("UPDATE purchasing_settings SET require_po_approval = ? WHERE id = 1", [previous.require_po_approval]);
  }
}

async function draftPurchaseFields(f, buyer) {
  const [[mapping]] = await f.db.query("SELECT id FROM item_sku_uoms WHERE sku_id = ? AND uom_id = ?", [f.skuA, f.box]);
  return { supplierId: f.supplier, currencyCode: "HKD", orderDate: ORDER_DATE, buyerId: buyer.id,
    lines: [{ skuId: f.skuA, purchaseSkuUomId: Number(mapping.id), orderedQuantity: "2", unitPrice: "1.25" }] };
}

integrationTest("FR-032 / FR-046 / FR-112 / NFR-007 同事件原文重送及改文拒絕，保留首次資料與稽核", async () => {
  const f = await fixture(), buyer = await buyerForReceivingRace(f);
  const password = "Synthetic-" + randomUUID() + "-A1!";
  const approver = await f.person("native_replay_approver", ["purchasing.view", "purchasing.approval"], password);
  const buyerPost = (path, body) => f.send(path, { token: buyer.token, body });
  const approverPost = (path, body) => f.send(path, { token: approver.token, body: { ...body, password } });
  const receiverPost = (path, body) => f.send(path, { body });
  const replay = async ({ path, post, fields, changed, effects, status = 200, state }) => {
    const eventId = randomUUID(), body = { ...fields, eventId };
    const first = await post(path, body);
    assert.equal(first.status, status, path + ": " + JSON.stringify(first.body));
    if (state) assert.equal(first.body.data.status, state, path);
    const firstEffects = await effects(first.body.data);
    const original = await post(path, body);
    assert.equal(original.status, first.status, path + ": " + JSON.stringify(original.body));
    const { replayed: _firstReplay, ...firstData } = first.body.data;
    const { replayed: _originalReplay, ...originalData } = original.body.data;
    assert.deepEqual(originalData, firstData, path);
    assert.deepEqual(await effects(first.body.data), firstEffects, path + " original replay");
    assert.deepEqual(failure(await post(path, { ...body, ...changed })).slice(0, 2), [409, "IDEMPOTENCY_CONFLICT"], path);
    assert.deepEqual(await effects(first.body.data), firstEffects, path + " changed replay");
    const completed = await rowsFor(f, "SELECT completed_at FROM purchasing_operation_requests WHERE event_id = ?", eventId);
    assert.equal(completed.length, 1, path);
    assert.ok(completed[0].completed_at, path);
    return first.body.data;
  };

  const fields = await draftPurchaseFields(f, buyer);
  const po = await replay({ path: "/api/v1/purchase-orders/create", post: buyerPost, fields,
    changed: { notes: "修改首次建單用途" }, effects: ({ id }) => poEffects(f, id), status: 201, state: "DRAFT" });
  const [line] = await rowsFor(f, "SELECT id FROM purchase_order_lines WHERE purchase_order_id = ?", po.id);
  const poState = () => poEffects(f, po.id);
  const edit = { ...fields, lines: [{ ...fields.lines[0], id: Number(line.id), orderedQuantity: "3" }] };
  let current = await replay({ path: poEndpoint(po.id, "update"), post: buyerPost, fields: { ...edit, version: po.version },
    changed: { notes: "重送另一個修改目的" }, effects: poState });
  await withPoApproval(f, async () => {
    const submit = () => replay({ path: poEndpoint(po.id, "submit"), post: buyerPost,
      fields: { version: current.version, assignedApproverId: approver.id, requestNote: "請審核採購" },
      changed: { requestNote: "改審核附註" }, effects: poState, state: "PENDING_APPROVAL" });
    current = await submit();
    for (const [action, post, state] of [["reject", approverPost, "DRAFT"], ["withdraw", buyerPost, "DRAFT"], ["approve", approverPost, "CONFIRMED"]]) {
      current = await replay({ path: poEndpoint(po.id, "approval/" + action), post,
        fields: { version: current.version, reason: "採購審核操作原因" }, changed: { reason: "改採購審核原因" }, effects: poState, state });
      if (state === "DRAFT") current = await submit();
    }
  });
  const receipt = await replay({ path: "/api/v1/goods-receipts/create", post: receiverPost,
    fields: { purchaseOrderId: po.id, businessReceiptDate: RECEIPT_DATE }, changed: { businessReceiptDate: ORDER_DATE },
    effects: ({ id }) => receiptEffects(f, po.id, id), status: 201, state: "DRAFT" });
  const grState = () => receiptEffects(f, po.id, receipt.id);
  const lines = lineABoxes(f, { lineA: Number(line.id) }, 1);
  const updated = await replay({ path: grEndpoint(receipt.id, "update"), post: receiverPost,
    fields: { version: receipt.version, businessReceiptDate: RECEIPT_DATE, lines },
    changed: { businessReceiptDate: ORDER_DATE }, effects: grState, state: "DRAFT" });
  const confirmed = await replay({ path: grEndpoint(receipt.id, "confirm"), post: receiverPost,
    fields: { version: updated.version, businessReceiptDate: RECEIPT_DATE, lines },
    changed: { businessReceiptDate: ORDER_DATE }, effects: grState, state: "CONFIRMED" });
  const [source] = await rowsFor(f, "SELECT id FROM goods_receipt_details WHERE goods_receipt_id = ?", receipt.id);
  const reversal = await reversalSender(f);
  await replay({ path: grEndpoint(receipt.id, "reversals/create"), post: reversal.post,
    fields: { version: confirmed.version, reason: "更正收貨數量", details: [{ goodsReceiptDetailId: Number(source.id), baseQuantity: 1 }] },
    changed: { reason: "改沖銷執行原因" }, effects: grState, state: "POSTED" });
  const spare = await f.draft(po.id);
  await replay({ path: grEndpoint(spare, "cancel"), post: receiverPost, fields: { version: 1, reason: "取消收貨草稿" },
    changed: { reason: "修改取消原因" }, effects: () => receiptEffects(f, po.id, spare), state: "CANCELLED" });
  await replay({ path: poEndpoint(po.id, "close-remaining"), post: buyerPost,
    fields: { version: Number((await f.po(po.id)).version), reason: "結束採購餘量" }, changed: { reason: "修改關閉原因" }, effects: poState, state: "CLOSED" });

  const other = await f.order();
  const withdrawn = await replay({ path: poEndpoint(other.id, "confirmation/withdraw"), post: buyerPost,
    fields: { version: 1, reason: "撤銷採購確認" }, changed: { reason: "修改撤銷原因" }, effects: () => poEffects(f, other.id), state: "DRAFT" });
  await replay({ path: poEndpoint(other.id, "cancel"), post: buyerPost,
    fields: { version: withdrawn.version, reason: "取消採購草稿" }, changed: { reason: "修改取消原因" }, effects: () => poEffects(f, other.id), state: "CANCELLED" });
});

async function mysqlFixtureAdmin() {
  assert.ok(process.env.DB_ADMIN_USER, "DB_ADMIN_USER is required for the scoped database failure fixture");
  return mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET_PATH, database: process.env.DB_NAME, user: process.env.DB_ADMIN_USER, password: process.env.DB_ADMIN_PASSWORD });
}

integrationTest("FR-103 / NFR-012 Inventory 寫入連線中斷整張拒絕，恢復後同事件只過帳一次", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const eventId = randomUUID(), lines = lineABoxes(f, order, 1);
  const before = await receiptEffects(f, order.id, id);
  const admin = await mysqlFixtureAdmin();
  const pool = f.db.pool, getConnection = pool.getConnection;
  let disconnected = false;
  pool.getConnection = async function () {
    const connection = await getConnection.call(this);
    const execute = connection.execute;
    connection.execute = async function (sql, params) {
      if (!disconnected && String(sql.sql ?? sql).includes("INSERT INTO inventory_movements")) {
        disconnected = true;
        await admin.query("KILL CONNECTION ?", [connection.threadId]);
      }
      return execute.call(this, sql, params);
    };
    return connection;
  };
  let failed;
  try { failed = await f.confirm(id, 1, lines, { eventId }); }
  finally {
    pool.getConnection = getConnection;
    await admin.end();
  }
  assert.ok(disconnected, "The real Inventory movement write must reach the interrupted connection");
  assert.deepEqual(await receiptEffects(f, order.id, id), before);
  assert.equal((await f.lookup(eventId)).status, 404);
  for (const path of [poEndpoint(order.id), grEndpoint(id)]) assert.equal((await f.read(path, f.viewer.token)).status, 200, path);
  const recovered = await f.confirm(id, 1, lines, { eventId });
  assert.deepEqual([recovered.status, recovered.body.data?.status, recovered.body.data?.version], [200, "CONFIRMED", 2], JSON.stringify(recovered.body));
  const [movements, onHand] = before.stock;
  assert.deepEqual(await f.stock(), [movements + 1, onHand + 12]);
  assert.equal(await f.audits(id), 1);
  assert.deepEqual(failure(failed).slice(0, 2), [500, "TRANSACTION_OUTCOME_UNKNOWN"], JSON.stringify(failed.body));
});

async function withReceiptHttp(work) {
  const app = await createReceiptTestApplication();
  try {
    const { url } = await app.start();
    const request = async (path, token, body) => {
      const headers = { Authorization: "Bearer " + token };
      if (body) Object.assign(headers, { "Content-Type": "application/json", "Idempotency-Key": body.eventId });
      const response = await fetch(url + path, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
      return { status: response.status, body: await response.json() };
    };
    return await work(app.services.require("mysqldatabase"), request);
  } finally { await app.shutdown("purchasing_receipt_recovery_case_complete"); }
}

integrationTest("FR-099 / NFR-009 COMMIT 回應遺失後由新伺服器先查原事件再安全重送", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const token = f.receiver.token, path = grEndpoint(id, "confirm");
  const before = await receiptEffects(f, order.id, id);
  const body = { eventId: randomUUID(), version: 1, businessReceiptDate: RECEIPT_DATE, lines: lineABoxes(f, order, 1) };
  await withReceiptHttp(async (db, request) => {
    const unknown = await withLostReceiptCommitAck(db, id, () => request(path, token, body));
    assert.deepEqual(failure(unknown).slice(0, 2), [500, "TRANSACTION_OUTCOME_UNKNOWN"], JSON.stringify(unknown.body));
  });
  const committed = await receiptEffects(f, order.id, id);
  const [moves, onHand] = before.stock;
  assert.deepEqual(committed.stock, [moves + 1, onHand + 12]);
  await withReceiptHttp(async (_db, request) => {
    const lookup = await request("/api/v1/purchasing-operations/by-event/" + body.eventId, token);
    const number = (await f.read(grEndpoint(id))).body.data.number;
    assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
    assert.deepEqual(lookup.body.data, {
      status: "COMPLETED", resultType: "GR", resultId: String(id),
      resultSummary: { id, number, status: "CONFIRMED", version: 2 }, completedAt: committed.header.confirmed_at
    });
    const retried = await request(path, token, body);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual(retried.body.data, { ...lookup.body.data.resultSummary, warnings: [], replayed: true });
  });
  assert.deepEqual(await receiptEffects(f, order.id, id), committed);
  assert.equal(await f.audits(id), 1);
});

const receiptSourceDetails = (f, id) => rowsFor(f, "SELECT id, inventory_movement_id FROM goods_receipt_details WHERE goods_receipt_id = ? ORDER BY id", id);
const reverseDetail = (source) => ({ goodsReceiptDetailId: Number(source.id), baseQuantity: 1 });

integrationTest("NFR-006 沖銷最後的 Purchasing 成功稽核寫入失敗，收貨、採購、庫存與成本一起回滾", async () => {
  const f = await fixture(), order = await f.order(), id = await f.draft(order.id);
  const confirmation = await f.confirm(id, 1, lineABoxes(f, order, 1));
  assert.equal(confirmation.status, 200, JSON.stringify(confirmation.body));
  const [source] = await receiptSourceDetails(f, id);
  const reversal = await reversalSender(f);
  const path = grEndpoint(id, "reversals/create");
  const body = { eventId: randomUUID(), version: 2, reason: "更正收貨數量", details: [reverseDetail(source)] };
  const before = await receiptEffects(f, order.id, id);
  assert.ok(before.cost.some(row => Number(row.movement_id) === Number(source.inventory_movement_id)), "Confirm must create a real cost entry");
  const admin = await mysqlFixtureAdmin();
  const trigger = "test_gr_reversal_final_audit_failure";
  try {
    await admin.query("CREATE TRIGGER " + trigger + " BEFORE INSERT ON purchasing_audit_logs FOR EACH ROW " +
      "BEGIN IF NEW.goods_receipt_id = " + Number(id) + " AND NEW.action = 'goods_receipt.reversed' AND NEW.outcome = 'SUCCEEDED' " +
      "THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic reversal final audit failure'; END IF; END");
    try {
      const refused = await reversal.post(path, body);
      assert.deepEqual(failure(refused).slice(0, 2), [500, "INTERNAL_SERVER_ERROR"], JSON.stringify(refused.body));
      assert.ok(!JSON.stringify(refused.body).includes("Synthetic reversal final audit failure"));
    } finally { await admin.query("DROP TRIGGER " + trigger); }
  } finally { await admin.end(); }
  assert.deepEqual(await receiptEffects(f, order.id, id), before);
  const links = await rowsFor(f, "SELECT * FROM inventory_purchase_reversal_links WHERE original_movement_id = ?", source.inventory_movement_id);
  assert.deepEqual(links, []);
  assert.deepEqual(await rowsFor(f, "SELECT id FROM purchasing_operation_requests WHERE event_id = ?", body.eventId), []);
  assert.equal((await f.lookup(body.eventId, reversal.token)).status, 404);
  const failures = await receiptAudit(f.db, id, "goods_receipt.reversed", "FAILED");
  assert.deepEqual(failures.map(({ detail }) => detail), [{ code: "DATABASE_OPERATION_FAILED" }]);
});

async function revokePermission(f, actor, permission) {
  const [revoked] = await f.db.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ? AND p.name = ?",
    [actor.role, permission]);
  assert.equal(revoked.affectedRows, 1, permission);
}

async function submitForApproval(f, buyer, approver) {
  const fields = await draftPurchaseFields(f, buyer);
  const created = await f.send("/api/v1/purchase-orders/create", { token: buyer.token, body: { ...fields, eventId: randomUUID() } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, version } = created.body.data;
  const submitted = await f.send(poEndpoint(id, "submit"), { token: buyer.token, body: { eventId: randomUUID(), version, assignedApproverId: approver.id } });
  assert.deepEqual([submitted.status, submitted.body.data?.status], [200, "PENDING_APPROVAL"], JSON.stringify(submitted.body));
  return submitted.body.data;
}

integrationTest("SEC-010 / SEC-012 沖銷跨收貨明細及批准、確認、效期放行、結案、沖銷撤權均拒絕且不寫入", async () => {
  const f = await fixture(), order = await f.order("CONFIRMED", { minLifeB: 30 });
  const receipt = await f.draft(order.id), other = await f.draft(order.id);
  const received = await f.confirm(receipt, 1, lineABoxes(f, order, 1));
  assert.equal(received.status, 200, JSON.stringify(received.body));

  const receiver = await f.person("native_revoked_receiver", ["purchasing.view", "receiving.operation"]);
  const expiry = await f.person("native_revoked_expiry", ["purchasing.view", "receiving.operation", "receiving.expiry.override"]);
  const draftBefore = await receiptEffects(f, order.id, other);
  await f.db.query("UPDATE users SET status = 'disabled' WHERE id = ?", [receiver.id]);
  try {
    const disabled = await f.confirm(other, 1, lineABoxes(f, order, 1), { token: receiver.token });
    assert.equal(disabled.status, 403, JSON.stringify(disabled.body));
    assert.deepEqual(await receiptEffects(f, order.id, other), draftBefore);
  } finally {
    await f.db.query("UPDATE users SET status = 'active' WHERE id = ?", [receiver.id]);
  }

  const restricted = await reversalSender(f, ["purchasing.view", "receiving.operation"]);
  const validDraft = await draftPurchaseFields(f, restricted.actor);
  const restrictedPo = await f.send(poEndpoint(order.id, "update"), { token: restricted.token,
    body: { ...validDraft, eventId: randomUUID(), version: 2 } });
  assert.equal(restrictedPo.status, 403, JSON.stringify(restrictedPo.body));
  const adjustment = await restricted.post("/api/v1/inventory/adjustments", {
    source: { module: "INVENTORY", documentType: "ADJUSTMENT", documentId: randomUUID(), eventId: randomUUID() },
    direction: "IN", warehouseId: f.w1, binId: f.b1, skuId: f.skuA, stockStatus: "AVAILABLE",
    expectedBalanceVersion: null, uomId: f.each, quantity: 1, unitCostHkd: "1.0000", reasonCategory: "OTHER", reasonText: "驗證收貨員不可庫存調整"
  });
  assert.equal(adjustment.status, 403, JSON.stringify(adjustment.body));
  assert.deepEqual(await receiptEffects(f, order.id, other), draftBefore);
  await revokePermission(f, receiver, "receiving.operation");
  const deniedReceive = await f.confirm(other, 1, lineABoxes(f, order, 1), { token: receiver.token });
  assert.deepEqual(failure(deniedReceive).slice(0, 2), [403, "PERMISSION_STALE"]);
  assert.deepEqual(await receiptEffects(f, order.id, other), draftBefore);
  await revokePermission(f, expiry, "receiving.expiry.override");
  const expiryDate = new Date(Date.parse(f.today + "T00:00:00Z") + 10 * 86_400_000).toISOString().slice(0, 10);
  const short = [twoLines(f, order, { receivedQuantity: "1", lotNumber: "SEC-" + other,
    expiryDate, expiryOverrideReason: "主管確認短效期例外" })[1]];
  const deniedExpiry = await f.confirm(other, 1, short, { token: expiry.token, businessReceiptDate: f.today });
  assert.deepEqual(failure(deniedExpiry).slice(0, 2), [403, "PERMISSION_STALE"]);
  assert.deepEqual(await receiptEffects(f, order.id, other), draftBefore);
  const isolated = lineABoxes(f, order, 1);
  isolated[0].details[0].stockStatus = "QUARANTINED";
  const otherReceived = await f.confirm(other, 1, isolated);
  assert.equal(otherReceived.status, 200, JSON.stringify(otherReceived.body));

  const reversal = await reversalSender(f);
  const [ownDetail] = await receiptSourceDetails(f, receipt), [otherDetail] = await receiptSourceDetails(f, other);
  const path = grEndpoint(receipt, "reversals/create"), version = received.body.data.version;
  const ownBefore = await receiptEffects(f, order.id, receipt), otherBefore = await receiptEffects(f, order.id, other);
  const original = reverseDetail(ownDetail);
  for (const [reason, details] of [
    [undefined, [original]], ["更正收貨數量", []],
    ...[0, -1, 0.5].map((baseQuantity) => ["更正收貨數量", [{ ...original, baseQuantity }]])
  ]) {
    const invalid = await reversal.post(path, { eventId: randomUUID(), version, reason, details });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
    assert.deepEqual(await receiptEffects(f, order.id, receipt), ownBefore);
  }

  await f.db.query("UPDATE inventory_bins SET status = 'INACTIVE' WHERE id = ?", [f.b1]);
  try {
    const denied = await reversal.post(path, { eventId: randomUUID(), version, reason: "更正收貨數量", details: [original] });
    assert.equal(denied.status, 409, JSON.stringify(denied.body));
    assert.deepEqual(await receiptEffects(f, order.id, receipt), ownBefore);
  } finally {
    await f.db.query("UPDATE inventory_bins SET status = 'ACTIVE' WHERE id = ?", [f.b1]);
  }

  const [[balance]] = await f.db.query(`SELECT id, on_hand_quantity, allocated_quantity FROM inventory_stock_balances
    WHERE warehouse_id = ? AND sku_id = ? AND bin_id = ? AND lot_scope = 0 AND stock_status = 'AVAILABLE'`, [f.w1, f.skuA, f.b1]);
  const [[otherBucket]] = await f.db.query(`SELECT on_hand_quantity FROM inventory_stock_balances
    WHERE warehouse_id = ? AND sku_id = ? AND bin_id = ? AND lot_scope = 0 AND stock_status = 'QUARANTINED'`, [f.w1, f.skuA, f.b1]);
  const requested = 2;
  assert.ok(Number(ownBefore.details[0].received_base_quantity) >= requested);
  assert.ok(Number(otherBucket.on_hand_quantity) >= requested);
  assert.equal(Number(balance.allocated_quantity), 0);
  await f.db.query("UPDATE inventory_stock_balances SET on_hand_quantity = 1 WHERE id = ?", [balance.id]);
  try {
    const current = await receiptEffects(f, order.id, receipt);
    const denied = await reversal.post(path, { eventId: randomUUID(), version, reason: "更正收貨數量",
      details: [{ ...original, baseQuantity: requested }] });
    assert.deepEqual(failure(denied).slice(0, 2), [409, "REVERSAL_NOT_ALLOWED"], JSON.stringify(denied.body));
    assert.deepEqual(await receiptEffects(f, order.id, receipt), current);
  } finally {
    await f.db.query("UPDATE inventory_stock_balances SET on_hand_quantity = ? WHERE id = ?", [balance.on_hand_quantity, balance.id]);
  }
  const reverse = (source) => reversal.post(path, { eventId: randomUUID(), version, reason: "更正收貨數量", details: [reverseDetail(source)] });
  assert.deepEqual(failure(await reverse(otherDetail)).slice(0, 2), [404, "GOODS_RECEIPT_NOT_FOUND"]);
  assert.deepEqual(await receiptEffects(f, order.id, receipt), ownBefore);
  assert.deepEqual(await receiptEffects(f, order.id, other), otherBefore);
  await revokePermission(f, reversal.actor, "inventory.adjust");
  assert.deepEqual(failure(await reverse(ownDetail)).slice(0, 2), [403, "PERMISSION_STALE"]);
  assert.deepEqual(await receiptEffects(f, order.id, receipt), ownBefore);

  const closer = await f.person("native_revoked_closer", ["purchasing.view", "purchasing.mgmt"]);
  await revokePermission(f, closer, "purchasing.mgmt");
  const deniedClose = await postPoLifecycle(f, closer, order.id, "close-remaining", Number(ownBefore.po.header.version));
  assert.deepEqual(failure(deniedClose).slice(0, 2), [403, "PERMISSION_STALE"]);
  assert.deepEqual(await receiptEffects(f, order.id, receipt), ownBefore);

  const password = "Synthetic-" + randomUUID() + "-A1!";
  const approver = await f.person("native_revoked_approver", ["purchasing.view", "purchasing.approval"], password);
  const buyer = await buyerForReceivingRace(f);
  await withPoApproval(f, async () => {
    const pending = await submitForApproval(f, buyer, approver), before = await poEffects(f, pending.id);
    const decision = await restricted.post(poEndpoint(pending.id, "approval/approve"), {
      eventId: randomUUID(), version: pending.version
    });
    assert.equal(decision.status, 403, JSON.stringify(decision.body));
    assert.deepEqual(await poEffects(f, pending.id), before);
    await revokePermission(f, approver, "purchasing.approval");
    const deniedApproval = await f.send(poEndpoint(pending.id, "approval/approve"), { token: approver.token,
      body: { eventId: randomUUID(), version: pending.version, password } });
    assert.deepEqual(failure(deniedApproval).slice(0, 2), [403, "PERMISSION_STALE"]);
    assert.deepEqual(await poEffects(f, pending.id), before);
  });
});

integrationTest("NFR-013 供應商與 SKU 停用後仍可讀已批准採購、收貨、沖銷與稽核快照", async () => {
  const f = await fixture(), buyer = await buyerForReceivingRace(f);
  const password = "Synthetic-" + randomUUID() + "-A1!";
  const approver = await f.person("native_historical_approver", ["purchasing.view", "purchasing.approval"], password);
  const orderId = await withPoApproval(f, async () => {
    const pending = await submitForApproval(f, buyer, approver);
    const approved = await f.send(poEndpoint(pending.id, "approval/approve"), { token: approver.token,
      body: { eventId: randomUUID(), version: pending.version, password, reason: "確認採購內容" } });
    assert.deepEqual([approved.status, approved.body.data?.status], [200, "CONFIRMED"], JSON.stringify(approved.body));
    return pending.id;
  });
  const [line] = await rowsFor(f, "SELECT id FROM purchase_order_lines WHERE purchase_order_id = ?", orderId);
  const id = await f.draft(orderId);
  const posted = await f.confirm(id, 1, lineABoxes(f, { lineA: Number(line.id) }, 1));
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const [source] = await receiptSourceDetails(f, id);
  const reversal = await reversalSender(f);
  const reversed = await reversal.post(grEndpoint(id, "reversals/create"), { eventId: randomUUID(), version: posted.body.data.version,
    reason: "更正收貨數量", details: [reverseDetail(source)] });
  assert.deepEqual([reversed.status, reversed.body.data?.status], [200, "POSTED"], JSON.stringify(reversed.body));

  const read = async (endpoint) => {
    const result = await f.read(endpoint, f.viewer.token);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.data;
  };
  const before = await receiptEffects(f, orderId, id);
  const { currentMasterDifferences: originalMasters, ...orderHistory } = await read(poEndpoint(orderId));
  assert.deepEqual(originalMasters, { supplier: null, lines: [] });
  assert.deepEqual(orderHistory.approvalHistory.map(entry => entry.status), ["APPROVED"]);
  assert.ok(orderHistory.auditSummary.some(entry => entry.action === "purchase_order.approved" && entry.outcome === "SUCCEEDED"));
  const receiptHistory = await read(grEndpoint(id));
  assert.deepEqual([receiptHistory.status, receiptHistory.reversals[0].totalReversedBaseQuantity], ["PARTIALLY_REVERSED", "1"]);
  assert.equal(receiptHistory.lines[0].details[0].inventoryMovementId, Number(source.inventory_movement_id));
  try {
    await f.db.query("UPDATE suppliers SET status = 'suspended' WHERE id = ?", [f.supplier]);
    await f.db.query("UPDATE item_skus SET status = 'inactive', purchasable = 0 WHERE id = ?", [f.skuA]);
    const { currentMasterDifferences, ...after } = await read(poEndpoint(orderId));
    assert.equal(currentMasterDifferences.supplier.status, "suspended");
    assert.deepEqual(currentMasterDifferences.lines.map(({ skuId, skuStatus }) => [skuId, skuStatus]), [[f.skuA, "inactive"]]);
    assert.deepEqual(after, orderHistory);
    assert.deepEqual(await read(grEndpoint(id)), receiptHistory);
    assert.deepEqual(await receiptEffects(f, orderId, id), before);
  } finally {
    await f.db.query("UPDATE item_skus SET status = 'active', purchasable = 1 WHERE id = ?", [f.skuA]);
    await f.db.query("UPDATE suppliers SET status = 'active' WHERE id = ?", [f.supplier]);
  }
});

integrationTest("Returns §7 L100 退供跨收貨明細被拒，同一採購行混入另一張收貨單的明細也不建單", async () => {
  const f = await fixture(), order = await f.order();
  const first = await f.draft(order.id), second = await f.draft(order.id);
  for (const id of [first, second]) {
    const received = await f.confirm(id, 1, lineABoxes(f, order, 1));
    assert.equal(received.status, 200, JSON.stringify(received.body));
  }
  const actor = await f.person("cross_receipt_return", ["returns.view", "returns.supplier.mgmt"]);
  const draft = (sourceId, details) => f.send("/api/v1/supplier-returns", { token: actor.token, body: {
    eventId: randomUUID(), sourceId: String(sourceId), returnDate: RECEIPT_DATE, reason: "核對退供明細歸屬",
    lines: details.map(row => ({ sourceDetailId: String(row.id), baseQuantity: "1", binId: String(f.b1), stockStatus: "AVAILABLE" }))
  } });
  const before = await receiptEffects(f, order.id, first), other = await receiptEffects(f, order.id, second);
  const [ownDetail] = before.details, [foreignDetail] = other.details;
  for (const lines of [[foreignDetail], [ownDetail, foreignDetail]]) {
    const denied = await draft(first, lines);
    assert.deepEqual(failure(denied).slice(0, 2), [409, "RETURN_SOURCE_CONFLICT"]);
  }
  assert.deepEqual(await rowsFor(f, "SELECT id FROM supplier_returns WHERE purchase_order_id = ?", order.id), []);
  const [savedLines] = await f.db.query("SELECT id FROM supplier_return_lines WHERE goods_receipt_id IN (?, ?)", [first, second]);
  assert.deepEqual(savedLines, []);
  assert.deepEqual(await receiptEffects(f, order.id, first), before);
  assert.deepEqual(await receiptEffects(f, order.id, second), other);

  const valid = await draft(second, [foreignDetail]);
  assert.deepEqual([valid.status, valid.body.data?.status], [200, "DRAFT"], JSON.stringify(valid.body));
});
