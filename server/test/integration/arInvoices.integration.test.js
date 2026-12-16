/**
 * 開票與應收首期：發票的確認、取消、作廢、列表、詳情及權限，經真 HTTP、真 JWT 及真 MySQL（SCOPE §1、§4）。
 *
 * 確認案例以隔離庫的兩張真實出貨經 HTTP 建立草稿；空來源及其他查詢、權限案例按需以 SQL 建立發票。
 * Fixture 見 ../ar/arHttpFixture.js；防重開票及金額分攤另見 arInvoiceFromShipments.integration.test.js。
 * 每案 1 次，無並發。沒有容量或效能斷言。
 */
import { hashPassword } from "../../src/modules/user/passwordHash.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { nextDocumentNumber } from "../../src/modules/ar/arCommand.js";
import { changeAssignments } from "../../src/modules/authorization/changeAssignments.js";
import { CustomerBankCrypto } from "../../src/modules/customer/CustomerBankCrypto.js";
import { arHttpFixture as fixture, arHttpShipmentFixture, failure } from "../ar/arHttpFixture.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const REASON = "發票作廢測試原因";

integrationTest("發票確認取年度流水號；取消只限草稿；作廢須原因而且須先解除全部核銷，作廢後號碼保留並離開帳齡表", async (t) => {
  const f = await arHttpShipmentFixture(t, { includeSecond: true }), { party } = f;
  const read = async (id, token = f.biller.token) => f.ok(await f.send(`/api/v1/ar-invoices/${id}`, { token }));
  const create = async (id) => f.ok(await f.invoicePost("", { shipmentIds: [id], dueDate: f.day(30) })).id;
  const first = await create(f.shipmentIds[0]), second = await create(f.shipmentIds[1]);
  assert.deepEqual([(await read(first)).allowedActions, (await read(first)).number], [["confirm", "cancel", "editNotes"], null]);

  const confirmed = f.ok(await f.invoicePost(`/${first}/confirm`, { version: 1 })), next = f.ok(await f.invoicePost(`/${second}/confirm`, { version: 1 }));
  assert.match(confirmed.number, new RegExp(`^INV-${f.today.slice(0, 4)}-\\d{6}$`, "u"));
  assert.ok(Number(next.number.slice(-6)) > Number(confirmed.number.slice(-6))); // 流水號全庫共用，只斷言嚴格遞增。
  assert.deepEqual([confirmed.status, confirmed.version, confirmed.replayed], ["CONFIRMED", 2, false]);
  let detail = await read(first);
  assert.deepEqual([detail.number, detail.status, detail.confirmedByLabel, detail.totalAmount, detail.outstandingAmount, detail.allowedActions, detail.lines.map(({ shipmentId }) => shipmentId), detail.allocations],
    [confirmed.number, "CONFIRMED", f.biller.username, "120.0000", "120.0000", ["void"], [f.shipmentIds[0]], []]);
  assert.equal(typeof detail.confirmedAt, "number");
  const officialFacts = ({ number, customerId, customerName, currencyCode, invoiceDate, dueDate, paymentTermCode, paymentTermName, totalAmount, lines }) =>
    ({ number, customerId, customerName, currencyCode, invoiceDate, dueDate, paymentTermCode, paymentTermName, totalAmount, lines });
  const beforeVoid = officialFacts(detail);

  const stale = await f.invoicePost(`/${first}/confirm`, { version: 1 });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.details], [409, "VERSION_CONFLICT", { currentVersion: 2 }]);
  assert.deepEqual(failure(await f.invoicePost(`/${first}/confirm`, { version: 2 })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual(failure(await f.invoicePost(`/${first}/cancel`, { version: 2 })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual(failure(await f.invoicePost("/999999999999/confirm", { version: 1 })).slice(0, 2), [404, "AR_INVOICE_NOT_FOUND"]);
  assert.deepEqual(failure(await f.send("/api/v1/ar-invoices/999999999999", { token: f.biller.token })).slice(0, 2), [404, "AR_INVOICE_NOT_FOUND"]);

  // 有核銷的發票不可作廢；詳情列出核銷及其收款。
  const rcpt = await f.receipt(party, "50.00", { currencyCode: f.currencyCode });
  const { allocationIds: [allocation] } = f.ok(await f.post(`/${rcpt.id}/allocations`, { version: 2, allocations: [{ invoiceId: first, amount: "50.00" }] }));
  assert.deepEqual(failure(await f.invoicePost(`/${first}/void`, { version: 3, reason: REASON })).slice(0, 2), [409, "AR_INVOICE_HAS_ALLOCATIONS"]);
  detail = await read(first);
  assert.deepEqual([detail.version, detail.allocatedAmount, detail.outstandingAmount, detail.allowedActions], [3, "50.0000", "70.0000", []]);
  assert.deepEqual(detail.allocations.map((row) => [row.id, row.receiptId, row.receiptNumber, row.receiptDate, row.amount, row.status]),
    [[allocation, rcpt.id, rcpt.number, f.today, "50.0000", "ACTIVE"]]);

  const invoiceListRow = async () => {
    const result = f.ok(await f.send("/api/v1/ar-invoices?customerId=" + party.id, { token: f.viewer.token }));
    return result.items.find(({ id }) => id === first);
  };
  const appliedSummary = await invoiceListRow();
  assert.deepEqual([appliedSummary.receiptAllocatedAmount, appliedSummary.creditAllocatedAmount, appliedSummary.outstandingAmount],
    ["50.0000", "0.0000", "70.0000"]);
  f.ok(await f.post(`/${rcpt.id}/allocations/${allocation}/unapply`, { version: 3 }));
  assert.equal((await invoiceListRow()).receiptAllocatedAmount, "0.0000");
  assert.deepEqual(failure(await f.invoicePost(`/${first}/void`, { version: 4 })), [400, "AR_INPUT_INVALID", "reason"]);
  assert.deepEqual(failure(await f.invoicePost(`/${second}/void`, { version: 1, reason: REASON })).slice(0, 2), [409, "VERSION_CONFLICT"]);
  const voided = f.ok(await f.invoicePost(`/${first}/void`, { version: 4, reason: REASON }));
  assert.deepEqual([voided.status, voided.version, voided.number], ["VOID", 5, confirmed.number]);
  detail = await read(first);
  assert.deepEqual([detail.status, detail.voidReason, detail.voidedByLabel, detail.allowedActions, detail.allocations.map((row) => row.status)], ["VOID", REASON, f.biller.username, [], ["UNAPPLIED"]]);
  assert.equal(typeof detail.voidedAt, "number");
  assert.deepEqual(officialFacts(detail), beforeVoid);
  assert.deepEqual(failure(await f.invoicePost(`/${first}/void`, { version: 5, reason: REASON })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual(failure(await f.post(`/${rcpt.id}/allocations`, { version: 4, allocations: [{ invoiceId: first, amount: "1.00" }] })), [409, "AR_STATE_CONFLICT", "allocations.0"]);
  // 帳齡表只剩另一張已確認的發票。
  const aging = f.ok(await f.send(`/api/v1/ar-aging?customerId=${party.id}`, { token: f.viewer.token }));
  assert.deepEqual(aging.items.map((row) => [row.invoiceCount, row.total]), [[1, "80.0000"]]);

  // 草稿可取消；取消後不可確認，草稿亦不可作廢。
  const third = await f.invoice(party, "10.0000", { status: "DRAFT" }), fourth = await f.invoice(party, "10.0000", { status: "DRAFT" });
  assert.deepEqual(failure(await f.invoicePost(`/${third}/void`, { version: 1, reason: REASON })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  const cancelled = f.ok(await f.invoicePost(`/${third}/cancel`, { version: 1 }));
  assert.deepEqual([cancelled.status, cancelled.version, cancelled.number], ["CANCELLED", 2, null]);
  assert.deepEqual(failure(await f.invoicePost(`/${third}/confirm`, { version: 2 })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual([(await read(third)).allowedActions, (await read(fourth, f.viewer.token)).allowedActions], [[], []]);

  assert.deepEqual(failure(await f.invoicePost(`/${fourth}/confirm`, { version: 1 })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  const withoutSource = await read(fourth);
  assert.deepEqual([withoutSource.status, withoutSource.version, withoutSource.number], ["DRAFT", 1, null]);
  assert.equal(f.ok(await f.invoicePost(`/${fourth}/cancel`, { version: 1 })).status, "CANCELLED");

  const [audit] = await f.db.query("SELECT action, target_type, target_label, reason FROM ar_audit_logs WHERE customer_id = ? AND target_type = 'INVOICE' ORDER BY id", [party.id]);
  assert.deepEqual(audit.map((row) => [row.action, row.target_label, row.reason]), [["invoice.created", "", ""], ["invoice.created", "", ""], ["invoice.confirmed", confirmed.number, ""], ["invoice.confirmed", next.number, ""],
    ["invoice.voided", confirmed.number, REASON], ["invoice.cancelled", "", ""], ["invoice.cancelled", "", ""]]);
});

integrationTest("AR FR-052 confirmation rejects a missing or mismatched shipment line claim before numbering", async (t) => {
  const f = await arHttpShipmentFixture(t, { includeSecond: true });
  const draft = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) }));
  const confirm = (eventId) => f.invoicePost(`/${draft.id}/confirm`, { version: draft.version }, f.biller.token, eventId);
  const counters = async () => (await f.db.query("SELECT * FROM ar_document_sequences WHERE document_type = 'INVOICE' ORDER BY business_year"))[0];
  const before = await counters();
  const [[line]] = await f.db.query("SELECT id, shipment_line_id FROM ar_invoice_lines WHERE invoice_id = ? AND line_no = 2", [draft.id]);
  for (const claim of [null, "18446744073709551615"]) {
    await f.db.query("UPDATE ar_invoice_lines SET active_shipment_line_id = ? WHERE id = ?", [claim, line.id]);
    assert.deepEqual(failure(await confirm()).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
    const [[row]] = await f.db.query("SELECT status, version, invoice_number FROM ar_invoices WHERE id = ?", [draft.id]);
    assert.deepEqual([row.status, row.version, row.invoice_number], ["DRAFT", draft.version, null]);
    assert.deepEqual(await counters(), before);
  }
  await f.db.query("UPDATE ar_invoice_lines SET active_shipment_line_id = shipment_line_id WHERE id = ?", [line.id]);
  const eventId = randomUUID(), issued = f.ok(await confirm(eventId));
  assert.equal(issued.status, "CONFIRMED");
  assert.equal(f.ok(await confirm(eventId)).number, issued.number);
});

integrationTest("AR FR-052 FR-056 FR-058 invoice confirmation checks ownership, preserves draft pricing and due date, and freezes snapshots through void", async (t) => {
  const f = await arHttpShipmentFixture(t, { includeSecond: true });
  const draft = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30), notes: "Synthetic snapshot" }));
  const path = `/${draft.id}`;
  const stored = async () => {
    const [[header]] = await f.db.query("SELECT * FROM ar_invoices WHERE id = ?", [draft.id]);
    const [lines] = await f.db.query("SELECT * FROM ar_invoice_lines WHERE invoice_id = ? ORDER BY line_no", [draft.id]);
    return { header, lines };
  };
  const original = await stored(), otherCustomer = await f.customer();
  const orderId = original.lines[0].sales_order_id;
  const confirm = () => f.invoicePost(path + "/confirm", { version: draft.version });
  await f.db.query("UPDATE sales_orders SET customer_id = ? WHERE id = ?", [otherCustomer.id, orderId]);
  assert.deepEqual(failure(await confirm()).slice(0, 2), [409, "FULFILLMENT_SOURCE_CONFLICT"]);
  assert.equal(original.header.invoice_number, null);
  assert.deepEqual(await stored(), original);
  await f.db.query("UPDATE sales_orders SET customer_id = ? WHERE id = ?", [f.party.id, orderId]);
  // Isolated source drift, not a supported edit to a shipped order.
  const [priceChange] = await f.db.query("UPDATE sales_order_lines SET unit_selling_price = 41, line_amount = 205 WHERE id = ?", [original.lines[0].sales_order_line_id]);
  assert.equal(priceChange.changedRows, 1);
  await f.db.query("UPDATE ar_invoices SET due_date = ? WHERE id = ?", [f.day(31), draft.id]);
  const pending = await stored();
  assert.notDeepEqual(pending.header.due_date, original.header.due_date);
  const issued = f.ok(await confirm());
  const before = await stored();
  assert.equal(before.header.status, "CONFIRMED");
  assert.equal(before.lines[0].unit_price_snapshot, "40.0000");
  assert.deepEqual(before.header.due_date, pending.header.due_date);
  assert.deepEqual(before.lines, original.lines);
  assert.ok(before.header.billing_address_snapshot);
  assert.equal(before.lines.length, 2);
  for (const line of before.lines) assert.equal(line.active_shipment_line_id, line.shipment_line_id);
  const edits = {
    number: "INV-1999-000001", customerId: otherCustomer.id, currencyCode: f.other,
    invoiceDate: f.day(-1), dueDate: f.day(32), notes: "Changed", totalAmount: "1.00",
    shipmentIds: [f.shipmentIds[1]], lines: [], quantity: "1", unitPrice: "1.00", lineAmount: "1.00",
    paymentTermCode: "COD", billingAddress: "Changed", status: "DRAFT"
  };
  for (const [field, value] of Object.entries(edits)) {
    const response = await f.invoicePost(path + "/update", { version: issued.version, [field]: value });
    assert.equal(response.status, 401, field);
    const voidEdit = await f.invoicePost(path + "/void", { version: issued.version, reason: REASON, [field]: value });
    assert.deepEqual(failure(voidEdit), [400, "AR_INPUT_INVALID", "body"], field);
    assert.deepEqual(await stored(), before, field);
  }
  f.ok(await f.invoicePost(path + "/void", { version: issued.version, reason: REASON }));
  const after = await stored();
  assert.ok(after.header.voided_at);
  assert.deepEqual(after.header, { ...before.header, status: "VOID", version: issued.version + 1, void_reason: REASON,
    voided_by: f.biller.id, voided_by_label: f.biller.username, voided_at: after.header.voided_at, updated_at: after.header.updated_at });
  assert.deepEqual(after.lines, before.lines.map((line) => ({ ...line, active_shipment_line_id: null })));
});

integrationTest("發票列表：新到舊、分頁、狀態、客戶、幣別、日期、只列未收及前綴搜尋；已開票出貨查詢及建立草稿的輸入驗證", async () => {
  const f = await fixture(), party = await f.customer();
  const open = await f.invoice(party, "300.0000", { dueOffset: -40 }), paid = await f.invoice(party, "70.0000", { allocated: "70.0000" });
  const draft = await f.invoice(party, "15.0000", { status: "DRAFT", dueOffset: 5 }), foreign = await f.invoice(party, "9.0000", { currency: f.other });
  const list = async (query) => f.ok(await f.send(`/api/v1/ar-invoices?customerId=${party.id}${query}`, { token: f.viewer.token }));

  const all = await list("");
  assert.deepEqual([all.total, all.page, all.pageSize, all.items.map((row) => row.id)], [4, 1, 20, [foreign, draft, paid, open]]);
  const row = all.items.at(-1);
  assert.deepEqual([row.status, row.customerCode, row.customerName, row.currencyCode, row.currencyDecimalPlaces, row.dueDate, row.totalAmount, row.allocatedAmount, row.outstandingAmount, row.allowedActions],
    ["CONFIRMED", party.code, party.name, "HKD", 2, f.day(-40), "300.0000", "0.0000", "300.0000", []]);
  assert.match(row.number, /^T/u);
  assert.deepEqual((await list("&pageSize=2&page=2")).items.map((item) => item.id), [paid, open]);
  assert.deepEqual((await list("&status=DRAFT")).items.map((item) => [item.id, item.number]), [[draft, null]]);
  assert.deepEqual((await list(`&currencyCode=${f.other}`)).items.map((item) => item.id), [foreign]);
  // 核銷時選取用：只列已確認而且仍有未收額的發票。
  assert.deepEqual((await list("&outstandingOnly=true&currencyCode=HKD")).items.map((item) => item.id), [open]);
  assert.deepEqual((await list("&outstandingOnly=false&currencyCode=HKD")).total, 3);
  assert.deepEqual((await list(`&invoiceDateFrom=${f.day(-41)}&invoiceDateTo=${f.day(-41)}`)).items.map((item) => item.id), [open]);
  const due = f.day(-40);
  const dueRows = (await list("&dueDateFrom=" + due + "&dueDateTo=" + due)).items;
  assert.deepEqual(dueRows.map(({ id, overdueDays }) => [id, overdueDays]), [[open, 40]]);
  assert.deepEqual([dueRows[0].receiptAllocatedAmount, dueRows[0].creditAllocatedAmount], ["0.0000", "0.0000"]);
  assert.equal(all.items.find(({ id }) => id === paid).overdueDays, null);
  assert.equal(all.items.find(({ id }) => id === draft).overdueDays, null);
  assert.equal(all.items.find(({ id }) => id === foreign).overdueDays, 0);
  const invalidDueFilter = await f.send("/api/v1/ar-invoices?dueDateTo=2026-02-30", { token: f.viewer.token });
  assert.deepEqual(failure(invalidDueFilter).slice(0, 2), [400, "AR_INPUT_INVALID"]);
  assert.deepEqual((await list(`&q=${row.number}`)).items.map((item) => item.id), [open]);
  assert.deepEqual((await list(`&q=${party.code}`)).total, 4);
  assert.equal((await list("&q=%25")).total, 0);
  assert.equal((await f.send("/api/v1/ar-invoices?status=PAID", { token: f.viewer.token })).status, 400);
  assert.deepEqual(failure(await f.send("/api/v1/ar-invoices?invoiceDateTo=2026-02-30", { token: f.viewer.token })).slice(0, 2), [400, "AR_INPUT_INVALID"]);
  // 有發票管理權限的人在列表見到可做的動作。
  assert.deepEqual((await f.ok(await f.send(`/api/v1/ar-invoices?customerId=${party.id}&currencyCode=HKD`, { token: f.biller.token }))).items.map((item) => item.allowedActions),
    [["confirm", "cancel"], [], ["void"]]);

  // 已開票出貨查詢：沒有發票的出貨不在結果內；格式不對的參數被拒絕。
  assert.deepEqual(f.ok(await f.send("/api/v1/ar-invoiced-shipments?shipmentIds=999999999991,999999999992", { token: f.viewer.token })), { items: [] });
  for (const query of ["", "?shipmentIds=", "?shipmentIds=1,,2", "?shipmentIds=abc", "?shipmentIds=0"]) {
    assert.equal((await f.send(`/api/v1/ar-invoiced-shipments${query}`, { token: f.viewer.token })).status, 400, query);
  }

  // 建立草稿：輸入不合規在讀取出貨前被拒絕；不存在的出貨由 Fulfillment 的 reader 整個拒絕，不留下發票或操作記錄。
  const written = () => f.count("ar_invoices WHERE created_by = ?", [f.biller.id]); // SQL fixture 的發票沒有 created_by。
  assert.equal(await written(), 0);
  const create = (fields, eventId = randomUUID()) => f.invoicePost("", fields, f.biller.token, eventId);
  assert.deepEqual(failure(await create({ shipmentIds: [] })), [400, "AR_INPUT_INVALID", "shipmentIds"]);
  assert.deepEqual(failure(await create({ shipmentIds: [1, 1] })), [400, "AR_INPUT_INVALID", "shipmentIds"]);
  assert.deepEqual(failure(await create({ shipmentIds: ["1"] })), [400, "AR_INPUT_INVALID", "shipmentIds.0"]);
  assert.deepEqual(failure(await create({ shipmentIds: Array.from({ length: 21 }, (_, index) => index + 1) })), [400, "AR_INPUT_INVALID", "shipmentIds"]);
  assert.deepEqual(failure(await create({ shipmentIds: [1], dueDate: "2026-02-30" })), [400, "AR_INPUT_INVALID", "dueDate"]);
  assert.deepEqual(failure(await create({ shipmentIds: [1], dueDateReason: "短" })), [400, "AR_INPUT_INVALID", "dueDateReason"]);
  assert.deepEqual(failure(await create({ shipmentIds: [1], totalAmount: "1.00" })), [400, "AR_INPUT_INVALID", "body"]);
  assert.deepEqual(failure(await f.send("/api/v1/ar-invoices", { token: f.biller.token, body: { eventId: randomUUID(), shipmentIds: [1] }, key: randomUUID() })), [400, "AR_INPUT_INVALID", "eventId"]);
  const missing = randomUUID(), unknown = await create({ shipmentIds: [999999999991], dueDate: f.day(30) }, missing);
  assert.equal(unknown.status, 409, JSON.stringify(unknown.body));
  assert.equal(await written(), 0);
  assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [missing]), 0);
});

integrationTest("權限：發票命令要 ar.invoice.mgmt，查看要 ar.view，兩者互不繼承，收款權限不能操作發票；未登入一律 401", async (t) => {
  const f = await arHttpShipmentFixture(t), { party } = f;
  const draft = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) })).id;
  const confirmed = await f.invoice(party, "10.0000");
  const commands = [["", { shipmentIds: [1], dueDate: f.day(30) }], [`/${draft}/confirm`, { version: 1 }], [`/${draft}/cancel`, { version: 1 }], [`/${confirmed}/void`, { version: 1, reason: REASON }]];
  for (const [path, fields] of commands) {
    assert.equal((await f.invoicePost(path, fields, f.viewer.token)).status, 403, path);
    assert.equal((await f.invoicePost(path, fields, f.clerk.token)).status, 403, path);
    assert.equal((await f.invoicePost(path, fields, null)).status, 401, path);
  }
  for (const path of ["/api/v1/ar-invoices", `/api/v1/ar-invoices/${draft}`, "/api/v1/ar-invoiced-shipments?shipmentIds=1"]) {
    assert.equal((await f.send(path, { token: f.viewer.token })).status, 200, path);
    assert.equal((await f.send(path, { token: f.clerk.token })).status, 200, path);
    assert.equal((await f.send(path, { token: f.outsider.token })).status, 403, path);
    assert.equal((await f.send(path)).status, 401, path);
  }
  assert.deepEqual([(await f.invoiceRow(draft)).status, (await f.invoiceRow(confirmed)).status], ["DRAFT", "CONFIRMED"]);
  // 只有 ar.invoice.mgmt（沒有 ar.view）的人可以做命令，但不能讀。
  const done = f.ok(await f.invoicePost(`/${draft}/confirm`, { version: 1 }, f.outsider.token));
  assert.deepEqual([done.status, done.version], ["CONFIRMED", 2]);
});

integrationTest("AR-a preserves shipment drafts, confirmed receipts and formal audit history against edits", async (t) => {
  const f = await arHttpShipmentFixture(t, { includeForeignCurrency: true, includeForeignCustomer: true });
  const [first] = f.shipmentIds;
  const second = f.foreignShipmentId;
  const dueDate = f.day(30);
  const create = (fields) => f.invoicePost("", { shipmentIds: [first], dueDate, ...fields });
  for (const fields of [
    { customerId: f.party.id }, { currencyCode: "HKD" }, { quantity: "1" }, { skuId: 1 }, { salesUomCode: "BOX" },
    { lines: [{ shipmentId: first, quantity: "1" }] }
  ]) {
    assert.deepEqual(failure(await create(fields)).slice(0, 2), [400, "AR_INPUT_INVALID"]);
  }
  assert.deepEqual(failure(await create({ shipmentIds: [first, second] })).slice(0, 2), [409, "FULFILLMENT_SOURCE_CONFLICT"]);
  assert.equal(await f.count("ar_invoices"), 0);
  assert.equal(await f.count("ar_invoice_lines"), 0);
  // FR-016: both sources have the same currency, but their customers differ.
  assert.deepEqual(failure(await create({ shipmentIds: [first, f.foreignCustomerShipmentId] })).slice(0, 2),
    [409, "FULFILLMENT_SOURCE_CONFLICT"]);
  assert.deepEqual([await f.count("ar_invoices"), await f.count("ar_invoice_lines")], [0, 0]);

  // For the two orders from the same customer, give each a distinct term under one currency.
  const setCurrency = (currency) => f.db.query(
    "UPDATE sales_orders SET currency_code = ? WHERE id = (SELECT sales_order_id FROM shipments WHERE id = ?)", [currency, second]
  );
  await setCurrency(f.currencyCode);
  for (const [shipmentId, days] of [[first, 15], [second, 30]]) {
    const term = `N${days}`;
    const now = Date.now();
    const [inserted] = await f.db.query("INSERT INTO payment_terms SET ?", [{
      code: term, code_key: term.toLowerCase(), name: `Net ${days}`, calculation_type: "NET_DAYS",
      due_days: days, status: "ACTIVE", version: 1, created_at: now, updated_at: now
    }]);
    await f.db.query(`UPDATE sales_orders SET payment_term_id = ?, payment_term_code_snapshot = ?, payment_term_name_snapshot = ?
      WHERE id = (SELECT sales_order_id FROM shipments WHERE id = ?)`, [inserted.insertId, term, `Net ${days}`, shipmentId]);
  }
  assert.deepEqual(failure(await create({ shipmentIds: [first, second], dueDate: undefined })).slice(0, 2), [409, "AR_DUE_DATE_REQUIRED"]);
  assert.deepEqual([await f.count("ar_invoices"), await f.count("ar_invoice_lines")], [0, 0]);
  const combined = f.ok(await create({ shipmentIds: [first, second] }));
  const mixed = f.ok(await f.send(`/api/v1/ar-invoices/${combined.id}`, { token: f.biller.token }));
  assert.deepEqual([mixed.customerId, mixed.dueDate, mixed.dueDateOverridden, mixed.paymentTermCode, mixed.lines.map(({ shipmentId }) => shipmentId)],
    [f.party.id, dueDate, false, "", [first, second]]);
  f.ok(await f.invoicePost(`/${combined.id}/cancel`, { version: combined.version }));
  await f.db.query(
    "UPDATE sales_orders SET payment_term_id = NULL, payment_term_code_snapshot = '', payment_term_name_snapshot = '' WHERE id IN (SELECT sales_order_id FROM shipments WHERE id IN (?, ?))",
    [first, second]
  );
  await setCurrency(f.foreignCurrencyCode);

  const other = f.ok(await create({ shipmentIds: [second] }));
  const foreign = f.ok(await f.send("/api/v1/ar-invoices/" + other.id, { token: f.biller.token }));
  assert.deepEqual([foreign.customerId, foreign.currencyCode], [f.party.id, f.foreignCurrencyCode]);

  const draft = f.ok(await create({}));
  const readInvoice = async () => f.ok(await f.send("/api/v1/ar-invoices/" + draft.id, { token: f.biller.token }));
  const before = await readInvoice();
  assert.deepEqual(before.allowedActions, ["confirm", "cancel", "editNotes"]);
  assert.equal(before.currencyCode, f.currencyCode);
  assert.notEqual(before.currencyCode, foreign.currencyCode);
  assert.deepEqual(before.lines.map(({ shipmentId, quantity }) => [shipmentId, quantity]), [[first, "3"]]);
  assert.equal((await f.invoicePost("/" + draft.id + "/update", { version: draft.version, shipmentIds: [second], quantity: "1", customerId: f.party.id })).status, 401);
  assert.deepEqual(await readInvoice(), before);

  const issued = f.ok(await f.invoicePost(`/${draft.id}/confirm`, { version: draft.version }));
  const { bankEncryption, bankLookup } = f.application.services.config.customer;
  const bankCrypto = new CustomerBankCrypto({ encryption: bankEncryption, lookup: bankLookup });
  const accountNumber = "TESTACCOUNT92456815", bankName = "Synthetic AR bank " + randomUUID();
  const cryptoContext = bankCrypto.newCryptoContext();
  const encrypted = bankCrypto.encrypt({ customerId: f.party.id, cryptoContext, accountNumber });
  const blind = bankCrypto.blindIndex({ accountNumber });
  const now = Date.now();
  await f.db.query("INSERT INTO customer_bank_accounts SET ?", [{
    customer_id: f.party.id, crypto_context: cryptoContext, account_holder_name: bankName, bank_name: bankName,
    account_ciphertext: encrypted.ciphertext, account_iv: encrypted.iv, account_auth_tag: encrypted.authTag,
    encryption_key_id: encrypted.encryptionKeyId, account_blind_index: blind.index, blind_index_key_id: blind.keyId,
    last_four: encrypted.lastFour, account_length: encrypted.accountLength, created_at: now, updated_at: now
  }]);
  const receipt = await f.receipt(f.party, "10.00", { currencyCode: f.currencyCode });
  const receiptBefore = await f.read(receipt.id);
  assert.deepEqual(receiptBefore.allowedActions, ["allocate", "void"]);
  assert.equal((await f.post("/" + receipt.id + "/update", { version: receipt.version, customerId: f.party.id, currencyCode: "HKD",
    amount: "1.00", receiptDate: f.day(-1), paymentMethod: "CASH", reference: "changed" })).status, 401);
  assert.deepEqual(await f.read(receipt.id), receiptBefore);

  const allocated = f.ok(await f.post(`/${receipt.id}/allocations`, { version: receipt.version, allocations: [{ invoiceId: draft.id, amount: "10.00" }] }));
  const allocation = allocated.allocationIds[0];
  f.ok(await f.post(`/${receipt.id}/allocations/${allocation}/unapply`, { version: allocated.version }));
  const formalInvoice = await readInvoice(), formalReceipt = await f.read(receipt.id);
  assert.equal(formalInvoice.status, "CONFIRMED");
  assert.equal(formalInvoice.number, issued.number);
  assert.deepEqual(formalReceipt.allocations.map(({ id, status }) => [id, status]), [[allocation, "UNAPPLIED"]]);
  const targetPaths = [
    [`/api/v1/ar-invoices/${draft.id}`, f.biller.token],
    [`/api/v1/ar-receipts/${receipt.id}/allocations/${allocation}`, f.clerk.token]
  ];
  for (const [path, token] of targetPaths) {
    assert.equal((await f.send(path, { token, method: "DELETE" })).status, 401);
    assert.equal((await f.send(path + "/update", { token, body: { eventId: randomUUID(), notes: "Do not write" } })).status, 401);
  }
  assert.deepEqual(await readInvoice(), formalInvoice);
  assert.deepEqual(await f.read(receipt.id), formalReceipt);
  const [financialAudit] = await f.db.execute("SELECT detail FROM ar_audit_logs WHERE customer_id = ? ORDER BY id", [f.party.id]);
  const lists = [];
  for (const collection of ["ar-invoices", "ar-receipts", "ar-credit-notes"]) {
    lists.push(f.ok(await f.send("/api/v1/" + collection + "?customerId=" + f.party.id, { token: f.viewer.token })));
  }
  const missing = await f.send("/api/v1/ar-invoices/" + Number.MAX_SAFE_INTEGER, { token: f.viewer.token });
  assert.deepEqual(failure(missing).slice(0, 2), [404, "AR_INVOICE_NOT_FOUND"]);
  const projections = JSON.stringify({ invoice: formalInvoice, receipt: formalReceipt, audit: financialAudit, lists, error: missing.body });
  for (const privateData of [accountNumber, bankName]) assert.equal(projections.includes(privateData), false);


  const [[audit]] = await f.db.query("SELECT id, action, detail FROM ar_audit_logs WHERE action = 'receipt.confirmed' AND target_id = ?", [receipt.id]);
  await assert.rejects(f.db.query("UPDATE ar_audit_logs SET reason = 'changed' WHERE id = ?", [audit.id]), (error) => error.cause?.sqlState === "45000");
  await assert.rejects(f.db.query("DELETE FROM ar_audit_logs WHERE id = ?", [audit.id]), (error) => error.cause?.sqlState === "45000");
  const [[retained]] = await f.db.query("SELECT id, action, detail FROM ar_audit_logs WHERE id = ?", [audit.id]);
  assert.deepEqual(retained, audit);
});

integrationTest("AR FR-030 saves shipment draft notes only, with version checks, safe audit and replay", async (t) => {
  const f = await arHttpShipmentFixture(t), notes = "<b>合成備註</b>\n第二行";
  const draft = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) }));
  const read = async () => f.ok(await f.send(`/api/v1/ar-invoices/${draft.id}`, { token: f.biller.token }));
  const patch = (fields, token, key) => f.invoicePost(`/${draft.id}/notes`, fields, token, key);
  const input = { notes, version: draft.version }, eventId = randomUUID();
  const before = await read();
  assert.equal((await patch(input, f.viewer.token)).status, 403);
  for (const invalid of [{ notes: null }, { notes: "文".repeat(2001) }, { notes: "\u0001" }, { invoiceDate: f.today },
    { dueDate: f.day(31) }, { shipmentIds: f.shipmentIds }, { totalAmount: "1.00" }, { customerId: f.party.id }]) {
    assert.deepEqual(failure(await patch({ ...input, ...invalid })).slice(0, 2), [400, "AR_INPUT_INVALID"]);
  }
  assert.deepEqual(await read(), before);
  const saved = f.ok(await patch(input, undefined, eventId));
  assert.deepEqual(f.ok(await patch(input, undefined, eventId)), saved);
  assert.deepEqual([saved.number, saved.version, saved.status], [null, 2, "DRAFT"]);
  assert.deepEqual(failure(await patch({ ...input, notes: "Stale" })).slice(0, 2), [409, "VERSION_CONFLICT"]);
  const updated = await read();
  assert.deepEqual(updated, { ...before, updatedAt: updated.updatedAt, version: 2, notes });
  const [audit] = await f.db.query("SELECT detail FROM ar_audit_logs WHERE action = 'invoice.notes_updated' AND target_id = ?", [draft.id]);
  assert.equal(audit.length, 1);
  assert.deepEqual(typeof audit[0].detail === "string" ? JSON.parse(audit[0].detail) : audit[0].detail,
    { version: 2, previousLength: 0, newLength: [...notes].length });
  f.ok(await patch({ notes: "", version: 2 }));
  assert.equal((await read()).notes, "");
  f.ok(await f.invoicePost(`/${draft.id}/confirm`, { version: 3 }));
  const issued = await read();
  assert.deepEqual(failure(await patch({ notes, version: issued.version })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual(await read(), issued);
});

integrationTest("AR-b replays shipment draft, receipt confirmation, unapply and void without extra effects", async (t) => {
  const f = await arHttpShipmentFixture(t);
  const commandIds = [];
  async function replay(send, fields) {
    const eventId = randomUUID();
    commandIds.push(eventId);
    const original = f.ok(await send(fields, eventId));
    const repeated = f.ok(await send(fields, eventId));
    assert.deepEqual({ ...repeated, replayed: original.replayed }, original);
    return original;
  }
  const invoice = await replay((input, event) => f.invoicePost("", input, undefined, event), { shipmentIds: f.shipmentIds, dueDate: f.day(30) });
  f.ok(await f.invoicePost("/" + invoice.id + "/confirm", { version: invoice.version }));
  const beforeBalance = await f.invoiceRow(invoice.id);
  const receipt = await f.draft(f.party, "10.00", { currencyCode: f.currencyCode });
  const forReceipt = (path) => (input, event) => f.post("/" + receipt.id + path, input, undefined, event);
  const confirmed = await replay(forReceipt("/confirm"), { version: receipt.version });
  const allocated = f.ok(await forReceipt("/allocations")({ version: confirmed.version, allocations: [{ invoiceId: invoice.id, amount: "10.00" }] }));
  const unbound = await replay(forReceipt("/allocations/" + allocated.allocationIds[0] + "/unapply"), { version: allocated.version });
  const voided = await replay(forReceipt("/void"), { version: unbound.version, reason: REASON });

  assert.equal(await f.count("ar_invoices WHERE customer_id = ?", [f.party.id]), 1);
  assert.equal(await f.count("ar_invoice_lines WHERE invoice_id = ? AND active_shipment_line_id IS NOT NULL", [invoice.id]), 1);
  assert.equal(await f.count("ar_operation_requests WHERE event_id IN (?) AND completed_at IS NOT NULL", [commandIds]), commandIds.length);
  const saved = await f.read(receipt.id);
  assert.deepEqual([saved.number, saved.status, saved.version, saved.availableAmount], [confirmed.number, "VOID", voided.version, "0.0000"]);
  assert.deepEqual(saved.allocations.map(({ status }) => status), ["UNAPPLIED"]);
  assert.deepEqual([(await f.invoiceRow(invoice.id)).outstanding_amount, (await f.invoiceRow(invoice.id)).allocated_amount],
    [beforeBalance.outstanding_amount, beforeBalance.allocated_amount]);
  const [audit] = await f.db.query(
    "SELECT action FROM ar_audit_logs WHERE customer_id = ? AND action IN ('invoice.created', 'receipt.confirmed', 'receipt.unapplied', 'receipt.voided') ORDER BY id",
    [f.party.id]);
  assert.deepEqual(audit.map(({ action }) => action), ["invoice.created", "receipt.confirmed", "receipt.unapplied", "receipt.voided"]);

  // Revoke real signed sessions through the same transaction and publication path as role administration.
  const services = f.application.services, database = services.require("mysqldatabase");
  const revocation = services.require("tokenRevocation"), jwt = services.require("jwt");
  const staff = [f.biller, f.clerk];
  await changeAssignments(database, revocation, "role_permissions", async (tx) => {
    const [changed] = await tx.query(`DELETE rp FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id WHERE r.name IN (?) AND p.name <> 'ar.view'`, [staff.map(({ claims }) => claims.roles[0])]);
    assert.equal(changed.affectedRows, 2);
    return { subjects: staff.map(({ id }) => id) };
  });
  async function restricted(actor) {
    const subject = String(actor.id), version = await revocation.currentVersion(subject);
    return jwt.issue({ roles: actor.claims.roles, permissions: ["ar.view"] },
      { subject, version, authTime: Math.floor(Date.now() / 1000) });
  }
  const invoiceOnlyRead = await restricted(f.biller), receiptOnlyRead = await restricted(f.clerk);
  const replayCreate = (token) => f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) }, token, commandIds[0]);
  const replayConfirm = (token) => f.post(`/${receipt.id}/confirm`, { version: receipt.version }, token, commandIds[1]);
  assert.equal((await replayCreate(f.biller.token)).status, 401);
  assert.equal((await replayConfirm(f.clerk.token)).status, 401);
  assert.equal((await replayCreate(invoiceOnlyRead)).status, 403);
  assert.equal((await replayConfirm(receiptOnlyRead)).status, 403);
  const firstEvent = randomUUID();
  assert.equal((await f.invoicePost(`/${invoice.id}/void`, { version: 2, reason: REASON }, invoiceOnlyRead, firstEvent)).status, 403);
  assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [firstEvent]), 0);
  assert.equal((await f.invoiceRow(invoice.id)).status, "CONFIRMED");
  assert.deepEqual(await f.read(receipt.id, f.viewer.token), saved);

});

integrationTest("AR-c rolls back invoice confirmation and its number when the audit insert fails", async (t) => {
  const f = await arHttpShipmentFixture(t);
  const draft = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) }));
  const receipt = await f.draft(f.party, "1.00", { currencyCode: f.currencyCode });
  const readInvoice = async () => f.ok(await f.send("/api/v1/ar-invoices/" + draft.id, { token: f.biller.token }));
  const readNumbers = async () => (await f.db.query("SELECT * FROM ar_document_sequences ORDER BY document_type, business_year"))[0];
  const readSources = async () => f.ok(await f.send("/api/v1/ar-invoiced-shipments?shipmentIds=" + f.shipmentIds.join(","), { token: f.viewer.token }));
  const before = await readInvoice(), beforeNumbers = await readNumbers(), beforeSources = await readSources();
  const beforeReceipt = await f.read(receipt.id);
  const eventId = randomUUID(), receiptEvent = randomUUID();
  await f.db.query("CREATE TRIGGER test_ar_audit_failure BEFORE INSERT ON ar_audit_logs FOR EACH ROW " +
    "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic AR Audit write failure'");
  try {
    assert.equal((await f.invoicePost("/" + draft.id + "/confirm", { version: draft.version }, undefined, eventId)).status, 500);
    assert.deepEqual(await readInvoice(), before);
    assert.deepEqual(await readNumbers(), beforeNumbers);
    assert.deepEqual(await readSources(), beforeSources);
    assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [eventId]), 0);
    assert.equal(await f.count("ar_audit_logs WHERE target_id = ? AND action = 'invoice.confirmed'", [draft.id]), 0);
    // Receipt confirmation must also roll back the number, accounting effects and operation when its Audit fails.
    const rejectedReceipt = await f.post("/" + receipt.id + "/confirm", { version: receipt.version }, undefined, receiptEvent);
    assert.equal(rejectedReceipt.status, 500, JSON.stringify(rejectedReceipt.body));
    assert.deepEqual(await f.read(receipt.id), beforeReceipt);
    assert.deepEqual(await readNumbers(), beforeNumbers);
    assert.equal(await f.count("ar_receipt_allocations WHERE receipt_id = ?", [receipt.id]), 0);
    assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [receiptEvent]), 0);
    assert.equal(await f.count("ar_audit_logs WHERE target_id = ? AND action = 'receipt.confirmed'", [receipt.id]), 0);
  } finally {
    await f.db.query("DROP TRIGGER test_ar_audit_failure");
  }
  const recovered = f.ok(await f.invoicePost("/" + draft.id + "/confirm", { version: draft.version }));
  assert.deepEqual([recovered.status, recovered.version], ["CONFIRMED", draft.version + 1]);
  assert.match(recovered.number, /^INV-\d{4}-000001$/u);
  const recoveredReceipt = f.ok(await f.post("/" + receipt.id + "/confirm", { version: receipt.version }, undefined, receiptEvent));
  assert.deepEqual([recoveredReceipt.status, recoveredReceipt.version], ["CONFIRMED", receipt.version + 1]);
  assert.match(recoveredReceipt.number, /^RCT-\d{4}-000001$/u);
  const detail = await f.read(receipt.id);
  assert.deepEqual([detail.availableAmount, detail.allocations.length], ["1.0000", 0]);
});

integrationTest("AR SEC-006 and AP SEC-005 reauthenticate every void, including replay, without retaining the password", async (t) => {
  const f = await fixture(), token = f.biller.token;
  const id = await f.invoice(await f.customer(), "10.0000");
  const eventId = randomUUID(), input = { version: 1, reason: REASON, eventId };
  const send = (route, password) => f.send(`/api/v1/${route}/${id}/void`, { token, body: { ...input, password } });
  const logs = [];
  const logging = f.application.services.require("logging");
  for (const name of ["request", "system"]) {
    const logger = logging.require(name);
    const write = logger.write.bind(logger);
    t.mock.method(logger, "write", entry => { logs.push(JSON.stringify(entry)); return write(entry); });
  }
  for (const route of ["ar-invoices", "ar-receipts", "ar-credit-notes", "ar-refunds",
    "ap-invoices", "ap-payments", "ap-credit-notes", "ap-supplier-refunds"]) {
    assert.deepEqual(failure(await send(route)).slice(0, 2), [400, "PASSWORD_REQUIRED"]);
  }
  const wrong = randomUUID();
  assert.deepEqual(failure(await send("ar-invoices", wrong)).slice(0, 2), [403, "PASSWORD_INVALID"]);
  assert.equal((await f.invoiceRow(id)).status, "CONFIRMED");
  assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [eventId]), 0);
  const result = f.ok(await send("ar-invoices", f.password));
  assert.equal(result.status, "VOID");
  const changed = randomUUID();
  await f.db.query("UPDATE users SET password_hash = ? WHERE id = ?", [await hashPassword(changed), f.biller.id]);
  try {
    assert.deepEqual(failure(await send("ar-invoices", f.password)).slice(0, 2), [403, "PASSWORD_INVALID"]);
    assert.deepEqual(f.ok(await send("ar-invoices", changed)), result);
  } finally {
    await f.db.query("UPDATE users SET password_hash = ? WHERE id = ?", [await hashPassword(f.password), f.biller.id]);
  }
  const [operations] = await f.db.query("SELECT * FROM ar_operation_requests WHERE event_id = ?", [eventId]);
  const [audit] = await f.db.query("SELECT * FROM ar_audit_logs WHERE target_id = ? AND action = 'invoice.voided'", [id]);
  assert.equal(operations.length, 1);
  assert.equal(audit.length, 1);
  assert.ok(logs.length > 0);
  for (const secret of [wrong, f.password, changed]) {
    assert.equal(JSON.stringify({ result, operations, audit, logs }).includes(secret), false);
  }
});

integrationTest("AR-d resets invoice, receipt and credit sequences independently at the business-year boundary", async (t) => {
  const f = await arHttpShipmentFixture(t);
  const time = f.application.services.require("time"), database = f.application.services.require("mysqldatabase");
  // In Hong Kong these two instants are one second apart on opposite sides of midnight.
  const last = Date.parse("2026-12-31T15:59:59Z"), first = Date.parse("2026-12-31T16:00:00Z");
  const types = [["INVOICE", "INV"], ["RECEIPT", "RCT"], ["CREDIT_NOTE", "CRN"]];
  const number = (documentType, nowMs) => database.withTransaction((tx) => nextDocumentNumber(tx, { documentType, time, nowMs }));
  for (const [type, prefix] of types) {
    assert.equal(await number(type, last), prefix + "-2026-000001");
    assert.equal(await number(type, last), prefix + "-2026-000002");
    assert.equal(await number(type, first), prefix + "-2027-000001");
  }
  const [rows] = await f.db.query("SELECT document_type, business_year, next_value FROM ar_document_sequences ORDER BY document_type, business_year");
  assert.deepEqual(rows.map(({ document_type, business_year, next_value }) => [document_type, Number(business_year), Number(next_value)]),
    ["CREDIT_NOTE", "INVOICE", "RECEIPT"].flatMap((type) => [[type, 2026, 3], [type, 2027, 2]]));
});
