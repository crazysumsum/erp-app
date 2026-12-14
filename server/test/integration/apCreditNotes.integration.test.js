import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { ApCommandRunner } from "../../src/modules/accounts-payable/apCommand.js";
import { ApCreditNoteService } from "../../src/modules/accounts-payable/ApCreditNoteService.js";
import { apInvoiceService } from "../../src/handlers/accounts-payable/apSchemas.js";
import { SystemTimeService } from "../../src/services/time/SystemTimeService.js";
import { createSupplierHarness } from "./supplierHttpHarness.js";

const enabled = process.env.DB_INTEGRATION_TESTS === "1";
const integrationTest = enabled ? test : test.skip;
const h = createSupplierHarness("apcredit");
const why = "Supplier corrected the original invoice";
let time, manager, viewer, service;

before(async () => {
  if (!enabled) return;
  await h.start();
  time = h.application.services.require("time");
  manager = await h.makeUser("manager", ["ap.view", "ap.credit.mgmt", "ap.invoice.mgmt"]);
  viewer = await h.makeUser("viewer", ["ap.view"]);
  service = makeService(h.db);
});
after(() => h.stop());

function makeService(database, clock = time) {
  return new ApCreditNoteService({ commands: new ApCommandRunner({ database, time: clock }), time: clock });
}

function command(input, creditNoteId, extra = {}) {
  const claims = { sub: String(manager.userId), roles: [manager.username], permissions: manager.permissions };
  return { claims, input: { eventId: randomUUID(), ...input }, creditNoteId, ...extra };
}

async function fixture(t, today = time.fileDate(time.at(time.nowMs()))) {
  const code = `APC-${randomUUID().slice(0, 8)}`;
  const supplierId = await h.seedSupplier(code, code);
  t.after(async () => {
    await h.db.query("DELETE FROM ap_credit_applications WHERE credit_note_id IN (SELECT id FROM ap_credit_notes WHERE supplier_id = ?)", [supplierId]);
    await h.db.query("DELETE FROM ap_credit_note_lines WHERE credit_note_id IN (SELECT id FROM ap_credit_notes WHERE supplier_id = ?)", [supplierId]);
    await h.db.query("DELETE FROM ap_credit_notes WHERE supplier_id = ?", [supplierId]);
    await h.db.query("DELETE FROM ap_invoice_lines WHERE invoice_id IN (SELECT id FROM ap_invoices WHERE supplier_id = ?)", [supplierId]);
    await h.db.query("DELETE FROM ap_invoices WHERE supplier_id = ?", [supplierId]);
  });
  const invoice = async ({ total = "0.0300", allocated = "0.0200", outstanding = "0.0100", currency = "HKD" } = {}) => {
    const number = `${code}-${randomUUID().slice(0, 8)}`;
    const now = time.nowMs();
    const [result] = await h.db.query("INSERT INTO ap_invoices SET ?", [{
      invoice_number: number, status: "CONFIRMED", supplier_id: supplierId,
      supplier_code_snapshot: code, supplier_name_snapshot: code, currency_code: currency, currency_decimal_places: 2,
      supplier_invoice_number: number, invoice_date: today, due_date: today,
      total_amount: total, allocated_amount: allocated, outstanding_amount: outstanding,
      created_by_label: "fixture", created_at: now, updated_at: now
    }]);
    return Number(result.insertId);
  };
  const line = async (invoiceId, lineNo, lineAmount) => {
    const [result] = await h.db.query(
      "INSERT INTO ap_invoice_lines (invoice_id, line_no, line_type, line_amount) VALUES (?, ?, 'EXPENSE', ?)",
      [invoiceId, lineNo, lineAmount]);
    return Number(result.insertId);
  };
  const balances = async (invoiceId) => {
    const [[row]] = await h.db.query("SELECT allocated_amount, outstanding_amount FROM ap_invoices WHERE id = ?", [invoiceId]);
    return [row.allocated_amount, row.outstanding_amount];
  };
  const draft = (invoiceId, lines) => ({ invoiceId, creditDate: today, reason: why, lines });
  return { invoice, line, draft, balances, today, supplierId };
}

integrationTest("AP credit dates follow the Hong Kong and UTC business day on create, update and confirmation", async (t) => {
  const f = await fixture(t, "2026-12-31");
  const tomorrow = "2027-01-01";
  const future = { code: "AP_DATE_IN_FUTURE", statusCode: 409, publicDetails: { field: "creditDate" } };
  for (const timeZone of ["Asia/Hong_Kong", "UTC"]) {
    const midnight = Date.parse(`${tomorrow}T00:00:00${timeZone === "UTC" ? "Z" : "+08:00"}`);
    let now = midnight - 1;
    const api = makeService(h.db, new SystemTimeService({
      config: { application: { timeZone } }, options: { clock: () => new Date(now) }
    }));
    const invoiceId = await f.invoice();
    const lines = [{ invoiceLineId: await f.line(invoiceId, 1, "0.03"), amount: "0.01" }];
    const draft = f.draft(invoiceId, lines);
    const create = command({ ...draft, creditDate: tomorrow });
    await assert.rejects(api.create(create), future);
    const { id, version } = await api.create(command(draft));
    const update = command({ version, creditDate: tomorrow, reason: why, lines }, id);
    await assert.rejects(api.update(update), future);
    const [rows] = await h.db.query("SELECT DATE_FORMAT(credit_date, '%Y-%m-%d') AS day FROM ap_credit_notes WHERE invoice_id = ?", [invoiceId]);
    assert.deepEqual(rows.map((row) => row.day), [f.today]);

    now = midnight;
    const changed = await api.update(update);
    // At 00:30 in Hong Kong the same saved date is still in the future in UTC.
    const hongKong0030 = Date.parse("2026-12-31T16:30:00Z");
    now = timeZone === "UTC" ? hongKong0030 : midnight - 1;
    assert.equal((await api.update(update)).replayed, true);
    const issue = command({ version: changed.version }, id);
    await assert.rejects(api.confirm(issue), future);
    const [[saved]] = await h.db.query("SELECT status, credit_note_number, version FROM ap_credit_notes WHERE id = ?", [id]);
    assert.deepEqual([saved.status, saved.credit_note_number, Number(saved.version)], ["DRAFT", null, changed.version]);
    const [events] = await h.db.query("SELECT event_id FROM ap_operation_requests WHERE event_id IN (?, ?)", [create.input.eventId, issue.input.eventId]);
    assert.equal(events.length, 0);
    assert.deepEqual(await f.balances(invoiceId), ["0.0200", "0.0100"]);
    now = timeZone === "UTC" ? midnight : hongKong0030;
    assert.equal((await api.confirm(issue)).appliedAmount, "0.0100");
    assert.equal((await api.confirm(issue)).replayed, true);
    assert.deepEqual(await f.balances(invoiceId), ["0.0300", "0.0000"]);
  }
});

integrationTest("AP credits apply the original cap and reverse only their own invoice effects", async (t) => {
  const f = await fixture(t);
  const origin = await f.invoice(), target = await f.invoice({ total: "5.0000", allocated: "0.0000", outstanding: "5.0000" });
  const first = await f.line(origin, 1, "0.0149"), second = await f.line(origin, 2, "0.0149");
  const lines = [{ invoiceLineId: first, amount: "0.02" }, { invoiceLineId: second, amount: "0.01" }];
  await assert.rejects(service.create(command(f.draft(origin, [{ invoiceLineId: second, amount: "0.02" }]))), { code: "AP_CREDIT_EXCEEDS_INVOICE" });
  const credit = await service.create(command(f.draft(origin, lines)));
  const other = await service.create(command(f.draft(origin, [{ invoiceLineId: first, amount: "0.01" }])));
  const changed = await service.update(command({ version: 1, creditDate: f.today, reason: why, lines, notes: "Updated note" }, credit.id));
  const issue = command({ version: changed.version }, credit.id);
  const confirmed = await service.confirm(issue);
  assert.match(confirmed.number, /^SCN-\d{4}-\d{6}$/u);
  assert.deepEqual([confirmed.appliedAmount, confirmed.availableAmount], ["0.0100", "0.0200"]);
  assert.equal((await service.confirm(issue)).replayed, true);
  assert.deepEqual(await f.balances(origin), ["0.0300", "0.0000"]);
  await assert.rejects(service.confirm(command({ version: other.version }, other.id)), { code: "AP_CREDIT_EXCEEDS_INVOICE" });

  // FR-022: either draft can confirm, but the two together exceed the original line cap.
  const contested = await f.invoice({ total: "1.0000", allocated: "0.0000", outstanding: "1.0000" });
  const contestedLine = await f.line(contested, 1, "1.0000");
  const contestedDraft = f.draft(contested, [{ invoiceLineId: contestedLine, amount: "0.60" }]);
  const contenders = [await service.create(command(contestedDraft)), await service.create(command(contestedDraft))];
  const confirmations = await Promise.allSettled(contenders.map(({ id, version }) => service.confirm(command({ version }, id))));
  assert.deepEqual(confirmations.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(confirmations.find(({ status }) => status === "rejected").reason.code, "AP_CREDIT_EXCEEDS_INVOICE");
  const [posted] = await h.db.query("SELECT status, credit_note_number, applied_amount FROM ap_credit_notes WHERE invoice_id = ? ORDER BY status", [contested]);
  assert.deepEqual(posted.map((row) => [row.status, Boolean(row.credit_note_number), row.applied_amount]),
    [["CONFIRMED", true, "0.6000"], ["DRAFT", false, "0.0000"]]);
  assert.deepEqual(await f.balances(contested), ["0.6000", "0.4000"]);

  const [[originApplication]] = await h.db.query("SELECT id FROM ap_credit_applications WHERE credit_note_id = ? AND is_origin = 1", [credit.id]);
  await assert.rejects(service.unapply(command({ version: confirmed.version }, credit.id, { allocationId: Number(originApplication.id) })),
    { code: "AP_CREDIT_ORIGIN_ALLOCATION" });
  // FR-024: reject a different supplier or currency, then race two applications of the same balance.
  const foreign = await fixture(t);
  const otherSupplier = await foreign.invoice();
  await h.db.query(
    "INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES ('XAC', 'AP credit FX', 2, 'ACTIVE', 1, 1, 1) ON DUPLICATE KEY UPDATE code = code"
  );
  const otherCurrency = await f.invoice({ currency: "XAC" });
  const allocate = (invoiceId) => service.allocate(command({ version: confirmed.version, invoiceId, amount: "0.02" }, credit.id));
  for (const invoiceId of [otherSupplier, otherCurrency]) {
    await assert.rejects(allocate(invoiceId), { code: "AP_CREDIT_PARTY_MISMATCH" });
    assert.deepEqual(await f.balances(invoiceId), ["0.0200", "0.0100"]);
  }
  const applications = await Promise.allSettled([allocate(target), allocate(target)]);
  assert.deepEqual(applications.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(applications.find(({ status }) => status === "rejected").reason.code, "VERSION_CONFLICT");
  const { value: applied } = applications.find(({ status }) => status === "fulfilled");
  const [allocations] = await h.db.query(
    "SELECT invoice_id, amount FROM ap_credit_applications WHERE credit_note_id = ? AND is_origin = 0", [credit.id]
  );
  assert.deepEqual(allocations.map(({ invoice_id: invoiceId, amount }) => [Number(invoiceId), amount]), [[target, "0.0200"]]);
  assert.deepEqual([applied.appliedAmount, applied.availableAmount, ...await f.balances(target)], ["0.0300", "0.0000", "0.0200", "4.9800"]);
  await assert.rejects(service.void(command({ version: applied.version, reason: why }, credit.id)), { code: "AP_CREDIT_HAS_ACTIVITY" });
  const unapplied = await service.unapply(command({ version: applied.version }, credit.id, { allocationId: applied.allocationId }));
  assert.deepEqual(await f.balances(target), ["0.0000", "5.0000"]);
  const smallTarget = await f.invoice();
  const reallocate = (invoiceId, amount) => service.allocate(command({ version: unapplied.version, invoiceId, amount }, credit.id));
  await assert.rejects(reallocate(target, "0.03"), { code: "AP_CREDIT_EXCEEDS_AVAILABLE" });
  await assert.rejects(reallocate(smallTarget, "0.02"), { code: "AP_ALLOCATION_EXCEEDS_OUTSTANDING" });
  assert.deepEqual(await f.balances(target), ["0.0000", "5.0000"]);
  assert.deepEqual(await f.balances(smallTarget), ["0.0200", "0.0100"]);
  const reapplied = await reallocate(target, "0.01");
  assert.deepEqual(await f.balances(target), ["0.0100", "4.9900"]);
  assert.equal(reapplied.availableAmount, "0.0100");
  const [history] = await h.db.query(
    "SELECT amount, status FROM ap_credit_applications WHERE credit_note_id = ? AND is_origin = 0 ORDER BY id", [credit.id]
  );
  assert.deepEqual(history.map(({ amount, status }) => [amount, status]), [["0.0200", "UNAPPLIED"], ["0.0100", "ACTIVE"]]);
  const restored = await service.unapply(command({ version: reapplied.version }, credit.id, { allocationId: reapplied.allocationId }));
  await h.db.execute("UPDATE ap_credit_notes SET refunded_amount = available_amount, available_amount = 0 WHERE id = ?", [credit.id]);
  await assert.rejects(service.void(command({ version: restored.version, reason: why }, credit.id)), { code: "AP_CREDIT_HAS_ACTIVITY" });
  await h.db.execute("UPDATE ap_credit_notes SET available_amount = refunded_amount, refunded_amount = 0 WHERE id = ?", [credit.id]);
  const voided = await service.void(command({ version: restored.version, reason: why }, credit.id));
  assert.deepEqual([voided.status, voided.appliedAmount, voided.availableAmount], ["VOID", "0.0000", "0.0000"]);
  assert.deepEqual(await f.balances(origin), ["0.0200", "0.0100"]);
  assert.equal((await service.confirm(command({ version: other.version }, other.id))).status, "CONFIRMED");
});

integrationTest("AP credit HTTP endpoints separate permissions and keep invoice cash allocations distinct", async (t) => {
  const f = await fixture(t);
  const invoiceId = await f.invoice({ total: "5.0000", allocated: "0.0000", outstanding: "5.0000" });
  const lineId = await f.line(invoiceId, 1, "5.0000");
  const base = "/api/v1/ap-credit-notes";
  const call = async (path, { user = manager, body, key = body?.eventId } = {}) => {
    const response = await fetch(h.url + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${user.token}`, ...(body ? { "Content-Type": "application/json", "Idempotency-Key": key } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json() };
  };
  const supplierCreditReference = `Credit_%!-${randomUUID().slice(0, 8)}`;
  const body = { eventId: randomUUID(), supplierCreditReference, ...f.draft(invoiceId, [{ invoiceLineId: lineId, amount: "2.00" }]) };
  assert.equal((await call(base, { user: viewer, body })).status, 403);
  assert.equal((await call(base, { body, key: randomUUID() })).status, 400);
  const created = await call(base, { body });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.data.id;
  assert.equal((await call(base, { body })).data.data.id, id);
  const confirmed = await call(`${base}/${id}/confirm`, { body: { eventId: randomUUID(), version: 1 } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const detail = await call(`${base}/${id}`, { user: viewer });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.deepEqual(detail.data.data.allowedActions, []);
  assert.deepEqual(detail.data.data.lines.map(({ invoiceLineId }) => invoiceLineId), [lineId]);
  const list = await call(`${base}?invoiceId=${invoiceId}&status=CONFIRMED`, { user: viewer });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.deepEqual(list.data.data.items.map(({ id: creditId }) => creditId), [id]);
  const search = async (q, supplierId = f.supplierId) => {
    const result = await call(`${base}?${new URLSearchParams({ q, supplierId, status: "CONFIRMED" })}`, { user: viewer });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.data.total, result.data.data.items.length);
    return result.data.data.items.map(({ id }) => id);
  };
  assert.deepEqual(await search(detail.data.data.number), [id]);
  assert.deepEqual(await search(supplierCreditReference), [id]);
  assert.deepEqual(await search("Credit%"), []);
  assert.deepEqual(await search(supplierCreditReference, f.supplierId + 1), []);
  const invoice = await call(`/api/v1/ap-invoices/${invoiceId}`, { user: viewer });
  assert.equal(invoice.status, 200, JSON.stringify(invoice.data));
  assert.deepEqual(invoice.data.data.allocations, []);
  assert.deepEqual(invoice.data.data.creditAllocations.map(({ creditNoteId, isOrigin, amount }) => [creditNoteId, isOrigin, amount]), [[id, true, "2.0000"]]);
});

integrationTest("AP invoice void also detects confirmed credits without an origin allocation", async (t) => {
  const f = await fixture(t);
  const invoiceId = await f.invoice({ total: "1.0000", allocated: "1.0000", outstanding: "0.0000" });
  const lineId = await f.line(invoiceId, 1, "1.0000");
  const credit = await service.create(command(f.draft(invoiceId, [{ invoiceLineId: lineId, amount: "1.00" }])));
  assert.equal((await service.confirm(command({ version: credit.version }, credit.id))).appliedAmount, "0.0000");
  await h.db.execute("UPDATE ap_invoices SET allocated_amount = 0, outstanding_amount = total_amount WHERE id = ?", [invoiceId]);
  const get = async (path) => {
    const response = await fetch(h.url + path, { headers: { Authorization: `Bearer ${manager.token}` } });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.data;
  };
  const detail = await get(`/api/v1/ap-invoices/${invoiceId}`);
  const list = await get(`/api/v1/ap-invoices?supplierId=${f.supplierId}`);
  assert.deepEqual(list.items.find(({ id }) => id === invoiceId).allowedActions, detail.allowedActions);
  assert.deepEqual(detail.allowedActions, []);
  await assert.rejects(apInvoiceService(h.application.services).void(command({ version: 1, reason: why }, credit.id, { invoiceId })),
    { code: "AP_INVOICE_HAS_ALLOCATIONS" });
});

integrationTest("A deadlock reported while writing AP credit lines rolls back the header and event, allowing retry", async (t) => {
  const f = await fixture(t);
  const invoiceId = await f.invoice({ total: "1.0000", allocated: "0.0000", outstanding: "1.0000" });
  const lineId = await f.line(invoiceId, 1, "1.0000");
  const failure = makeService({
    withTransaction: (work, options) => h.db.withTransaction((tx) => work({
      query(sql, args) {
        if (sql.startsWith("INSERT INTO ap_credit_note_lines")) throw Object.assign(new Error("test deadlock"), { code: "ER_LOCK_DEADLOCK" });
        return tx.query(sql, args);
      },
      execute: (sql, args) => tx.execute(sql, args)
    }), options)
  });
  const request = command(f.draft(invoiceId, [{ invoiceLineId: lineId, amount: "1.00" }]));
  await assert.rejects(failure.create(request), { code: "CONCURRENT_OPERATION", statusCode: 409 });
  const [[counts]] = await h.db.query(`
    SELECT (SELECT COUNT(*) FROM ap_credit_notes WHERE invoice_id = ?) AS credits,
           (SELECT COUNT(*) FROM ap_operation_requests WHERE event_id = ?) AS operations
  `, [invoiceId, request.input.eventId]);
  assert.deepEqual(counts, { credits: 0, operations: 0 });
  assert.equal((await service.create(request)).replayed, false);
});
