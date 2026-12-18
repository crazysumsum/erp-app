import { hashPassword } from "../../src/modules/user/passwordHash.js";
import { lockApPayment, updateApPayment } from "../../src/modules/unallocatedRefundFunds.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { parse } from "csv-parse/sync";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

const password = randomUUID();
const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const base = "/api/v1/ap-payments";
let shared;
let application;
const identities = [];

after(async () => {
  if (!application) return;
  const db = application.services.require("mysqldatabase");
  try {
    for (const { userId, roleId } of identities) {
      if (userId) {
        await db.query("DELETE FROM user_roles WHERE user_id = ?", [userId]);
        await db.query("DELETE FROM fr_token_versions WHERE subject = ?", [String(userId)]);
        await db.query("DELETE FROM users WHERE id = ?", [userId]);
      }
      await db.query("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
      await db.query("DELETE FROM roles WHERE id = ?", [roleId]);
    }
  } finally {
    await application.shutdown("ap_integration_complete");
  }
});

function fixture() {
  return shared ??= setup();
}

async function setup() {
  const source = defaultConfigurationSource();
  application = await createApplication({ configurationSource: {
    ...source, application: { ...source.application, port: 0 },
    requestLimiter: { ...source.requestLimiter, maxRequestsPerIpPerWindow: 100 }
  } });
  const db = application.services.require("mysqldatabase");
  const time = application.services.require("time");
  const tag = randomUUID().replaceAll("-", "").slice(0, 12);
  const now = time.nowMs(), today = time.fileDate(time.at(now));
  const insert = async (table, columns) => Number((await db.query(`INSERT INTO ${table} SET ?`, [columns]))[0].insertId);

  const person = async (role, permissions) => {
    const name = `ap_${role}_${tag}`;
    const roleId = await insert("roles", { name, created_at: now });
    const identity = { roleId };
    identities.push(identity);
    for (const permission of permissions) {
      await db.query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [roleId, permission]);
    }
    const userId = await insert("users", { username: name, password_hash: await hashPassword(password), display_name: name, created_at: now, updated_at: now });
    identity.userId = userId;
    await db.query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
    const version = await application.services.require("tokenRevocation").currentVersion(String(userId));
    const claims = { sub: String(userId), roles: [name], permissions };
    const token = await application.services.require("jwt").issue({ roles: claims.roles, permissions }, {
      subject: claims.sub, version, authTime: Math.floor(now / 1000)
    });
    return { claims, token };
  };
  const payer = await person("payer", ["ap.payment.mgmt", "ap.view"]);
  const viewer = await person("viewer", ["ap.view"]);
  const invoiceManager = await person("biller", ["ap.invoice.mgmt"]);
  const { url } = await application.start();

  const request = async (path, { token = payer.token, input, key = input?.eventId } = {}) => {
    if (input && path.endsWith("/void")) input = { password, ...input };
    const response = await fetch(url + path, {
      method: input ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(input ? { "Content-Type": "application/json", "Idempotency-Key": key } : {})
      },
      body: input ? JSON.stringify(input) : undefined
    });
    const body = await response.json();
    return { status: response.status, body };
  };
  const post = (path, fields, options) => request(base + path, { input: { eventId: randomUUID(), ...fields }, ...options });
  const day = (offset) => new Date(Date.parse(`${today}T00:00:00.000Z`) + offset * 86400000).toISOString().slice(0, 10);
  let nextSupplier = 0, nextInvoice = 0;
  const supplier = async (status = "active") => {
    const code = `AP-${tag}-${++nextSupplier}`;
    const id = await insert("suppliers", { supplier_code: code, supplier_code_key: code.toLowerCase(), supplier_name: code,
      supplier_name_key: code.toLowerCase(), status, default_currency_code: "HKD", created_at: now, updated_at: now });
    return { id, code };
  };
  const invoice = (party, total, { due = 0, status = "CONFIRMED", currency = "HKD" } = {}) => {
    const number = `AP-${tag}-${++nextInvoice}`;
    return insert("ap_invoices", {
      invoice_number: status === "DRAFT" ? null : number, status, supplier_id: party.id,
      supplier_code_snapshot: party.code, supplier_name_snapshot: party.code, currency_code: currency,
      currency_decimal_places: 2, supplier_invoice_number: number, invoice_date: day(Math.min(due, 0) - 1),
      due_date: day(due), total_amount: total, outstanding_amount: total, created_by_label: "fixture", created_at: now, updated_at: now
    });
  };
  const draft = (party, amount, fields = {}, options) => post("", {
    supplierId: party.id, currencyCode: "HKD", paymentDate: today, amount, paymentMethod: "BANK_TRANSFER", reference: "AP-test-transfer", ...fields
  }, options);
  const read = (id, options) => request(`${base}/${id}`, options);
  const aging = (party) => request(`/api/v1/ap-aging?supplierId=${party.id}`);
  return { db, url, request, post, payer, viewer: viewer.token, invoiceManager: invoiceManager.token, today, day, supplier, invoice, draft, read, aging };
}

function ok(result) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.data;
}

function error(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (code) assert.equal(result.body.error.code, code);
}

integrationTest("AP records payment against an archived supplier, replays commands, and retains void history", async () => {
  const f = await fixture();
  const party = await f.supplier("archived");
  const invoice = await f.invoice(party, "217.5000");
  const eventId = randomUUID();
  const created = ok(await f.draft(party, "217.50", { eventId, reference: "WIRE-1" }));
  assert.deepEqual([created.status, created.version, created.number, created.replayed], ["DRAFT", 1, null, false]);
  assert.deepEqual(ok(await f.draft(party, "217.50", { eventId, reference: "WIRE-1" })), created);
  const { apPaymentService } = await import("../../src/handlers/accounts-payable/apSchemas.js");
  const service = apPaymentService(application.services);
  const input = { eventId, supplierId: party.id, currencyCode: "HKD", paymentDate: f.today,
    amount: "217.50", paymentMethod: "BANK_TRANSFER", reference: "WIRE-1" };
  assert.deepEqual(await service.create({ claims: f.payer.claims, input }), { ...created, replayed: true });
  await assert.rejects(service.create({ claims: f.payer.claims, input: { ...input, amount: "217.51" } }), { code: "AP_EVENT_CONFLICT" });
  // FR-028: resend the confirmation itself, through HTTP and the business command ledger.
  const confirmation = { eventId: randomUUID(), version: 1 };
  const confirm = () => f.post(`/${created.id}/confirm`, confirmation);
  const confirmed = ok(await confirm());
  assert.match(confirmed.number, /^PMT-\d{4}-\d{6}$/u);
  assert.deepEqual(ok(await confirm()), confirmed);
  assert.deepEqual(await service.confirm({ claims: f.payer.claims, input: confirmation, paymentId: created.id }),
    { ...confirmed, replayed: true });
  const [[{ payment_number: number, version }]] = await f.db.query("SELECT payment_number, version FROM ap_payments WHERE id = ?", [created.id]);
  const [[counts]] = await f.db.query(`
    SELECT (SELECT COUNT(*) FROM ap_operation_requests WHERE event_id = ? AND command_type = 'CONFIRM_PAYMENT' AND completed_at IS NOT NULL) AS commands,
           (SELECT COUNT(*) FROM ap_audit_logs WHERE target_id = ? AND action = 'payment.confirmed' AND outcome = 'SUCCEEDED') AS confirmations
  `, [confirmation.eventId, created.id]);
  assert.deepEqual([number, Number(version), Number(counts.commands), Number(counts.confirmations)],
    [confirmed.number, confirmed.version, 1, 1]);
  const allocated = ok(await f.post(`/${created.id}/allocations`, {
    version: 2, allocations: [{ invoiceId: invoice, amount: "217.50" }]
  }));
  error(await f.post(`/${created.id}/void`, { version: 3, reason: "duplicate transfer" }), 409, "AP_PAYMENT_HAS_ALLOCATIONS");
  ok(await f.post(`/${created.id}/allocations/${allocated.allocationIds[0]}/unapply`, { version: 3 }));
  ok(await f.post(`/${created.id}/void`, { version: 4, reason: "duplicate transfer" }));
  const detail = ok(await f.read(created.id));
  assert.deepEqual([detail.status, detail.number, detail.amount, detail.availableAmount, detail.allocations[0].status],
    ["VOID", confirmed.number, "217.5000", "0.0000", "UNAPPLIED"]);
  assert.equal(ok(await f.request(`${base}?supplierId=${party.id}&status=VOID&q=WIRE`)).total, 1);
});

integrationTest("AP rechecks debt and supplier eligibility when creating and confirming a payment", async () => {
  const f = await fixture();
  const supplier = await f.supplier("archived");
  await f.invoice(supplier, "10.0000", { status: "DRAFT" });
  await f.db.query("INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES ('XAP', 'AP synthetic FX', 2, 'ACTIVE', 1, 1, 1) ON DUPLICATE KEY UPDATE code = code");
  await f.invoice(supplier, "20.0000", { currency: "XAP" });
  error(await f.draft(supplier, "30.00"), 409, "AP_PREPAYMENT_REQUIRES_ACTIVE_SUPPLIER");
  const debt = await f.invoice(supplier, "10.0000");
  const payment = ok(await f.draft(supplier, "30.00"));

  await f.db.query("UPDATE ap_invoices SET outstanding_amount = 0, allocated_amount = total_amount WHERE id = ?", [debt]);
  error(await f.post(`/${payment.id}/confirm`, { version: 1 }), 409, "AP_PREPAYMENT_REQUIRES_ACTIVE_SUPPLIER");
  const unchanged = ok(await f.read(payment.id));
  assert.deepEqual([unchanged.status, unchanged.version, unchanged.number], ["DRAFT", 1, null]);

  await f.db.query("UPDATE ap_invoices SET outstanding_amount = total_amount, allocated_amount = 0 WHERE id = ?", [debt]);
  for (const status of ["suspended", "blocked", "archived"]) {
    await f.db.query("UPDATE suppliers SET status = ? WHERE id = ?", [status, supplier.id]);
    const draft = status === "archived" ? payment : ok(await f.draft(supplier, "30.00"));
    const confirmed = ok(await f.post(`/${draft.id}/confirm`, { version: 1 }));
    assert.equal(confirmed.status, "CONFIRMED");
    assert.equal(ok(await f.read(draft.id)).availableAmount, "30.0000");
  }
});

integrationTest("AP allocation is atomic across invoices and later spends prepayments by supplier and currency", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const other = await f.supplier();
  const a = await f.invoice(party, "225.0000", { due: -30 });
  const b = await f.invoice(party, "100.0000", { due: -31 });
  const wrongSupplier = await f.invoice(other, "100.0000");
  const code = "XAP";
  await f.db.query("INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES (?, 'AP synthetic FX', 2, 'ACTIVE', 1, 1, 1) ON DUPLICATE KEY UPDATE code = code", [code]);
  const wrongCurrency = await f.invoice(party, "100.0000", { currency: code });
  const { id } = ok(await f.draft(party, "325.00"));
  ok(await f.post(`/${id}/confirm`, { version: 1 }));
  const apply = (version, allocations) => f.post(`/${id}/allocations`, { version, allocations });
  error(await apply(2, [{ invoiceId: a, amount: "225.00" }, { invoiceId: wrongSupplier, amount: "10.00" }]), 409, "AP_PARTY_MISMATCH");
  error(await apply(2, [{ invoiceId: wrongCurrency, amount: "10.00" }]), 409, "AP_PARTY_MISMATCH");
  assert.equal(ok(await f.read(id)).allocations.length, 0);
  const hkdAging = () => f.request(`/api/v1/ap-aging?supplierId=${party.id}&currencyCode=HKD`);
  assert.deepEqual(ok(await hkdAging()).items.map((row) => [row.days1To30, row.days31To60]),
    [["225.0000", "100.0000"]]);
  assert.deepEqual(new Set(ok(await f.aging(party)).totals.map((row) => row.currencyCode)), new Set(["HKD", code]));
  const partly = ok(await apply(2, [{ invoiceId: b, amount: "75.00" }, { invoiceId: a, amount: "225.00" }]));
  assert.equal(partly.availableAmount, "25.0000");
  assert.equal(ok(await hkdAging()).items[0].total, "25.0000");
  const last = ok(await apply(3, [{ invoiceId: b, amount: "25.00" }]));
  assert.equal(last.availableAmount, "0.0000");
  assert.deepEqual(ok(await hkdAging()).items, []);
  error(await apply(3, [{ invoiceId: b, amount: "1.00" }]), 409, "VERSION_CONFLICT");

  // FR-030: issue a new invoice after confirming a prepayment, then spend the available balance.
  const advance = ok(await f.draft(party, "10.00"));
  const confirmedAdvance = ok(await f.post(`/${advance.id}/confirm`, { version: advance.version }));
  assert.equal(ok(await f.read(advance.id)).availableAmount, "10.0000");
  assert.deepEqual(ok(await hkdAging()).items, []);
  const invoicePost = (path, fields) => f.request("/api/v1/ap-invoices" + path, {
    input: { eventId: randomUUID(), ...fields }, token: f.invoiceManager
  });
  const futureInvoice = ok(await invoicePost("", {
    supplierId: party.id, currencyCode: "HKD", supplierInvoiceNumber: randomUUID(),
    invoiceDate: f.today, dueDate: f.today, supplierTotalAmount: "10.00", noPoReason: "Services billed after prepayment",
    expenses: [{ description: "Prepaid services", lineAmount: "10.00" }]
  }));
  const postedInvoice = ok(await invoicePost(`/${futureInvoice.id}/confirm`, { version: futureInvoice.version }));
  assert.equal(postedInvoice.status, "CONFIRMED");
  const allocatedAdvance = ok(await f.post(`/${advance.id}/allocations`, {
    version: confirmedAdvance.version, allocations: [{ invoiceId: postedInvoice.id, amount: "10.00" }]
  }));
  const readAdvance = ok(await f.read(advance.id));
  const readInvoice = ok(await f.request(`/api/v1/ap-invoices/${postedInvoice.id}`));
  assert.deepEqual([allocatedAdvance.availableAmount, readAdvance.allocations.map(({ invoiceId, amount }) => [invoiceId, amount]),
    readInvoice.allocatedAmount, readInvoice.outstandingAmount],
  ["0.0000", [[postedInvoice.id, "10.0000"]], "10.0000", "0.0000"]);
  assert.deepEqual(ok(await hkdAging()).items, []);
});

integrationTest("two payments competing for the same open invoice cannot allocate it twice", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const invoiceId = await f.invoice(party, "20.0000");
  const first = ok(await f.draft(party, "20.00"));
  const second = ok(await f.draft(party, "20.00"));
  for (const { id } of [first, second]) ok(await f.post(`/${id}/confirm`, { version: 1 }));
  const results = await Promise.all([first, second].map(({ id }) => f.post(`/${id}/allocations`, {
    version: 2, allocations: [{ invoiceId, amount: "20.00" }]
  })));
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  error(results.find(({ status }) => status === 409), 409, "AP_ALLOCATION_EXCEEDS_OUTSTANDING");
  assert.deepEqual(ok(await f.aging(party)).items, []);
  const [[stored]] = await f.db.query("SELECT id, payment_id FROM ap_payment_allocations WHERE invoice_id = ?", [invoiceId]);
  const withoutAllocation = [first, second].find(({ id }) => id !== Number(stored.payment_id));
  const before = ok(await f.read(withoutAllocation.id));
  const unapply = (allocationId) => f.post("/" + withoutAllocation.id + "/allocations/" + allocationId + "/unapply", { version: before.version });
  const foreign = await unapply(stored.id);
  const missing = await unapply(Number.MAX_SAFE_INTEGER);
  error(foreign, 404, "AP_ALLOCATION_NOT_FOUND");
  assert.deepEqual([missing.status, missing.body.error], [foreign.status, foreign.body.error]);
  assert.deepEqual(ok(await f.read(withoutAllocation.id)), before);
  const [[{ allocations }]] = await f.db.query("SELECT COUNT(*) AS allocations FROM ap_payment_allocations WHERE invoice_id = ? AND status = 'ACTIVE'", [invoiceId]);
  assert.equal(Number(allocations), 1);
});

integrationTest("AP payment permissions, currency precision and aging totals above a single document limit", async () => {
  const f = await fixture();
  const party = await f.supplier();
  error(await f.draft(party, "10.00", {}, { token: f.viewer }), 403);
  error(await f.draft(party, "10.00", {}, { token: f.invoiceManager }), 403);
  error(await f.request(base, { token: f.invoiceManager }), 403);
  error(await f.draft(party, "10.001"), 400, "AP_INPUT_INVALID");
  error(await f.draft(party, "10", { paymentDate: f.day(1) }), 409, "AP_DATE_IN_FUTURE");
  const draft = ok(await f.draft(party, "30.00"));
  ok(await f.post(`/${draft.id}/cancel`, { version: 1 }));
  assert.deepEqual(ok(await f.read(draft.id, { token: f.viewer })).allowedActions, []);
  await f.invoice(party, "999999999999999.9900", { due: -61 });
  await f.invoice(party, "999999999999999.9900", { due: -91 });
  const report = ok(await f.aging(party));
  assert.deepEqual(report.items.map((row) => [row.days61To90, row.over90, row.total]),
    [["999999999999999.9900", "999999999999999.9900", "1999999999999999.9800"]]);
  assert.equal(report.totals[0].total, "1999999999999999.9800");
});

integrationTest("AP requires method evidence for new payments and blocks legacy drafts from taking a number without it", async () => {
  const f = await fixture();
  const party = await f.supplier();
  for (const method of ["BANK_TRANSFER", "CHEQUE"]) {
    const result = await f.draft(party, "20.00", { paymentMethod: method, reference: "   " });
    error(result, 400, "AP_INPUT_INVALID");
    assert.equal(result.body.error.details.field, "reference");
  }
  const missingOther = await f.draft(party, "20.00", { paymentMethod: "OTHER", notes: " \n " });
  error(missingOther, 400, "AP_INPUT_INVALID");
  assert.equal(missingOther.body.error.details.field, "notes");

  const old = ok(await f.draft(party, "20.00"));
  await f.db.query("UPDATE ap_payments SET reference = '' WHERE id = ?", [old.id]);
  error(await f.post(`/${old.id}/confirm`, { version: 1 }), 400, "AP_INPUT_INVALID");
  assert.deepEqual(ok(await f.read(old.id)).number, null);
  ok(await f.post(`/${old.id}/cancel`, { version: 1 }));
  const cash = ok(await f.draft(party, "20.00", { paymentMethod: "CASH", reference: "" }));
  assert.match(ok(await f.post(`/${cash.id}/confirm`, { version: 1 })).number, /^PMT-/u);
  const other = ok(await f.draft(party, "20.00", { paymentMethod: "OTHER", reference: "", notes: "Supplier credit transfer" }));
  assert.match(ok(await f.post(`/${other.id}/confirm`, { version: 1 })).number, /^PMT-/u);
});

integrationTest("AP payment detail keeps one read snapshot across a concurrent allocation commit", async () => {
  const f = await fixture();
  const party = await f.supplier();
  const invoiceId = await f.invoice(party, "25.0000");
  const { id } = ok(await f.draft(party, "25.00"));
  ok(await f.post(`/${id}/confirm`, { version: 1 }));
  const { ApInquiryService } = await import("../../src/modules/accounts-payable/ApInquiryService.js");
  const context = application.services.require("context");
  let committed = false;
  const interleave = (connection) => ({
    async query(sql, args) {
      const result = await connection.query(sql, args);
      if (!committed && sql.includes("FROM ap_payments")) {
        ok(await f.post(`/${id}/allocations`, { version: 2, allocations: [{ invoiceId, amount: "25.00" }] }));
        committed = true;
      }
      return result;
    }
  });
  const database = {
    ...interleave(f.db),
    withTransaction: (work, options) => context.storage.run({ databaseTransaction: null },
      () => f.db.withTransaction((tx) => work(interleave(tx)), options))
  };
  const inquiry = new ApInquiryService({ database, time: application.services.require("time") });
  const before = await inquiry.getPayment({ claims: f.payer.claims, id });
  assert.equal(committed, true);
  assert.deepEqual([before.allocatedAmount, before.allocations.length, before.allowedActions.includes("void")], ["0.0000", 0, true]);
  const after = ok(await f.read(id));
  assert.deepEqual([after.allocatedAmount, after.allocations.length, after.allowedActions.includes("void")], ["25.0000", 1, false]);
});


integrationTest("AP aging CSV matches the two filters and protects supplier names from formula interpretation", async () => {
  const f = await fixture(), party = await f.supplier();
  const other = await f.supplier();
  const invoice = await f.invoice(party, "100.0000", { due: -45 });
  await f.db.query("UPDATE ap_invoices SET supplier_name_snapshot = ? WHERE id = ?", ["\t@TEST(1,2)", invoice]);
  await f.db.query("INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES ('XAP', 'AP synthetic FX', 2, 'ACTIVE', 1, 1, 1) ON DUPLICATE KEY UPDATE code = code");
  await f.invoice(party, "15.0000", { currency: "XAP" });
  await f.invoice(other, "325.0000");
  const exportCsv = (query, token) => fetch(f.url + "/api/v1/ap-aging/export" + query, {
    headers: token ? { Authorization: "Bearer " + token } : {}
  });
  const query = `?supplierId=${party.id}&currencyCode=HKD`;
  const response = await exportCsv(query, f.viewer);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/csv/u);
  assert.match(response.headers.get("content-disposition"), /ap-aging-\d{4}-\d{2}-\d{2}\.csv/u);
  assert.match(response.headers.get("cache-control"), /no-store/u);
  assert.deepEqual(parse(await response.text(), { bom: true }), [
    ["asOfDate", "rowType", "supplierCode", "supplierName", "currencyCode", "invoiceCount", "notDue", "days1To30", "days31To60", "days61To90", "over90", "total"],
    [f.today, "detail", party.code, "'\t@TEST(1,2)", "HKD", "1", "0.0000", "0.0000", "100.0000", "0.0000", "0.0000", "100.0000"],
    [f.today, "currencyTotal", "", "", "HKD", "1", "0.0000", "0.0000", "100.0000", "0.0000", "0.0000", "100.0000"]
  ]);
  for (const [token, status] of [[f.invoiceManager, 403], [undefined, 401]]) {
    const denied = await exportCsv(query, token);
    assert.equal(denied.status, status);
    await denied.arrayBuffer();
  }
  const empty = await exportCsv(`?supplierId=${party.id}&currencyCode=ZZZ`, f.viewer);
  assert.equal(empty.status, 200);
  assert.equal(parse(await empty.text(), { bom: true }).length, 1);
});

integrationTest("AP payment refunds share the locked balance, preserve allocations and guard void", async () => {
  const f = await fixture(), party = await f.supplier();
  const draft = ok(await f.draft(party, "100"));
  const { id } = ok(await f.post(`/${draft.id}/confirm`, { version: 1 }));
  const read = async () => ok(await f.read(id));
  const before = await read();
  const refundId = await f.db.withTransaction(async tx => {
    const source = await lockApPayment(tx, id);
    assert.equal(source.refunded_amount, "0.0000");
    const change = { refunded_amount: "25.0000", available_amount: "75.0000" };
    const updated = await updateApPayment(tx, source, change, Date.now());
    assert.equal(updated.version, before.version + 1);
    await assert.rejects(updateApPayment(tx, source, change, Date.now()), { code: "CONCURRENT_OPERATION" });
    const [refund] = await tx.query("INSERT INTO ap_supplier_refunds SET ?", [{
      status: "CONFIRMED", payment_id: id, supplier_id: party.id, currency_code: "HKD", refund_date: f.today,
      amount: "25.00", payment_method: "CASH", created_by_label: "fixture", created_at: Date.now(), updated_at: Date.now()
    }]);
    return refund.insertId;
  });
  const after = await read();
  assert.deepEqual([after.refundedAmount, after.availableAmount, after.allocatedAmount, after.allowedActions.includes("void")],
    ["25.0000", "75.0000", before.allocatedAmount, false]);
  const blocked = await f.post(`/${id}/void`, { version: after.version, reason: "synthetic void" });
  assert.deepEqual([blocked.status, blocked.body.error.code], [409, "AP_PAYMENT_HAS_REFUNDS"]);
  const invoiceId = await f.invoice(party, "100.0000");
  const excess = await f.post(`/${id}/allocations`, { version: after.version, allocations: [{ invoiceId, amount: "75.01" }] });
  assert.deepEqual([excess.status, excess.body.error.code], [409, "AP_ALLOCATION_EXCEEDS_AVAILABLE"]);
  const applied = ok(await f.post(`/${id}/allocations`, { version: after.version, allocations: [{ invoiceId, amount: "75" }] }));
  const exhausted = await read();
  assert.deepEqual([exhausted.availableAmount, exhausted.allocatedAmount, exhausted.refundedAmount], ["0.0000", "75.0000", "25.0000"]);
  ok(await f.post(`/${id}/allocations/${applied.allocationIds[0]}/unapply`, { version: exhausted.version }));
  const released = await read();
  assert.deepEqual([released.availableAmount, released.allocatedAmount, released.refundedAmount], ["75.0000", "0.0000", "25.0000"]);
  await f.db.withTransaction(async tx => {
    const source = await lockApPayment(tx, id);
    await tx.query("UPDATE ap_supplier_refunds SET status = 'VOID' WHERE id = ?", [refundId]);
    await updateApPayment(tx, source, { available_amount: "100.0000", refunded_amount: "0.0000" }, Date.now());
  });
  const restored = await read();
  assert.deepEqual([restored.availableAmount, restored.refundedAmount, restored.version], ["100.0000", "0.0000", before.version + 4]);
  assert.ok(restored.allowedActions.includes("void"));
});
