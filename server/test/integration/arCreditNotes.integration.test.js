import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { arHttpFixture, arHttpShipmentFixture, failure } from "../ar/arHttpFixture.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const PATH = "/api/v1/ar-credit-notes";

async function creditFixture(f, permissions = ["ar.credit.mgmt"]) {
  const subject = String(f.outsider.id);
  await f.db.query("DELETE rp FROM role_permissions rp JOIN user_roles ur ON ur.role_id = rp.role_id WHERE ur.user_id = ?", [subject]);
  await f.db.query(`INSERT INTO role_permissions (role_id, permission_id)
    SELECT ur.role_id, p.id FROM user_roles ur JOIN permissions p ON p.name IN (?) WHERE ur.user_id = ?`, [permissions, subject]);
  const services = f.application.services, version = await services.require("tokenRevocation").currentVersion(subject);
  const token = await services.require("jwt").issue({ roles: f.outsider.claims.roles, permissions },
    { subject, version, authTime: Math.floor(Date.now() / 1000) });
  return {
    token,
    post: (path, fields, user = token, eventId = randomUUID()) => f.send(PATH + path, { token: user, body: { eventId, ...fields } }),
    get: (path, user = f.viewer.token) => f.send(PATH + path, { token: user })
  };
}

integrationTest("an opening credit on a paid invoice keeps its funds and prevents invoice void after cash is unapplied", async () => {
  const f = await arHttpFixture(), credit = await creditFixture(f), customer = await f.customer();
  const source = await f.invoice(customer, "50.0000", { currency: f.other });
  const ref = randomUUID();
  await f.db.query("UPDATE ar_invoices SET opening_reference = ?, active_opening_reference = ? WHERE id = ?", [ref, ref, source]);
  const receipt = await f.receipt(customer, "50.00", { currencyCode: f.other });
  const cash = f.ok(await f.post(`/${receipt.id}/allocations`, { version: 2, allocations: [{ invoiceId: source, amount: "50.00" }] }));
  await f.db.query("UPDATE currencies SET status = 'INACTIVE' WHERE code = ?", [f.other]);
  await f.db.query("UPDATE customers SET status = 'inactive' WHERE id = ?", [customer.id]);
  const input = { invoiceId: source, creditDate: f.today, reason: "期初貸項", lines: [{ amount: "20" }] };

  assert.equal((await credit.post("", input, "")).status, 401);
  assert.equal((await credit.post("", input, f.viewer.token)).status, 403);
  assert.equal((await credit.get("", f.outsider.token)).status, 403);
  assert.deepEqual(failure(await credit.post("", { ...input, lines: [{ amount: "20.001" }] })), [400, "AR_INPUT_INVALID", "lines.0.amount"]);

  const draft = f.ok(await credit.post("", input));
  const edited = f.ok(await credit.post(`/${draft.id}/edit`, { version: 1, creditDate: f.day(-1), reason: "期初金額更正", lines: [{ amount: "25" }] }));
  const key = randomUUID();
  const confirm = () => credit.post(`/${draft.id}/confirm`, { version: edited.version }, undefined, key);
  const confirmed = f.ok(await confirm());
  assert.match(confirmed.number, /^CRN-\d{4}-\d{6}$/u);
  assert.deepEqual([confirmed.appliedAmount, confirmed.availableAmount], ["0.0000", "25.0000"]);
  assert.equal(f.ok(await confirm()).number, confirmed.number);
  assert.equal(f.ok(await credit.get(`/${draft.id}`)).lines[0].invoiceLineId, null);
  f.ok(await f.post(`/${receipt.id}/allocations/${cash.allocationIds[0]}/unapply`, { version: 3 }));
  assert.deepEqual(failure(await f.invoicePost(`/${source}/void`, { version: 3, reason: "原發票須保留" })).slice(0, 2), [409, "AR_INVOICE_HAS_ALLOCATIONS"]);

  const list = async (query) => f.ok(await credit.get("?customerId=" + customer.id + "&" + query));
  assert.deepEqual((await list("q=" + confirmed.number + "&status=CONFIRMED")).items.map(({ id, number }) => [id, number]),
    [[confirmed.id, confirmed.number]]);
  assert.equal((await list("q=" + confirmed.number + "-X")).total, 0);
  assert.equal((await list("q=" + confirmed.number + "&status=DRAFT")).total, 0);

  const beforeEdit = f.ok(await credit.get("/" + draft.id));
  assert.deepEqual(failure(await credit.post("/" + draft.id + "/edit", {
    version: confirmed.version, creditDate: f.today, reason: "Do not change formal credit", lines: [{ amount: "20" }]
  })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual(f.ok(await credit.get("/" + draft.id)), beforeEdit);

  const other = await f.invoice(customer, "100.0000", { currency: f.other });
  const wrongCurrency = await f.invoice(customer, "100.0000");
  const wrongCustomer = await f.invoice(await f.customer(), "100.0000", { currency: f.other });
  const small = await f.invoice(customer, "5.0000", { currency: f.other });
  const refusal = (invoiceId, amount) => credit.post("/" + draft.id + "/applications", { version: confirmed.version, invoiceId, amount });
  for (const invoice of [wrongCurrency, wrongCustomer]) {
    assert.deepEqual(failure(await refusal(invoice, "10")).slice(0, 2), [409, "AR_CREDIT_PARTY_MISMATCH"]);
    assert.equal((await f.invoiceRow(invoice)).outstanding_amount, "100.0000");
  }
  assert.deepEqual(failure(await refusal(other, "25.01")).slice(0, 2), [409, "AR_CREDIT_EXCEEDS_AVAILABLE"]);
  assert.deepEqual(failure(await refusal(small, "5.01")).slice(0, 2), [409, "AR_ALLOCATION_EXCEEDS_OUTSTANDING"]);
  assert.equal((await f.invoiceRow(small)).outstanding_amount, "5.0000");
  assert.deepEqual(f.ok(await credit.get("/" + draft.id)), beforeEdit);
  const apply = f.ok(await credit.post(`/${draft.id}/applications`, { version: confirmed.version, invoiceId: other, amount: "10" }));
  assert.equal((await f.invoiceRow(other)).allocated_amount, "10.0000");
  assert.equal(f.ok(await f.send(`/api/v1/ar-invoices/${other}`, { token: f.viewer.token })).creditAllocations[0].creditNoteId, draft.id);
  assert.deepEqual(failure(await credit.post(`/${draft.id}/void`, { version: apply.version, reason: "先解除才能作廢" })).slice(0, 2), [409, "AR_CREDIT_HAS_EXTERNAL_APPLICATIONS"]);
  const unapplied = f.ok(await credit.post(`/${draft.id}/applications/${apply.applicationId}/unapply`, { version: apply.version }));
  assert.equal((await f.invoiceRow(other)).allocated_amount, "0.0000");
  const reapplied = f.ok(await credit.post("/" + draft.id + "/applications", { version: unapplied.version, invoiceId: other, amount: "25" }));
  assert.equal(reapplied.availableAmount, "0.0000");
  const [applications] = await f.db.query("SELECT status, amount FROM ar_credit_applications WHERE credit_note_id = ? ORDER BY id", [draft.id]);
  assert.deepEqual(applications.map(({ status, amount }) => [status, amount]), [["UNAPPLIED", "10.0000"], ["ACTIVE", "25.0000"]]);
  assert.equal((await f.invoiceRow(other)).outstanding_amount, "75.0000");
  const restored = f.ok(await credit.post("/" + draft.id + "/applications/" + reapplied.applicationId + "/unapply", { version: reapplied.version }));
  await f.db.query("UPDATE ar_credit_notes SET refunded_amount = 5, available_amount = 20 WHERE id = ?", [draft.id]);
  assert.deepEqual(failure(await credit.post(`/${draft.id}/void`, { version: restored.version, reason: "退款仍然生效" })).slice(0, 2),
    [409, "AR_CREDIT_HAS_REFUNDS"]);
  await f.db.query("UPDATE ar_credit_notes SET refunded_amount = 0, available_amount = 25 WHERE id = ?", [draft.id]);
  const voided = f.ok(await credit.post(`/${draft.id}/void`, { version: restored.version, reason: "解除核銷後作廢" }));
  assert.deepEqual([voided.status, voided.totalAmount, voided.availableAmount], ["VOID", "25.0000", "0.0000"]);
  assert.equal(f.ok(await f.invoicePost(`/${source}/void`, { version: 3, reason: "貸項已作廢後更正" })).status, "VOID");
});

integrationTest("confirmation serializes the same invoice and applies the largest-remainder per-line caps", async (t) => {
  const f = await arHttpShipmentFixture(t, { includeSecond: true, includeForeignCustomer: true }), credit = await creditFixture(f, ["ar.credit.mgmt", "ar.view"]);
  const source = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) })).id;
  f.ok(await f.invoicePost(`/${source}/confirm`, { version: 1 }));
  await f.db.query("UPDATE ar_invoice_lines SET line_amount = 0.0149 WHERE invoice_id = ?", [source]);
  await f.db.query("UPDATE ar_invoices SET total_amount = 0.0300, outstanding_amount = 0.0300 WHERE id = ?", [source]);
  const [lines] = await f.db.query("SELECT id FROM ar_invoice_lines WHERE invoice_id = ? ORDER BY line_no", [source]);
  const [[issue]] = await f.db.query(`SELECT d.id, d.shipment_id, d.bin_id, d.inventory_movement_id FROM shipment_issue_details d
    JOIN ar_invoice_lines l ON l.shipment_line_id = d.shipment_line_id WHERE l.id = ?`, [lines[0].id]);
  const now = Date.now();
  const [{ insertId: returnId }] = await f.db.query("INSERT INTO customer_returns SET ?", [{
    shipment_id: issue.shipment_id, customer_id: f.party.id, customer_code_snapshot: f.party.code, customer_name_snapshot: f.party.name,
    return_date: f.today, reason: "Synthetic return linkage", created_by_label: "fixture", created_at: now, updated_at: now
  }]);
  const [{ insertId: returnLineId }] = await f.db.query("INSERT INTO customer_return_lines SET ?", [{
    return_id: returnId, shipment_id: issue.shipment_id, shipment_issue_detail_id: issue.id, line_no: 1, base_quantity: 1,
    bin_id: issue.bin_id, inventory_movement_id: issue.inventory_movement_id
  }]);
  const linked = (line) => credit.post("", { invoiceId: source, creditDate: f.today, reason: "退貨貸項",
    customerReturnId: Number(returnId), lines: [{ invoiceLineId: Number(line.id), customerReturnLineId: Number(returnLineId), amount: "0.01" }] });
  assert.deepEqual(failure(await linked(lines[0])).slice(0, 2), [409, "AR_CREDIT_SOURCE_INVALID"]);
  await f.db.query("UPDATE customer_returns SET status = 'POSTED', posted_at = ? WHERE id = ?", [now, returnId]);
  const sourcePath = `/sources/${source}/returns`;
  assert.equal((await credit.get(sourcePath)).status, 403);
  assert.deepEqual(f.ok(await credit.get(sourcePath, credit.token)).items, [
    { returnId: Number(returnId), returnDate: f.today, returnLineId: Number(returnLineId), lineNo: 1, invoiceLineId: Number(lines[0].id) }
  ]);
  assert.deepEqual(failure(await linked(lines[1])), [409, "AR_CREDIT_SOURCE_INVALID", "lines.0.customerReturnLineId"]);
  const linkedDraft = f.ok(await linked(lines[0]));
  assert.equal(f.ok(await credit.get(`/${linkedDraft.id}`)).lines[0].customerReturnLineId, Number(returnLineId));
  assert.equal(f.ok(await credit.post(`/${linkedDraft.id}/cancel`, { version: 1 })).status, "CANCELLED");
  const draftFields = (index, amount, creditDate = f.today) => ({
    creditDate, reason: "捨入尾差驗證", lines: [{ invoiceLineId: Number(lines[index].id), amount }]
  });
  const draft = (index, amount, date) => credit.post("", { invoiceId: source, ...draftFields(index, amount, date) });
  const otherInvoice = f.ok(await f.invoicePost("", { shipmentIds: [f.foreignCustomerShipmentId], dueDate: f.day(30) }));
  const [[foreignLine]] = await f.db.query("SELECT id FROM ar_invoice_lines WHERE invoice_id = ?", [otherInvoice.id]);
  const input = { invoiceId: source, ...draftFields(0, "0.01") };
  assert.equal((await credit.post("", input, f.viewer.token)).status, 403);
  assert.deepEqual(failure(await credit.post("", { ...input, invoiceId: otherInvoice.id })).slice(0, 2), [409, "AR_STATE_CONFLICT"]);
  assert.deepEqual(failure(await credit.post("", { ...input, lines: [{ invoiceLineId: Number(foreignLine.id), amount: "0.01" }] })).slice(0, 2),
    [409, "AR_CREDIT_SOURCE_INVALID"]);
  assert.deepEqual(failure(await credit.post("", { ...input, reason: "  " })), [400, "AR_INPUT_INVALID", "reason"]);
  assert.deepEqual(failure(await credit.post("", { ...input, lines: [] })), [400, "AR_INPUT_INVALID", "lines"]);
  assert.equal(await f.count("ar_credit_notes WHERE invoice_id = ?", [otherInvoice.id]), 0);
  assert.deepEqual(failure(await draft(1, "0.02")).slice(0, 2), [409, "AR_CREDIT_LIMIT_EXCEEDED"]);

  const earlyDate = f.day(-1), futureDate = f.day(1);
  const earlyDraft = await draft(0, "0.02", earlyDate);
  assert.deepEqual(failure(earlyDraft), [409, "AR_CREDIT_BEFORE_INVOICE_DATE", "creditDate"]);
  assert.equal(earlyDraft.body.error.message, "貸項日期不得早於原發票日期");
  assert.deepEqual(failure(await draft(0, "0.02", futureDate)).slice(0, 2), [409, "AR_DATE_IN_FUTURE"]);
  assert.equal(await f.count("ar_credit_notes WHERE invoice_id = ?", [source]), 1); // 只有前面的取消草稿。

  const first = f.ok(await draft(0, "0.02")), competing = f.ok(await draft(0, "0.02")), second = f.ok(await draft(1, "0.01"));
  const firstPath = "/" + first.id;
  const original = f.ok(await credit.get(firstPath));
  assert.deepEqual(failure(await credit.post(firstPath + "/edit", { version: first.version, ...draftFields(0, "0.02", earlyDate) })),
    [409, "AR_CREDIT_BEFORE_INVOICE_DATE", "creditDate"]);
  assert.deepEqual(f.ok(await credit.get(firstPath)), original);
  const beforeInvoice = await f.invoiceRow(source);
  for (const [date, code] of [[earlyDate, "AR_CREDIT_BEFORE_INVOICE_DATE"], [futureDate, "AR_DATE_IN_FUTURE"]]) {
    // Old drafts must be revalidated under the locked source invoice, before taking a number.
    await f.db.query("UPDATE ar_credit_notes SET credit_date = ? WHERE id = ?", [date, first.id]);
    const eventId = randomUUID();
    assert.deepEqual(failure(await credit.post(firstPath + "/confirm", { version: first.version }, undefined, eventId)).slice(0, 2), [409, code]);
    const persisted = f.ok(await credit.get(firstPath));
    assert.deepEqual([persisted.status, persisted.version, persisted.number, persisted.creditDate], ["DRAFT", first.version, null, date]);
    assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [eventId]), 0);
    assert.deepEqual(await f.invoiceRow(source), beforeInvoice);
  }
  await f.db.query("UPDATE ar_credit_notes SET credit_date = ? WHERE id = ?", [f.today, first.id]);
  const confirmEvent = randomUUID();
  const readCreditSequence = async () => (await f.db.query("SELECT * FROM ar_document_sequences WHERE document_type = 'CREDIT_NOTE'"))[0];
  const beforeSequence = await readCreditSequence();
  await f.db.query("CREATE TRIGGER test_ar_credit_audit_failure BEFORE INSERT ON ar_audit_logs FOR EACH ROW " +
    "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic AR credit Audit write failure'");
  try {
    const rejected = await credit.post(firstPath + "/confirm", { version: first.version }, undefined, confirmEvent);
    assert.equal(rejected.status, 500, JSON.stringify(rejected.body));
    assert.deepEqual(f.ok(await credit.get(firstPath)), original);
    assert.deepEqual(await f.invoiceRow(source), beforeInvoice);
    assert.deepEqual(await readCreditSequence(), beforeSequence);
    assert.equal(await f.count("ar_credit_applications WHERE credit_note_id = ?", [first.id]), 0);
    assert.equal(await f.count("ar_operation_requests WHERE event_id = ?", [confirmEvent]), 0);
    assert.equal(await f.count("ar_audit_logs WHERE action = 'credit_note.confirmed' AND target_id = ?", [first.id]), 0);
  } finally {
    await f.db.query("DROP TRIGGER test_ar_credit_audit_failure");
  }
  const results = await Promise.all([first, competing].map(({ id }) => credit.post(`/${id}/confirm`, { version: 1 })));
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(results.find(({ status }) => status === 409).body.error.code, "AR_CREDIT_LIMIT_EXCEEDED");
  const winner = results.find(({ status }) => status === 200).body.data;
  const [[{ count }]] = await f.db.query(
    "SELECT COUNT(*) AS count FROM ar_audit_logs WHERE action = 'credit_note.confirmed' AND target_id = ? AND outcome = 'SUCCEEDED'", [winner.id]
  );
  assert.equal(Number(count), 1);
  f.ok(await credit.post(`/${second.id}/confirm`, { version: 1 }));
  const invoice = f.ok(await f.send(`/api/v1/ar-invoices/${source}`, { token: f.viewer.token }));
  assert.equal(invoice.outstandingAmount, "0.0000");
  assert.deepEqual(invoice.creditAllocations.map(({ amount }) => amount), ["0.0200", "0.0100"]);
  const list = f.ok(await f.send("/api/v1/ar-invoices?customerId=" + f.party.id, { token: f.viewer.token }));
  const summary = list.items.find(({ id }) => id === source);
  assert.deepEqual([summary.receiptAllocatedAmount, summary.creditAllocatedAmount, summary.overdueDays], ["0.0000", "0.0300", null]);
  const origin = invoice.creditAllocations[1];
  assert.deepEqual(failure(await credit.post(`/${second.id}/applications/${origin.id}/unapply`, { version: 2 })).slice(0, 2),
    [409, "AR_CREDIT_APPLICATION_IS_ORIGIN"]);
});

integrationTest("AR shipment credit keeps operational ledgers unchanged and separates credit from unapplied cash", async (t) => {
  const f = await arHttpShipmentFixture(t), credit = await creditFixture(f, ["ar.credit.mgmt", "ar.view"]);
  const draft = f.ok(await f.invoicePost("", { shipmentIds: f.shipmentIds, dueDate: f.day(30) }));
  const invoice = f.ok(await f.invoicePost(`/${draft.id}/confirm`, { version: draft.version }));
  assert.equal((await f.invoiceRow(invoice.id)).total_amount, "120.0000");
  const receipt = await f.receipt(f.party, "150.00", { currencyCode: f.currencyCode });
  f.ok(await f.post(`/${receipt.id}/allocations`, { version: receipt.version, allocations: [{ invoiceId: invoice.id, amount: "120.00" }] }));

  const [shipment] = f.shipmentIds;
  const [[line]] = await f.db.execute(`SELECT l.id, s.sku_id, s.sales_order_line_id FROM ar_invoice_lines l
    JOIN shipment_lines s ON s.id = l.shipment_line_id WHERE l.invoice_id = ?`, [invoice.id]);
  async function operationalFacts() {
    const [movements] = await f.db.execute("SELECT * FROM inventory_movements WHERE sku_id = ? ORDER BY id", [line.sku_id]);
    const [balances] = await f.db.execute("SELECT * FROM inventory_stock_balances WHERE sku_id = ? ORDER BY id", [line.sku_id]);
    const [shipping] = await f.db.execute("SELECT * FROM shipments WHERE id = ?", [shipment]);
    const [orderLines] = await f.db.execute("SELECT * FROM sales_order_lines WHERE id = ?", [line.sales_order_line_id]);
    const refunds = await f.count("ar_refunds WHERE customer_id = ?", [f.party.id]);
    return { movements, balances, shipping, orderLines, refunds };
  }
  const before = await operationalFacts();
  assert.ok(before.movements.length > 0);
  assert.ok(before.balances.length > 0);
  assert.equal(before.refunds, 0);
  const note = f.ok(await credit.post("", { invoiceId: invoice.id, creditDate: f.today, reason: "Synthetic credit on a paid shipment",
    lines: [{ invoiceLineId: Number(line.id), amount: "10.00" }] }));
  const confirmed = f.ok(await credit.post(`/${note.id}/confirm`, { version: note.version }));

  assert.equal(f.ok(await credit.get(`/${confirmed.id}`)).availableAmount, "10.0000");
  assert.equal((await f.read(receipt.id)).availableAmount, "30.0000");
  assert.equal((await f.invoiceRow(invoice.id)).outstanding_amount, "0.0000");
  assert.deepEqual(await operationalFacts(), before);
});

integrationTest("AR FR-065 applies credit to a partially paid invoice and keeps the excess for the same customer and currency", async () => {
  const f = await arHttpFixture(), credit = await creditFixture(f, ["ar.opening.mgmt", "ar.credit.mgmt"]);
  const customer = await f.customer();
  const invoice = f.ok(await f.send("/api/v1/ar-opening-invoices", { token: credit.token, body: {
    eventId: randomUUID(), customerId: customer.id, currencyCode: "HKD", openingReference: randomUUID(),
    invoiceDate: f.day(-1), dueDate: f.today, amount: "100.00"
  } }));
  const receipt = await f.receipt(customer, "65.00", { reference: "FR-065" });
  f.ok(await f.post(`/${receipt.id}/allocations`, { version: receipt.version, allocations: [{ invoiceId: invoice.id, amount: "65.00" }] }));
  assert.equal((await f.invoiceRow(invoice.id)).outstanding_amount, "35.0000");

  const draft = f.ok(await credit.post("", { invoiceId: invoice.id, creditDate: f.today, reason: "Synthetic opening credit", lines: [{ amount: "50.00" }] }));
  const eventId = randomUUID();
  f.ok(await credit.post(`/${draft.id}/confirm`, { version: draft.version }, credit.token, eventId));
  const [events] = await f.db.query(`SELECT event_id, completed_at FROM ar_operation_requests
    WHERE command_type = 'CONFIRM_CREDIT_NOTE' AND target_type = 'CREDIT_NOTE' AND target_id = ?`, [draft.id]);
  assert.deepEqual(events.map((row) => row.event_id), [eventId]);
  assert.ok(events[0].completed_at);
  assert.equal(await f.count("ar_audit_logs WHERE action = 'credit_note.confirmed' AND target_id = ? AND outcome = 'SUCCEEDED'", [draft.id]), 1);
  const note = f.ok(await credit.get(`/${draft.id}`));
  assert.deepEqual([note.customerId, note.currencyCode, note.invoiceId], [customer.id, "HKD", invoice.id]);
  assert.deepEqual([note.totalAmount, note.appliedAmount, note.availableAmount], ["50.0000", "35.0000", "15.0000"]);
  assert.deepEqual(note.applications.map((a) => [a.invoiceId, a.isOrigin, a.status, a.amount]), [[invoice.id, true, "ACTIVE", "35.0000"]]);
  const settled = await f.invoiceRow(invoice.id);
  assert.deepEqual([settled.allocated_amount, settled.outstanding_amount], ["100.0000", "0.0000"]);
  assert.equal((await f.read(receipt.id)).availableAmount, "0.0000");

  const target = await f.invoice(customer, "10.0000");
  const apply = (version, amount) => credit.post(`/${note.id}/applications`, { version, invoiceId: target, amount });
  const first = f.ok(await apply(note.version, "5.00"));
  const restored = f.ok(await credit.post(`/${note.id}/applications/${first.applicationId}/unapply`, { version: first.version }));
  assert.deepEqual([restored.availableAmount, (await f.invoiceRow(target)).outstanding_amount], ["15.0000", "10.0000"]);
  assert.deepEqual(failure(await apply(restored.version, "10.01")).slice(0, 2), [409, "AR_ALLOCATION_EXCEEDS_OUTSTANDING"]);
  assert.equal((await f.invoiceRow(target)).outstanding_amount, "10.0000");
  const second = f.ok(await apply(restored.version, "10.00"));
  assert.deepEqual([second.availableAmount, (await f.invoiceRow(target)).outstanding_amount], ["5.0000", "0.0000"]);
  const history = f.ok(await credit.get(`/${note.id}`)).applications.filter((row) => row.invoiceId === target);
  assert.deepEqual(history.map((row) => [row.id, row.status, row.amount]),
    [[first.applicationId, "UNAPPLIED", "5.0000"], [second.applicationId, "ACTIVE", "10.0000"]]);
});
