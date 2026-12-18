import { hashPassword } from "../../src/modules/user/passwordHash.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { RoleAdminService } from "../../src/modules/role/RoleAdminService.js";
import { ADMIN, runRunner, scratchDatabase } from "./supplierScratchDatabase.js";

const password = randomUUID();
const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const base = "/api/v1/ap-invoices";
const invoiceDate = "2026-11-24";
let shared, application, cleanupScratch;

after(async () => {
  try {
    await application?.shutdown("ap_invoice_tests_complete");
  } finally {
    await cleanupScratch?.();
  }
});

function fixture() { return shared ??= setup(); }

async function setup() {
  // Confirmed receipts and AP audits are immutable. Keep their retained records and
  // the fixture payment term out of the shard's shared schema.
  const { name } = await scratchDatabase({ after: (callback) => { cleanupScratch = callback; } });
  await runRunner(name);
  const source = defaultConfigurationSource();
  application = await createApplication({ configurationSource: {
    ...source, application: { ...source.application, port: 0 },
    database: { ...source.database, ...ADMIN, socketPath: undefined, database: name },
    // The functional cases share one loopback IP and finish within the same window.
    requestLimiter: { ...source.requestLimiter, maxRequestsPerIpPerWindow: 150 }
  } });
  const db = application.services.require("mysqldatabase"), time = application.services.require("time");
  const tag = randomUUID().replaceAll("-", "").slice(0, 12), now = time.nowMs();
  const timestamps = { created_at: now, updated_at: now };
  const insert = async (table, row) => Number((await db.query(`INSERT INTO ${table} SET ?`, [row]))[0].insertId);
  async function person(label, permissions) {
    const name = `ap_invoice_${label}_${tag}`;
    const roleId = await insert("roles", { name, created_at: now });
    for (const permission of permissions) {
      await db.query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [roleId, permission]);
    }
    const userId = await insert("users", { username: name, password_hash: await hashPassword(password), display_name: name, ...timestamps });
    await db.query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
    const version = await application.services.require("tokenRevocation").currentVersion(String(userId));
    const token = await application.services.require("jwt").issue({ roles: [name], permissions }, {
      subject: String(userId), version, authTime: Math.floor(now / 1000)
    });
    return { userId, roleId, name, token };
  }
  const normal = await person("normal", ["ap.view", "ap.invoice.mgmt"]);
  const overrider = await person("price", ["ap.view", "ap.invoice.mgmt", "ap.invoice.price.override"]);
  const viewer = await person("read", ["ap.view"]);

  let partyCount = 0;
  async function supplier() {
    const code = `AP-${tag}-${++partyCount}`;
    const id = await insert("suppliers", { supplier_code: code, supplier_code_key: code.toLowerCase(), supplier_name: code,
      supplier_name_key: code.toLowerCase(), status: "active", default_currency_code: "HKD", ...timestamps });
    return { id, code };
  }
  const item = await insert("items", { name: `AP Invoice ${tag}`, status: "active", ...timestamps });
  const sku = await insert("item_skus", { item_id: item, sku_code: `SKU-${tag}`, sku_name: "AP-SKU", status: "active",
    purchasable: 1, inventory_tracked: 1, tracking_policy: "none", ...timestamps });
  const units = [];
  for (const [kind, factor] of [["E", 1], ["P", 2]]) {
    const code = `${kind}${tag}`;
    const id = await insert("item_uoms", { code, name: kind, ...timestamps });
    const link = await insert("item_sku_uoms", { sku_id: sku, uom_id: id, to_base_factor: factor, is_base: factor === 1, ...timestamps });
    units.push({ id, code, link });
  }
  const terms = { code: `AP-${tag}`, name: "PO snapshot net 30", calculationType: "NET_DAYS", dueDays: 30 };
  const termId = await insert("payment_terms", { code: terms.code, code_key: terms.code.toLowerCase(), name: terms.name,
    calculation_type: terms.calculationType, due_days: 30, status: "ACTIVE", version: 1, ...timestamps });

  async function receipt(party, dueDays = 30, currency = "HKD") {
    const month = "209501";
    const [[{ sequence }]] = await db.query("SELECT COALESCE(MAX(sequence_no), 0) + 1 AS sequence FROM purchase_orders WHERE document_year_month = ?", [month]);
    const suffix = String(sequence).padStart(6, "0");
    const partyFields = { supplier_id: party.id, supplier_code_snapshot: party.code, supplier_name_snapshot: party.code };
    const po = await insert("purchase_orders", {
      ...partyFields, po_number: `PO-${month}-${suffix}`, document_year_month: month, sequence_no: sequence,
      currency_code: currency, currency_name_snapshot: currency === "HKD" ? "Hong Kong Dollar" : "Synthetic FX", currency_decimal_places_snapshot: 2,
      payment_term_id: termId, payment_term_snapshot: JSON.stringify({ ...terms, dueDays }),
      order_date: invoiceDate, buyer_id: normal.userId, buyer_label: "AP Test",
      total_amount: "125.0000", subtotal_amount: "125.0000", has_outstanding: 1,
      created_by_label: "AP Test", updated_by_label: "AP Test", ...timestamps
    });
    const poLine = await insert("purchase_order_lines", { purchase_order_id: po, line_number: 1, sku_id: sku, sku_code_snapshot: `SKU-${tag}`,
      sku_name_snapshot: "AP-SKU", inventory_tracked_snapshot: 1, tracking_policy_snapshot: "none",
      base_uom_id: units[0].id, base_uom_code_snapshot: units[0].code, purchase_sku_uom_id: units[1].link,
      purchase_uom_code_snapshot: units[1].code, uom_to_base_factor_snapshot: 2, ordered_quantity: "5", ordered_base_quantity: 10,
      unit_price: "25.0000", line_amount: "125.0000", has_outstanding: 1, ...timestamps });
    await db.query("UPDATE purchase_orders SET status = 'CONFIRMED', confirmed_at = ? WHERE id = ?", [now, po]);
    const gr = await insert("goods_receipts", { ...partyFields, gr_number: `GR-${month}-${suffix}`, document_year_month: month,
      sequence_no: sequence, purchase_order_id: po, business_receipt_date: "2026-11-25", total_received_base_quantity: 5,
      created_by_label: "AP Test", updated_by_label: "AP Test", ...timestamps });
    const line = await insert("goods_receipt_lines", { goods_receipt_id: gr, purchase_order_id: po, purchase_order_line_id: poLine, line_number: 1,
      sku_id: sku, sku_code_snapshot: `SKU-${tag}`, sku_name_snapshot: "AP-SKU", received_base_quantity: 5, ...timestamps });
    await db.query("UPDATE goods_receipts SET status = 'CONFIRMED', confirmed_at = ?, confirm_event_id = ? WHERE id = ?", [now, randomUUID(), gr]);
    return { id: String(gr), line: String(line) };
  }

  const { url } = await application.start();
  async function request(path, input, token = normal.token, method = input ? "POST" : "GET") {
    if (input && path.endsWith("/void")) input = { password, ...input };
    const response = await fetch(url + path, { method,
      headers: { Authorization: `Bearer ${token}`, ...(input ? { "Content-Type": "application/json", "Idempotency-Key": input.eventId } : {}) },
      body: input ? JSON.stringify(input) : undefined });
    return { status: response.status, requestId: response.headers.get("x-request-id"), body: await response.json() };
  }
  const post = (path, fields, token) => request(base + path, { eventId: randomUUID(), ...fields }, token);
  return { db, services: application.services, termId, post, request, person, supplier, receipt, overrider: overrider.token, viewer: viewer.token,
    read: (id) => request(`${base}/${id}`), linked: (ids) => request(`/api/v1/ap-invoiced-receipts?goodsReceiptIds=${ids.join(",")}`) };
}

function ok(result) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.data;
}

function denied(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (code) assert.equal(result.body.error.code, code);
}

integrationTest("AP reserves full receipts, uses PO payment-term snapshots and reopens sources after void", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const first = await f.receipt(party), second = await f.receipt(party);
  await f.db.query("UPDATE payment_terms SET due_days = 60 WHERE id = ?", [f.termId]);
  const create = { goodsReceiptIds: [second.id, first.id], supplierInvoiceNumber: "  Paper-001  ", invoiceDate };
  const differentSupplier = await f.receipt(await f.supplier());
  await f.db.query("INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES ('XAP', 'Synthetic FX', 2, 'ACTIVE', 1, 1, 1)");
  const differentCurrency = await f.receipt(party, 30, "XAP");
  for (const source of [differentSupplier, differentCurrency]) {
    const eventId = randomUUID();
    denied(await f.post("", { ...create, eventId, goodsReceiptIds: [first.id, source.id] }), 409, "GR_INVOICE_SOURCE_MISMATCH");
    const [[counts]] = await f.db.query(
      "SELECT (SELECT COUNT(*) FROM ap_invoices) AS invoices, (SELECT COUNT(*) FROM ap_invoice_lines) AS invoice_lines, (SELECT COUNT(*) FROM ap_operation_requests WHERE event_id = ?) AS events",
      [eventId]
    );
    assert.deepEqual(Object.values(counts).map(Number), [0, 0, 0]);
    assert.deepEqual(ok(await f.linked([first.id, source.id])).items, []);
  }
  const draft = ok(await f.post("", create));
  assert.deepEqual([draft.totalAmount, draft.number, draft.version], ["125.0000", null, 1]);
  const detail = ok(await f.read(draft.id));
  assert.deepEqual([detail.invoiceDate, detail.dueDate, detail.paymentTermName, detail.supplierInvoiceNumber],
    [invoiceDate, "2026-12-24", "PO snapshot net 30", "Paper-001"]);
  assert.deepEqual(detail.lines.map((line) => [line.goodsReceiptLineId, line.quantity, line.poUnitPrice, line.poLineAmount, line.invoiceUnitPrice]),
    [[first.line, "5", "25.0000", "62.5000", "25.0000"], [second.line, "5", "25.0000", "62.5000", "25.0000"]]);
  assert.equal(ok(await f.linked([first.id, second.id])).items.length, 2);
  denied(await f.post("", { ...create, supplierInvoiceNumber: "Paper-002" }), 409, "AP_RECEIPT_ALREADY_INVOICED");
  denied(await f.post(`/${draft.id}/confirm`, { version: 1 }), 409, "AP_INVOICE_TOTAL_MISMATCH");
  denied(await f.post(`/${draft.id}/update`, { version: 1, invoiceDate: "2026-11-23" }), 400, "AP_INPUT_INVALID");
  denied(await f.post(`/${draft.id}/update`, { version: 1, dueDate: "2026-12-28" }), 400, "AP_INPUT_INVALID");
  ok(await f.post(`/${draft.id}/update`, { version: 1, dueDate: "2026-12-28", dueDateReason: "Supplier agreed", supplierTotalAmount: "125.00" }));
  const adjusted = ok(await f.read(draft.id));
  assert.deepEqual([adjusted.dueDate, adjusted.dueDateOverridden, adjusted.dueDateReason], ["2026-12-28", true, "Supplier agreed"]);
  const byDueDate = async (range) => ok(await f.request(`${base}?supplierId=${party.id}&${new URLSearchParams(range)}`, undefined, f.viewer));
  const matches = await byDueDate({ dueDateFrom: adjusted.dueDate, dueDateTo: adjusted.dueDate, invoiceDateTo: invoiceDate });
  assert.deepEqual(matches.items.map(({ id }) => id), [draft.id]);
  assert.equal(matches.total, 1);
  assert.equal((await byDueDate({ dueDateTo: "2026-12-27" })).total, 0);
  assert.equal((await byDueDate({ dueDateFrom: "2026-12-29" })).total, 0);
  await f.db.query("UPDATE suppliers SET status = 'archived' WHERE id = ?", [party.id]);
  const confirmed = ok(await f.post(`/${draft.id}/confirm`, { version: 2 }));
  assert.match(confirmed.number, /^APV-\d{4}-\d{6}$/u);
  ok(await f.post(`/${draft.id}/void`, { version: 3, reason: "Supplier cancelled original" }));
  assert.deepEqual(ok(await f.linked([first.id, second.id])).items, []);
  const replacements = await Promise.all([f.post("", create), f.post("", { ...create, supplierInvoiceNumber: "Paper-003" })]);
  assert.deepEqual(replacements.map(({ status }) => status).sort(), [200, 409]);
  denied(replacements.find(({ status }) => status === 409), 409, "AP_RECEIPT_ALREADY_INVOICED");
});

integrationTest("AP FR-004 cancelling a receipt invoice draft releases the same receipt for a new invoice", async () => {
  const f = await fixture(), receipt = await f.receipt(await f.supplier());
  const create = (supplierInvoiceNumber) => f.post("", { goodsReceiptIds: [receipt.id], supplierInvoiceNumber, invoiceDate });
  const draft = ok(await create("GR-CANCEL"));
  denied(await create("GR-REOPEN"), 409, "AP_RECEIPT_ALREADY_INVOICED");
  ok(await f.post(`/${draft.id}/cancel`, { version: draft.version }));
  assert.equal(ok(await f.read(draft.id)).status, "CANCELLED");
  assert.deepEqual(ok(await f.linked([receipt.id])).items, []);
  const reopened = ok(await create("GR-REOPEN"));
  assert.notEqual(reopened.id, draft.id);
  assert.deepEqual(ok(await f.read(reopened.id)).lines.map((line) => line.goodsReceiptLineId), [receipt.line]);
  assert.deepEqual(ok(await f.linked([receipt.id])).items.map((row) => row.invoiceId), [reopened.id]);
});

integrationTest("AP no-PO expenses preserve supplier number uniqueness and require an active supplier at confirmation", async () => {
  const f = await fixture();
  const party = await f.supplier(), other = await f.supplier();
  const request = { supplierId: party.id, currencyCode: "HKD", supplierInvoiceNumber: " Service-a ", invoiceDate,
    dueDate: "2026-11-30", noPoReason: "Service fee", expenses: [{ description: "Freight", lineAmount: "24.0100" }] };
  denied(await f.post("", request, f.viewer), 403);
  denied(await f.post("", { ...request, dueDate: undefined }), 409, "AP_DUE_DATE_REQUIRED");
  const draft = ok(await f.post("", request));
  assert.equal(draft.totalAmount, "24.0100");
  denied(await f.post("", { ...request, supplierInvoiceNumber: "SERVICE-A" }), 409, "AP_DUPLICATE_SUPPLIER_INVOICE");
  ok(await f.post("", { ...request, supplierId: other.id }));
  const similar = ok(await f.post("", { ...request, supplierInvoiceNumber: "Service-ab" }));
  const listByPaperNumber = async (q) => ok(await f.request(base + "?supplierId=" + party.id + "&q=" + q));
  assert.deepEqual((await listByPaperNumber("Service-ab")).items.map(({ id }) => id), [similar.id]);
  assert.deepEqual(new Set((await listByPaperNumber("Service-a")).items.map(({ id }) => id)), new Set([draft.id, similar.id]));
  assert.equal((await listByPaperNumber("Service-ax")).total, 0);
  denied(await f.post(`/${draft.id}/update`, { version: 1, expenses: [] }), 400, "AP_INPUT_INVALID");
  ok(await f.post(`/${draft.id}/update`, { version: 1, supplierTotalAmount: "30", expenses: [{ description: "Freight", lineAmount: "30.00" }] }));
  const updated = ok(await f.read(draft.id));
  assert.equal(updated.lines.length, 1);
  assert.deepEqual([updated.lines[0].lineType, updated.lines[0].invoiceUnitPrice, updated.lines[0].lineAmount], ["EXPENSE", null, "30.0000"]);
  await f.db.query("UPDATE suppliers SET status = 'archived' WHERE id = ?", [party.id]);
  denied(await f.post(`/${draft.id}/confirm`, { version: 2 }), 409, "SUPPLIER_NOT_USABLE");
  denied(await f.post("", { ...request, supplierInvoiceNumber: "blocked" }), 409, "SUPPLIER_NOT_USABLE");
  ok(await f.post(`/${draft.id}/cancel`, { version: 2 }));
  await f.db.query("UPDATE suppliers SET status = 'active' WHERE id = ?", [party.id]);
  ok(await f.post("", request));
});

integrationTest("AP enforces currency precision on expense drafts and before confirming legacy drafts", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const now = Date.now();
  await f.db.query(`INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at)
    VALUES ('JPY', 'Japanese Yen', 0, 'ACTIVE', 1, ?, ?)`, [now, now]);
  const expenses = (lineAmount) => [{ description: "Freight", lineAmount }];
  const request = { supplierId: party.id, invoiceDate, dueDate: "2026-11-30", noPoReason: "Service fee" };
  const hkd = { ...request, currencyCode: "HKD", supplierInvoiceNumber: "PRECISION-HKD" };
  const jpy = { ...request, currencyCode: "JPY", supplierInvoiceNumber: "PRECISION-JPY" };
  function invalidExpense(result) {
    denied(result, 400, "AP_INPUT_INVALID");
    assert.equal(result.body.error.details.field, "expenses.0.lineAmount");
  }

  invalidExpense(await f.post("", { ...hkd, supplierTotalAmount: "0.00", expenses: expenses("0.001") }));
  invalidExpense(await f.post("", { ...jpy, supplierTotalAmount: "2", expenses: expenses("1.5") }));
  const yenDraft = ok(await f.post("", { ...jpy, supplierTotalAmount: "2", expenses: expenses("2.0000") }));
  invalidExpense(await f.post(`/${yenDraft.id}/update`, { version: 1, expenses: expenses("1.5") }));
  assert.equal(ok(await f.read(yenDraft.id)).lines[0].lineAmount, "2.0000");
  assert.equal(ok(await f.post(`/${yenDraft.id}/confirm`, { version: 1 })).totalAmount, "2.0000");

  const legacy = ok(await f.post("", { ...hkd, supplierTotalAmount: "0.01", expenses: expenses("0.0100") }));
  await f.db.query("UPDATE ap_invoice_lines SET line_amount = '0.0010' WHERE invoice_id = ?", [legacy.id]);
  await f.db.query("UPDATE ap_invoices SET total_amount = 0, outstanding_amount = 0, supplier_total_amount = 0 WHERE id = ?", [legacy.id]);
  invalidExpense(await f.post(`/${legacy.id}/confirm`, { version: 1 }));
  const unchanged = ok(await f.read(legacy.id));
  assert.deepEqual([unchanged.status, unchanged.number, unchanged.version], ["DRAFT", null, 1]);
  ok(await f.post(`/${legacy.id}/update`, { version: 1, supplierTotalAmount: "0.01", expenses: expenses("0.01") }));
  assert.equal(ok(await f.post(`/${legacy.id}/confirm`, { version: 2 })).totalAmount, "0.0100");
});

integrationTest("AP restricts receipt price overrides while preserving PO amounts and mixed-term manual due dates", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const n30 = await f.receipt(party), n60 = await f.receipt(party, 60);
  const create = { goodsReceiptIds: [n30.id, n60.id], supplierInvoiceNumber: "MIXED-001", invoiceDate };
  denied(await f.post("", create), 409, "AP_DUE_DATE_REQUIRED");
  const receiptOverrides = [{ goodsReceiptLineId: n30.line, lineAmount: "60.01", reason: "Supplier price" }];
  const priced = { ...create, dueDate: "2026-12-30", receiptOverrides };
  denied(await f.post("", priced), 403, "AP_PRICE_OVERRIDE_FORBIDDEN");
  const draft = ok(await f.post("", priced, f.overrider));
  const detail = ok(await f.read(draft.id));
  assert.deepEqual([detail.paymentTermCode, detail.paymentTermName, detail.totalAmount], ["", "", "122.5100"]);
  assert.deepEqual([detail.lines[0].poLineAmount, detail.lines[0].lineAmount, detail.lines[0].invoiceUnitPrice],
    ["62.5000", "60.0100", "24.0040"]);
  denied(await f.post(`/${draft.id}/update`, { version: 1, receiptOverrides: [{ ...receiptOverrides[0], lineAmount: "60.02" }] }),
    403, "AP_PRICE_OVERRIDE_FORBIDDEN");
  denied(await f.post(`/${draft.id}/update`, { version: 1,
    receiptOverrides: [{ ...receiptOverrides[0], lineAmount: "62.5000", reason: "Restore PO amount" }] }),
    403, "AP_PRICE_OVERRIDE_FORBIDDEN");
  ok(await f.post(`/${draft.id}/update`, { version: 1, notes: "Matched PO and supplier amounts", receiptOverrides: [] }));
  assert.equal(ok(await f.read(draft.id)).lines[0].lineAmount, "60.0100");
  ok(await f.post(`/${draft.id}/update`, { version: 2,
    receiptOverrides: [{ ...receiptOverrides[0], lineAmount: "59.01", reason: "Corrected supplier price" }] }, f.overrider));
  ok(await f.post(`/${draft.id}/update`, { version: 3,
    receiptOverrides: [{ ...receiptOverrides[0], lineAmount: "62.5000", reason: "Restore PO amount" }] }, f.overrider));
  assert.deepEqual(ok(await f.read(draft.id)).lines.map((row) => [row.lineAmount, row.amountOverrideReason]), [["62.5000", ""], ["62.5000", ""]]);
  const [audit] = await f.db.query("SELECT actor_label, reason, detail FROM ap_audit_logs WHERE target_id = ? AND action = 'invoice.receipt_amount_changed' ORDER BY id", [draft.id]);
  assert.ok(audit.every((row) => row.actor_label.startsWith("ap_invoice_price_")));
  assert.deepEqual(audit.map((row) => {
    const entry = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail;
    return [entry.goodsReceiptLineId, entry.poLineAmount, entry.previousAmount, entry.lineAmount, row.reason];
  }), [
    [n30.line, "62.5000", "62.5000", "60.0100", "Supplier price"],
    [n30.line, "62.5000", "60.0100", "59.0100", "Corrected supplier price"],
    [n30.line, "62.5000", "59.0100", "62.5000", "Restore PO amount"]
  ]);
});

integrationTest("AP rejects future invoice dates before writing or issuing a number and allows cancelling legacy drafts", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const request = { supplierId: party.id, currencyCode: "HKD", supplierInvoiceNumber: "FUTURE", dueDate: "2099-01-31",
    supplierTotalAmount: "10.00", noPoReason: "Test services", expenses: [{ description: "Service", lineAmount: "10.00" }] };
  denied(await f.post("", { ...request, invoiceDate: "2099-01-01" }), 409, "AP_DATE_IN_FUTURE");
  const draft = ok(await f.post("", { ...request, invoiceDate }));
  await f.db.query("UPDATE ap_invoices SET invoice_date = '2099-01-01' WHERE id = ?", [draft.id]);
  denied(await f.post(`/${draft.id}/confirm`, { version: 1 }), 409, "AP_DATE_IN_FUTURE");
  assert.equal(ok(await f.read(draft.id)).number, null);
  ok(await f.post(`/${draft.id}/cancel`, { version: 1 }));
});

// B 標準財務補證使用隔離庫。保留原 fixture 與所有原案例。
integrationTest("AP-a replays draft creation and confirmation once and refuses changed or revoked confirmation", async () => {
  const f = await fixture(), party = await f.supplier(), receipt = await f.receipt(party);
  const actor = await f.person("replay", ["ap.view", "ap.invoice.mgmt", "ap.credit.mgmt", "ap.payment.mgmt"]);
  const create = { eventId: randomUUID(), goodsReceiptIds: [receipt.id], supplierInvoiceNumber: "REPLAY",
    invoiceDate, supplierTotalAmount: "62.50" };
  const draft = ok(await f.post("", create, actor.token));
  assert.equal(ok(await f.post("", create, actor.token)).id, draft.id);

  const confirm = { eventId: randomUUID(), version: draft.version };
  const doConfirm = (input) => f.post("/" + draft.id + "/confirm", input, actor.token);
  const issued = ok(await doConfirm(confirm));
  assert.match(issued.number, /^APV-\d{4}-\d{6}$/u);
  const replay = ok(await doConfirm(confirm));
  assert.deepEqual([replay.id, replay.number, replay.version], [issued.id, issued.number, issued.version]);
  denied(await doConfirm({ ...confirm, version: confirm.version + 1 }), 409);

  const secondReceipt = await f.receipt(party);
  const firstInvoice = ok(await f.post("", { goodsReceiptIds: [secondReceipt.id], supplierInvoiceNumber: "FIRST-AFTER-REVOKE",
    invoiceDate, supplierTotalAmount: "62.50" }, actor.token));
  const issuedDetail = ok(await f.read(issued.id));
  const firstCredit = ok(await f.request("/api/v1/ap-credit-notes", { eventId: randomUUID(), invoiceId: issued.id,
    creditDate: invoiceDate, reason: "Supplier correction", lines: [{ invoiceLineId: issuedDetail.lines[0].id, amount: "1.00" }] }, actor.token));
  const createPayment = async () => ok(await f.request("/api/v1/ap-payments", { eventId: randomUUID(), supplierId: party.id,
    currencyCode: "HKD", paymentDate: invoiceDate, paymentMethod: "CASH", amount: "1.00" }, actor.token));
  const firstPayment = await createPayment(), funding = await createPayment();
  const funded = ok(await f.request(`/api/v1/ap-payments/${funding.id}/confirm`, { eventId: randomUUID(), version: funding.version }, actor.token));
  const firstOperations = [
    [`/api/v1/ap-invoices/${firstInvoice.id}`, "/confirm", { version: firstInvoice.version }],
    [`/api/v1/ap-credit-notes/${firstCredit.id}`, "/confirm", { version: firstCredit.version }],
    [`/api/v1/ap-payments/${firstPayment.id}`, "/confirm", { version: firstPayment.version }],
    [`/api/v1/ap-payments/${funded.id}`, "/allocations", { version: funded.version, allocations: [{ invoiceId: issued.id, amount: "1.00" }] }]
  ];
  const before = await Promise.all(firstOperations.map(async ([path]) => ok(await f.request(path))));

  const admin = await f.person("replay_role_admin", ["role.mgmt"]);
  const revocation = f.services.require("tokenRevocation");
  const roleAdmin = new RoleAdminService({ database: f.db, tokenRevocation: revocation,
    logger: f.services.require("logging").logger, time: f.services.require("time") });
  const [assigned] = await f.db.query("SELECT p.id, p.name FROM permissions p JOIN role_permissions rp ON rp.permission_id = p.id WHERE rp.role_id = ?", [actor.roleId]);
  const view = assigned.find(({ name }) => name === "ap.view");
  const changed = await roleAdmin.assignPermissions({ actorId: admin.userId, claimedRoles: [admin.name], claimedPermissions: ["role.mgmt"],
    id: actor.roleId, permissionIds: [Number(view.id)], expectedPermissionIds: assigned.map(({ id }) => Number(id)),
    reason: "Revoke AP invoice permission" });
  assert.deepEqual(changed.permissions, ["ap.view"]);
  denied(await doConfirm(confirm), 401);

  const subject = String(actor.userId);
  const version = await revocation.currentVersion(subject);
  const restricted = await f.services.require("jwt").issue({ roles: [actor.name], permissions: ["ap.view"] },
    { subject, version, authTime: Math.floor(Date.now() / 1000) });
  denied(await f.post("/" + draft.id + "/confirm", confirm, restricted), 403);
  for (const [index, [path, action, fields]] of firstOperations.entries()) {
    const attempt = { ...fields, eventId: randomUUID() };
    denied(await f.request(path + action, attempt, actor.token), 401);
    denied(await f.request(path + action, attempt, restricted), 403);
    assert.deepEqual(ok(await f.request(path)), before[index]);
    const [[{ total }]] = await f.db.execute("SELECT COUNT(*) AS total FROM ap_operation_requests WHERE event_id = ?", [attempt.eventId]);
    assert.equal(Number(total), 0);
  }
  assert.deepEqual(ok(await f.read(issued.id)), issuedDetail);


  const [[counts]] = await f.db.query(
    "SELECT (SELECT COUNT(*) FROM ap_invoices WHERE supplier_id = ?) AS invoices, " +
    "(SELECT COUNT(*) FROM ap_operation_requests WHERE event_id IN (?, ?)) AS commands, " +
    "(SELECT COUNT(*) FROM ap_audit_logs WHERE target_id = ? AND action = 'invoice.confirmed' AND outcome = 'SUCCEEDED') AS confirmations",
    [party.id, create.eventId, confirm.eventId, draft.id]);
  assert.deepEqual([Number(counts.invoices), Number(counts.commands), Number(counts.confirmations)], [2, 2, 1]);
  const saved = ok(await f.read(draft.id));
  assert.deepEqual([saved.number, saved.version, saved.lines[0].goodsReceiptLineId], [issued.number, issued.version, receipt.line]);
});

integrationTest("AP-b keeps issued invoices and source lines unchanged when update or a foreign credit line is refused", async () => {
  const f = await fixture(), party = await f.supplier();
  const actor = await f.person("credit_guard", ["ap.view", "ap.credit.mgmt"]);
  async function issue(receipt, number) {
    const draft = ok(await f.post("", { goodsReceiptIds: [receipt.id], supplierInvoiceNumber: number, invoiceDate, supplierTotalAmount: "62.50" }));
    return ok(await f.post("/" + draft.id + "/confirm", { version: draft.version }));
  }

  const origin = await issue(await f.receipt(party), "B-ORIGIN");
  const other = await issue(await f.receipt(party), "B-OTHER");
  const before = ok(await f.read(origin.id)), foreign = ok(await f.read(other.id));
  const updateEvent = randomUUID(), creditEvent = randomUUID();
  denied(await f.post("/" + origin.id + "/update", { eventId: updateEvent, version: origin.version,
    supplierInvoiceNumber: "CHANGED", supplierTotalAmount: "1.00" }), 409, "AP_STATE_CONFLICT");
  const attempted = await f.request("/api/v1/ap-credit-notes", { eventId: creditEvent, invoiceId: origin.id,
    creditDate: invoiceDate, reason: "Incorrect source line", lines: [{ invoiceLineId: foreign.lines[0].id, amount: "0.01" }] }, actor.token);
  denied(attempted, 400, "AP_INPUT_INVALID");
  assert.equal(attempted.body.error.details.field, "lines.0.invoiceLineId");
  const absent = await f.request("/api/v1/ap-credit-notes", { eventId: randomUUID(), invoiceId: origin.id,
    creditDate: invoiceDate, reason: "Incorrect source line", lines: [{ invoiceLineId: Number.MAX_SAFE_INTEGER, amount: "0.01" }] }, actor.token);
  assert.deepEqual([absent.status, absent.body.error], [attempted.status, attempted.body.error]);
  const deletion = await f.request(`${base}/${origin.id}`, undefined, undefined, "DELETE");
  denied(deletion, 401, "Unauthorized Access");
  const [[{ total: deletionAudits }]] = await f.db.execute("SELECT COUNT(*) AS total FROM ap_audit_logs WHERE request_id = ?", [deletion.requestId]);
  assert.equal(Number(deletionAudits), 0);


  const [[counts]] = await f.db.query(
    "SELECT (SELECT COUNT(*) FROM ap_credit_notes WHERE invoice_id = ?) AS credits, " +
    "(SELECT COUNT(*) FROM ap_operation_requests WHERE event_id IN (?, ?)) AS commands, " +
    "(SELECT COUNT(*) FROM ap_audit_logs WHERE target_type = 'INVOICE' AND target_id = ? AND action = 'invoice.updated' AND outcome = 'SUCCEEDED') AS updates",
    [origin.id, updateEvent, creditEvent, origin.id]);
  assert.deepEqual([Number(counts.credits), Number(counts.commands), Number(counts.updates)], [0, 0, 0]);
  assert.deepEqual(ok(await f.read(origin.id)), before);
  assert.deepEqual(ok(await f.read(other.id)), foreign);
});

integrationTest("AP-c reconciles two receipts, a supplier credit and two cent allocations exactly", async () => {
  const f = await fixture(), party = await f.supplier();
  const first = await f.receipt(party), second = await f.receipt(party);
  const actor = await f.person("settlement", ["ap.view", "ap.credit.mgmt", "ap.payment.mgmt"]);
  const execute = async (path, input) => ok(await f.request("/api/v1/" + path, { eventId: randomUUID(), ...input }, actor.token));
  const draft = ok(await f.post("", { goodsReceiptIds: [first.id, second.id], supplierInvoiceNumber: "C-RECONCILE",
    invoiceDate, supplierTotalAmount: "125.00" }));
  const before = ok(await f.read(draft.id));
  const numbers = async () => (await f.db.query("SELECT * FROM ap_document_sequences ORDER BY document_type, business_year"))[0];
  const beforeNumbers = await numbers();
  const eventId = randomUUID();
  await f.db.query("CREATE TRIGGER test_ap_audit_failure BEFORE INSERT ON ap_audit_logs FOR EACH ROW " +
    "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic AP Audit write failure'");
  try {
    denied(await f.post("/" + draft.id + "/confirm", { eventId, version: draft.version }), 500);
    assert.deepEqual(ok(await f.read(draft.id)), before);
    assert.deepEqual(await numbers(), beforeNumbers);
    const [[attempt]] = await f.db.query("SELECT COUNT(*) AS count FROM ap_operation_requests WHERE event_id = ?", [eventId]);
    assert.equal(Number(attempt.count), 0);
  } finally {
    await f.db.query("DROP TRIGGER test_ap_audit_failure");
  }

  const invoice = ok(await f.post("/" + draft.id + "/confirm", { version: draft.version }));
  const original = ok(await f.read(invoice.id));
  assert.deepEqual(original.lines.map(({ goodsReceiptLineId, lineAmount }) => [goodsReceiptLineId, lineAmount]),
    [[first.line, "62.5000"], [second.line, "62.5000"]]);

  const credit = await execute("ap-credit-notes", { invoiceId: invoice.id, creditDate: invoiceDate, reason: "Supplier correction",
    lines: original.lines.map(({ id }) => ({ invoiceLineId: id, amount: "62.49" })) });
  const credited = await execute("ap-credit-notes/" + credit.id + "/confirm", { version: credit.version });
  assert.deepEqual([credited.appliedAmount, credited.availableAmount, ok(await f.read(invoice.id)).outstandingAmount],
    ["124.9800", "0.0000", "0.0200"]);

  const payment = await execute("ap-payments", { supplierId: party.id, currencyCode: "HKD", paymentDate: invoiceDate,
    paymentMethod: "CASH", amount: "0.02" });
  let current = await execute("ap-payments/" + payment.id + "/confirm", { version: payment.version });
  for (const remaining of ["0.0100", "0.0000"]) {
    current = await execute("ap-payments/" + payment.id + "/allocations", { version: current.version, allocations: [{ invoiceId: invoice.id, amount: "0.01" }] });
    assert.equal(current.availableAmount, remaining);
    assert.equal(ok(await f.read(invoice.id)).outstandingAmount, remaining);
  }

  const settled = ok(await f.read(invoice.id));
  assert.deepEqual([settled.totalAmount, settled.allocatedAmount, settled.outstandingAmount], ["125.0000", "125.0000", "0.0000"]);
  assert.deepEqual(settled.allocations.map(({ amount, status }) => [amount, status]), [["0.0100", "ACTIVE"], ["0.0100", "ACTIVE"]]);
  assert.deepEqual(settled.creditAllocations.map(({ amount, status }) => [amount, status]), [["124.9800", "ACTIVE"]]);
  const aging = ok(await f.request("/api/v1/ap-aging?supplierId=" + party.id + "&currencyCode=HKD"));
  assert.deepEqual(aging.items, []);

  const { token } = await f.person("without_ap_view", ["ap.invoice.mgmt"]);
  for (const [collection, id] of [["ap-invoices", invoice.id], ["ap-credit-notes", credit.id], ["ap-payments", payment.id]]) {
    const path = "/api/v1/" + collection + "/";
    const existing = await f.request(path + id, undefined, token);
    const missing = await f.request(path + Number.MAX_SAFE_INTEGER, undefined, token);
    assert.equal(existing.status, 403);
    assert.deepEqual([missing.status, missing.body.error], [existing.status, existing.body.error]);
  }
  assert.deepEqual(ok(await f.read(invoice.id)), settled);
});

integrationTest("AP shows duplicate invoice references only with view access and audits financial rejections", async () => {
  const f = await fixture(), party = await f.supplier();
  const writer = await f.person("conflict_no_view", ["ap.invoice.mgmt"]);
  const input = { supplierId: party.id, currencyCode: "HKD", invoiceDate, dueDate: "2026-12-24", supplierTotalAmount: "1.00",
    noPoReason: "Freight expense", expenses: [{ description: "Freight", lineAmount: "1.00" }] };
  const create = (number, token) => f.post("", { ...input, supplierInvoiceNumber: number }, token);
  const original = ok(await create("Duplicate-AP"));
  const other = ok(await create("Other-AP"));
  const duplicate = await create("  duplicate-ap  ");
  denied(duplicate, 409, "AP_DUPLICATE_SUPPLIER_INVOICE");
  assert.deepEqual(duplicate.body.error.details, { existingInvoice: { id: original.id, invoiceNumber: null, status: "DRAFT" } });

  const issued = ok(await f.post("/" + original.id + "/confirm", { version: original.version }));
  const update = (token) => f.post("/" + other.id + "/update", { version: other.version, supplierInvoiceNumber: "DUPLICATE-AP" }, token);
  const conflict = await update();
  denied(conflict, 409, "AP_DUPLICATE_SUPPLIER_INVOICE");
  assert.deepEqual(conflict.body.error.details, { existingInvoice: { id: issued.id, invoiceNumber: issued.number, status: "CONFIRMED" } });
  for (const hidden of [await create("DUPLICATE-AP", writer.token), await update(writer.token)]) {
    denied(hidden, 409, "AP_DUPLICATE_SUPPLIER_INVOICE");
    assert.equal(hidden.body.error.details, undefined);
  }
  const saved = ok(await f.read(other.id));
  assert.equal(saved.supplierInvoiceNumber, "Other-AP");
  const reviewer = await f.person("audit_read_only", ["ap.view"]);
  async function auditFor(result) {
    const [rows] = await f.db.execute(`SELECT actor_user_id, actor_label, action, outcome, target_type, target_id, supplier_id, detail, request_id
      FROM ap_audit_logs WHERE request_id = ? AND outcome = 'REJECTED'`, [result.requestId]);
    return rows;
  }
  async function verifyAudit(result, actor, action, type, id, eventId, code) {
    const rows = await auditFor(result);
    assert.deepEqual(rows.map(row => [Number(row.actor_user_id), row.actor_label, row.action, row.outcome,
      row.target_type, row.target_id === null ? null : Number(row.target_id), row.supplier_id,
      typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail, row.request_id]),
    [[actor.userId, actor.name, action, "REJECTED", type, id, null, { code, eventId }, result.requestId]]);
  }

  const families = [
    ["ap-invoices", "invoice", "INVOICE", ["", "/update", "/confirm", "/cancel", "/void"],
      ["created", "updated", "confirmed", "cancelled", "voided"]],
    ["ap-payments", "payment", "PAYMENT", ["", "/confirm", "/cancel", "/void", "/allocations", "/allocations/1/unapply"],
      ["created", "confirmed", "cancelled", "voided", "allocated", "unapplied"]],
    ["ap-credit-notes", "creditNote", "CREDIT_NOTE", ["", "/update", "/confirm", "/cancel", "/void", "/allocations", "/allocations/1/unapply"],
      ["created", "updated", "confirmed", "cancelled", "voided", "allocated", "unapplied"]],
    ["ap-supplier-refunds", "refund", "REFUND", ["", "/confirm", "/cancel", "/void"],
      ["created", "confirmed", "cancelled", "voided"]]
  ];
  for (const [family, action, type, suffixes, actions] of families) {
    for (const [index, suffix] of suffixes.entries()) {
      const id = suffix ? other.id : null;
      const path = "/api/v1/" + family + (suffix ? "/" + id + suffix : "");
      const eventId = randomUUID();
      const result = await f.request(path, { eventId, version: 1 }, reviewer.token);
      denied(result, 403, "Forbidden");
      await verifyAudit(result, reviewer, action + "." + actions[index], type, id, eventId, "AUTHORIZATION_DENIED");
    }
  }

  const financialWriter = await f.person("audit_finance_writer", ["ap.payment.mgmt", "ap.credit.mgmt", "ap.refund.mgmt"]);
  const missingId = Number.MAX_SAFE_INTEGER;
  for (const [family, action, type, code] of [
    ["ap-payments", "payment.confirmed", "PAYMENT", "AP_PAYMENT_NOT_FOUND"],
    ["ap-credit-notes", "creditNote.confirmed", "CREDIT_NOTE", "AP_CREDIT_NOT_FOUND"],
    ["ap-supplier-refunds", "refund.confirmed", "REFUND", "REFUND_NOT_FOUND"]
  ]) {
    const eventId = randomUUID();
    const result = await f.request(`/api/v1/${family}/${missingId}/confirm`, { eventId, version: 1 }, financialWriter.token);
    denied(result, 404, code);
    await verifyAudit(result, financialWriter, action, type, missingId, eventId, code);
  }

  const duplicateEvent = randomUUID();
  const confirmedUpdate = (token) => f.post("/" + issued.id + "/update", { eventId: duplicateEvent, version: issued.version,
    supplierInvoiceNumber: "DO NOT SAVE" }, token);
  const before = ok(await f.read(issued.id));
  const firstDenied = await confirmedUpdate(writer.token), retried = await confirmedUpdate(writer.token);
  for (const result of [firstDenied, retried]) {
    denied(result, 409, "AP_STATE_CONFLICT");
    await verifyAudit(result, writer, "invoice.updated", "INVOICE", issued.id, duplicateEvent, "AP_STATE_CONFLICT");
  }
  assert.notEqual(firstDenied.requestId, retried.requestId);

  // Make the signed permissions stale after route authorization could still accept them.
  await f.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [writer.roleId]);
  const eventId = randomUUID();
  const stale = await f.post("/" + other.id + "/confirm", { eventId, version: other.version }, writer.token);
  denied(stale, 403, "PERMISSION_STALE");
  await verifyAudit(stale, writer, "invoice.confirmed", "INVOICE", other.id, eventId, "PERMISSION_STALE");

  const idemEvent = randomUUID();
  ok(await f.post("", { ...input, supplierInvoiceNumber: "AUDIT-IDEMPOTENCY", eventId: idemEvent }));
  const idem = await f.post("", { ...input, supplierInvoiceNumber: "CHANGED-IDEMPOTENCY", eventId: idemEvent });
  denied(idem, 409, "IDEMPOTENCY_CONFLICT");
  const malformed = await f.post("/" + other.id + "/confirm", { version: "invalid" });
  denied(malformed, 400, "AP_INPUT_INVALID");
  const unauthenticated = await f.post("/" + other.id + "/confirm", { version: other.version }, "invalid");
  denied(unauthenticated, 401);
  for (const result of [idem, malformed, unauthenticated]) assert.deepEqual(await auditFor(result), []);

  await f.db.query(`CREATE TRIGGER trg_ap_test_reject_audit BEFORE INSERT ON ap_audit_logs
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic audit write error'`);
  try {
    const failure = await confirmedUpdate();
    denied(failure, 409, "AP_STATE_CONFLICT");
    assert.deepEqual(await auditFor(failure), []);
  } finally {
    await f.db.query("DROP TRIGGER trg_ap_test_reject_audit");
  }
  assert.deepEqual(ok(await f.read(other.id)), saved);
  assert.deepEqual(ok(await f.read(issued.id)), before);
});

integrationTest("AP-d admits only one concurrent normalized supplier number and reuses that number after void", async () => {
  const f = await fixture(), party = await f.supplier();
  const input = { supplierId: party.id, currencyCode: "HKD", invoiceDate, dueDate: "2026-12-24", supplierTotalAmount: "1.00",
    noPoReason: "Freight expense", expenses: [{ description: "Freight", lineAmount: "1.00" }] };
  const issueDraft = (supplierInvoiceNumber) => f.post("", { ...input, supplierInvoiceNumber });
  const results = await Promise.all([issueDraft(" Paper-Same "), issueDraft("PAPER-SAME")]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  denied(results.find(({ status }) => status === 409), 409, "AP_DUPLICATE_SUPPLIER_INVOICE");
  const winner = ok(results.find(({ status }) => status === 200));
  const issued = ok(await f.post("/" + winner.id + "/confirm", { version: winner.version }));
  const voided = ok(await f.post("/" + winner.id + "/void", { version: issued.version, reason: "Supplier corrected invoice" }));
  assert.equal(voided.number, issued.number);
  const replacement = ok(await issueDraft("paper-same"));
  assert.notEqual(replacement.id, winner.id);
  const reissued = ok(await f.post("/" + replacement.id + "/confirm", { version: replacement.version }));
  assert.notEqual(reissued.number, issued.number);
  const [[counts]] = await f.db.query("SELECT COUNT(*) AS invoices, SUM(status = 'CONFIRMED') AS active FROM ap_invoices WHERE supplier_id = ?",
    [party.id]);
  assert.deepEqual([Number(counts.invoices), Number(counts.active)], [2, 1]);
});

integrationTest("AP invoice and payment permissions do not grant each other's financial commands", async () => {
  const f = await fixture(), party = await f.supplier();
  const invoiceClerk = await f.person("invoice_clerk", ["ap.invoice.mgmt"]);
  const paymentClerk = await f.person("payment_clerk", ["ap.payment.mgmt"]);
  const invoiceEvent = randomUUID(), paymentEvent = randomUUID();
  const invoice = await f.post("", { eventId: invoiceEvent, supplierId: party.id, currencyCode: "HKD", supplierInvoiceNumber: "ROLE-SEPARATION",
    invoiceDate, dueDate: invoiceDate, noPoReason: "Synthetic expense", expenses: [{ description: "Freight", lineAmount: "1.00" }] }, paymentClerk.token);
  const payment = await f.request("/api/v1/ap-payments", { eventId: paymentEvent, supplierId: party.id, currencyCode: "HKD",
    paymentDate: invoiceDate, paymentMethod: "CASH", amount: "1.00" }, invoiceClerk.token);
  for (const result of [invoice, payment]) denied(result, 403, "Forbidden");
  const [[counts]] = await f.db.execute(`SELECT
    (SELECT COUNT(*) FROM ap_operation_requests WHERE event_id IN (?, ?)) AS commands,
    (SELECT COUNT(*) FROM ap_invoices WHERE supplier_id = ?) AS invoices,
    (SELECT COUNT(*) FROM ap_payments WHERE supplier_id = ?) AS payments`, [invoiceEvent, paymentEvent, party.id, party.id]);
  assert.deepEqual(Object.values(counts).map(Number), [0, 0, 0]);
});

integrationTest("AP SEC-008 rejects and audits the first update of a self-created draft loaded before permission revocation", async () => {
  const f = await fixture(), party = await f.supplier();
  const actor = await f.person("sec008", ["ap.view", "ap.invoice.mgmt"]);
  const draft = ok(await f.post("", { supplierId: party.id, currencyCode: "HKD", supplierInvoiceNumber: "SEC-008",
    invoiceDate, dueDate: "2026-11-30", noPoReason: "Service fee", expenses: [{ description: "Freight", lineAmount: "24.00" }] }, actor.token));
  const before = ok(await f.request(`${base}/${draft.id}`, undefined, actor.token));
  assert.ok(before.allowedActions.includes("update"));
  assert.deepEqual([before.status, before.version, before.number, before.allocatedAmount, before.outstandingAmount],
    ["DRAFT", 1, null, "0.0000", "24.0000"]);
  const sequences = async () => (await f.db.query(
    "SELECT business_year, next_value FROM ap_document_sequences WHERE document_type = 'INVOICE' ORDER BY business_year"))[0];
  const numbers = await sequences();

  // Keep the original session valid so the command must recheck the actor's permissions in MySQL.
  const [revoked] = await f.db.execute(`DELETE FROM role_permissions WHERE role_id = ?
    AND permission_id = (SELECT id FROM permissions WHERE name = 'ap.invoice.mgmt')`, [actor.roleId]);
  assert.equal(revoked.affectedRows, 1);
  const eventId = randomUUID();
  const result = await f.post(`/${draft.id}/update`, { eventId, version: before.version,
    supplierTotalAmount: "30.00", expenses: [{ description: "Freight", lineAmount: "30.00" }] }, actor.token);
  denied(result, 403, "PERMISSION_STALE");

  const [audit] = await f.db.execute(`SELECT actor_user_id, action, outcome, target_type, target_id, detail
    FROM ap_audit_logs WHERE request_id = ?`, [result.requestId]);
  assert.equal(audit.length, 1);
  const [row] = audit;
  assert.deepEqual([Number(row.actor_user_id), row.action, row.outcome, row.target_type, Number(row.target_id)],
    [actor.userId, "invoice.updated", "REJECTED", "INVOICE", draft.id]);
  assert.deepEqual(typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail, { code: "PERMISSION_STALE", eventId });
  const [commands] = await f.db.execute("SELECT id FROM ap_operation_requests WHERE event_id = ?", [eventId]);
  assert.equal(commands.length, 0);
  assert.deepEqual(ok(await f.read(draft.id)), before);
  assert.deepEqual(await sequences(), numbers);
});

integrationTest("AP follow-up serializes first writes, preserves the original invoice and rejects edits after void", async () => {
  const f = await fixture(), party = await f.supplier();
  const { id } = ok(await f.post("", { supplierId: party.id, currencyCode: "HKD", invoiceDate, dueDate: "2026-11-30",
    supplierInvoiceNumber: "follow-up", supplierTotalAmount: "12", notes: "original", noPoReason: "Service fee",
    expenses: [{ description: "Freight", lineAmount: "12" }] }));
  const save = (version, notes, token, eventId = randomUUID()) => f.post(`/${id}/followup`, { eventId, version, notes }, token);
  denied(await save(0, "draft"), 409, "AP_STATE_CONFLICT");
  ok(await f.post(`/${id}/confirm`, { version: 1 }));
  denied(await save(0, "viewer", f.viewer), 403);
  const before = ok(await f.read(id));
  const keys = [randomUUID(), randomUUID()];
  const writes = await Promise.all([save(0, "one", undefined, keys[0]), save(0, "two", f.overrider, keys[1])]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  denied(writes.find(r => r.status === 409), 409, "VERSION_CONFLICT");
  const { followup, ...after } = ok(await f.read(id));
  assert.equal(followup.notes, writes[0].status === 200 ? "one" : "two");
  assert.equal(followup.version, 1);
  const winner = writes.findIndex(r => r.status === 200);
  denied(await save(0, followup.notes, winner === 0 ? f.overrider : undefined, keys[winner]), 409);
  assert.deepEqual({ ...after, followup: before.followup }, before);
  ok(await f.post(`/${id}/void`, { version: before.version, reason: "synthetic void" }));
  denied(await save(1, "changed"), 409, "AP_STATE_CONFLICT");
  assert.deepEqual(ok(await f.read(id)).followup, followup);
});
