import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { customerCredit, originalFunds, supplierCredit } from "../refunds/refundCreditFixture.js";
import { arHttpFixture, failure } from "../ar/arHttpFixture.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function refundUser(f, user, permissions) {
  const subject = String(user.id);
  await f.db.query("DELETE rp FROM role_permissions rp JOIN user_roles ur ON ur.role_id = rp.role_id WHERE ur.user_id = ?", [subject]);
  await f.db.query(`INSERT INTO role_permissions (role_id, permission_id)
    SELECT ur.role_id, p.id FROM user_roles ur JOIN permissions p ON p.name IN (?) WHERE ur.user_id = ?`, [permissions, subject]);
  const services = f.application.services, version = await services.require("tokenRevocation").currentVersion(subject);
  return services.require("jwt").issue({ roles: user.claims.roles, permissions },
    { subject, version, authTime: Math.floor(Date.now() / 1000) });
}

integrationTest("direct refund confirmation rejects a mismatched receipt refund total without partial writes", async () => {
  const f = await arHttpFixture();
  const token = await refundUser(f, f.outsider, ["ar.view", "ar.refund.mgmt"]);
  const source = await originalFunds(f, "ar");
  const draft = f.ok(await f.send("/api/v1/ar-refunds", { token, body: {
    eventId: randomUUID(), receiptId: source.id, refundDate: f.today, amount: "2.50", paymentMethod: "CHEQUE"
  } }));
  // Preserve the receipt's amount check, but no confirmed refund accounts for this dollar.
  await f.db.query("UPDATE ar_receipts SET refunded_amount = 1, available_amount = 9 WHERE id = ?", [source.id]);
  const eventId = randomUUID();
  const snapshot = async () => ({
    receipt: (await f.db.query("SELECT * FROM ar_receipts WHERE id = ?", [source.id]))[0],
    refund: (await f.db.query("SELECT * FROM ar_refunds WHERE receipt_id = ? ORDER BY id", [source.id]))[0],
    audit: (await f.db.query("SELECT * FROM ar_audit_logs WHERE target_type = 'REFUND' AND target_id = ? ORDER BY id", [draft.id]))[0],
    operation: (await f.db.query("SELECT * FROM ar_operation_requests WHERE event_id = ?", [eventId]))[0]
  });
  const before = await snapshot();
  assert.equal(before.receipt[0].refunded_amount, "1.0000");
  assert.equal(before.refund[0].status, "DRAFT");
  const response = await f.send(`/api/v1/ar-refunds/${draft.id}/confirm`, { token, body: { eventId, version: draft.version } });
  assert.deepEqual(failure(response).slice(0, 2), [409, "REFUND_BALANCE_CONFLICT"]);
  assert.deepEqual(await snapshot(), before);
  await f.db.query("UPDATE ar_receipts SET refunded_amount = 0, available_amount = 10 WHERE id = ?", [source.id]);
});

for (const [side, base, number, makeCredit] of [
  ["AR", "/api/v1/ar-refunds", /^RFD-\d{4}-\d{6}$/u, customerCredit],
  ["AP", "/api/v1/ap-supplier-refunds", /^SRF-\d{4}-\d{6}$/u, supplierCredit]
]) {
  integrationTest(`${side} refund API creates from a real credit, serializes confirmations, and restores funds on void`, async () => {
    const f = await arHttpFixture();
    const area = side.toLowerCase();
    const token = await refundUser(f, f.outsider, [`${area}.view`, `${area}.credit.mgmt`, `${area}.refund.mgmt`]);
    const viewer = await refundUser(f, f.viewer, [`${area}.view`]);
    const post = (path, data, { auth = token, eventId = randomUUID() } = {}) => f.send(path, { token: auth, body: { eventId, ...data } });
    const get = (path, auth = token) => f.send(path, { token: auth });
    const { credit, partyKey, partyId, currency } = await makeCredit(f, post, get);
    const original = f.ok(await credit());
    assert.equal(original.availableAmount, "10.0000");
    const fields = { creditNoteId: original.id, refundDate: f.today, amount: "7.50", paymentMethod: "CHEQUE", reference: "Synthetic reference" };

    assert.equal((await post(base, fields, { auth: "" })).status, 401);
    assert.equal((await post(base, fields, { auth: viewer })).status, 403);
    assert.deepEqual(failure(await post(base, { ...fields, amount: "7.501" })), [400, "REFUND_INPUT_INVALID", "amount"]);
    const cancelled = f.ok(await post(base, fields));
    assert.equal(f.ok(await post(`${base}/${cancelled.id}/cancel`, { version: 1 })).status, "CANCELLED");

    const first = f.ok(await post(base, fields)), second = f.ok(await post(base, fields));
    assert.equal(f.ok(await credit()).availableAmount, "10.0000");
    const choices = [first, second].map(draft => ({ path: `${base}/${draft.id}`, eventId: randomUUID() }));
    const confirm = ({ path, eventId }) => post(path + "/confirm", { version: 1 }, { eventId });
    const attempts = await Promise.all(choices.map(confirm));
    assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409]);
    assert.equal(attempts.find(result => result.status === 409).body.error.code, "REFUND_EXCEEDS_CREDIT");
    const winnerIndex = attempts.findIndex(result => result.status === 200);
    const winner = f.ok(attempts[winnerIndex]), { path } = choices[winnerIndex];
    assert.match(winner.number, number);
    assert.deepEqual(f.ok(await confirm(choices[winnerIndex])), winner);
    const atConfirmation = f.ok(await credit());
    assert.deepEqual([atConfirmation.availableAmount, atConfirmation.refundedAmount], ["2.5000", "7.5000"]);

    const detail = f.ok(await get(path));
    assert.deepEqual([detail[partyKey], detail.currencyCode, detail.amount, detail.reference, detail.creditNoteId], [partyId, currency, "7.5000", fields.reference, original.id]);
    assert.deepEqual(detail.allowedActions, ["void"]);
    assert.deepEqual(f.ok(await get(path, viewer)).allowedActions, []);
    assert.equal((await get(path, "")).status, 401);
    const [[audit]] = await f.db.query(`SELECT COUNT(*) AS count FROM ${area}_audit_logs WHERE target_type = 'REFUND'
      AND target_id = ? AND action = 'refund.confirmed'`, [winner.id]);
    assert.equal(Number(audit.count), 1);
    const list = f.ok(await get(`${base}?creditNoteId=${original.id}&status=CONFIRMED`));
    assert.deepEqual(list.items.map(item => item.id), [winner.id]);
    assert.deepEqual(failure(await post(path + "/void", { version: 1, reason: "Synthetic correction" })).slice(0, 2), [409, "VERSION_CONFLICT"]);
    const voided = f.ok(await post(path + "/void", { version: winner.version, reason: "Synthetic correction" }));
    assert.deepEqual([voided.status, voided.number], ["VOID", winner.number]);
    const restored = f.ok(await credit());
    assert.deepEqual([restored.availableAmount, restored.refundedAmount], ["10.0000", "0.0000"]);
  });

  integrationTest(`${side} direct refund shares funds with allocations and restores only its own source on void`, async () => {
    const f = await arHttpFixture(), area = side.toLowerCase();
    const customer = side === "AR", type = customer ? "receipt" : "payment", key = `${type}Id`;
    const token = await refundUser(f, f.outsider, [`${area}.view`, `${area}.refund.mgmt`]);
    const clerk = await refundUser(f, f.clerk, [`${area}.view`, `${area}.${type}.mgmt`]);
    const get = async (path, auth = token) => f.ok(await f.send(path, { token: auth }));
    const post = (path, fields, auth = token) => f.send(path, { token: auth, body: { eventId: randomUUID(), ...fields } });
    const source = await originalFunds(f, area);
    const [{ insertId: invoiceId }] = await f.db.query(`INSERT INTO ${area}_invoices SET ?`, [{
      ...source.header, invoice_number: source.code, invoice_date: f.today, due_date: f.today,
      total_amount: "10.0000", outstanding_amount: "10.0000", ...(customer ? {} : { supplier_invoice_number: source.code })
    }]);
    const aging = () => get(`/api/v1/${area}-aging?${customer ? "customerId" : "supplierId"}=${source.partyId}`);
    const before = await aging();
    const fields = { [key]: source.id, refundDate: f.today, amount: "7.50", paymentMethod: "CHEQUE" };
    assert.equal((await post(base, fields, clerk)).status, 403);
    assert.equal((await post(base, { ...fields, creditNoteId: source.id })).status, 400);
    assert.equal((await post(base, { ...fields, amount: "7.501" })).status, 400);
    assert.equal(failure(await f.send(`${base}?${key}=${source.id}&creditNoteId=${source.id}`, { token }))[1], "REFUND_INPUT_INVALID");
    const draft = f.ok(await post(base, fields)), path = `${base}/${draft.id}`;
    const detail = await get(path);
    assert.deepEqual([detail.creditNoteId, detail.creditNoteNumber, detail[key], detail[`${type}Number`], detail.partyName],
      [null, null, source.id, source.number, source.code]);
    assert.deepEqual((await get(path, clerk)).allowedActions, []);
    const list = await get(`${base}?${key}=${source.id}`);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].id, draft.id);
    assert.ok((await get(`${base}?creditNoteId=${source.id}`)).items.every(row => row[key] === null));
    assert.equal((await get(source.path)).availableAmount, "10.0000");

    // Inject a failure at the audit write, after both balances and the refund have been written.
    const transaction = f.db.withTransaction;
    const method = customer ? "execute" : "query";
    let failedAudit = false;
    f.db.withTransaction = (work, options) => transaction.call(f.db, async (tx, context) => {
      const send = tx[method].bind(tx);
      tx[method] = (sql, ...args) => {
        if (sql.startsWith(`INSERT INTO ${area}_audit_logs`)) {
          failedAudit = true;
          throw new Error("Synthetic refund audit failure");
        }
        return send(sql, ...args);
      };
      try { return await work(tx, context); } finally { delete tx[method]; }
    }, options);
    try {
      assert.equal((await post(path + "/confirm", { version: 1 })).status, 500);
      assert.ok(failedAudit);
    } finally {
      delete f.db.withTransaction;
    }
    assert.equal((await get(path)).status, "DRAFT");
    assert.equal((await get(source.path)).availableAmount, "10.0000");

    const confirm = { version: 1, eventId: randomUUID() };
    const allocate = version => post(source.path + "/allocations", { version, allocations: [{ invoiceId, amount: "7.50" }] }, clerk);
    const [refund, allocation] = await Promise.all([post(path + "/confirm", confirm), allocate(1)]);
    assert.deepEqual([refund.status, allocation.status].sort(), [200, 409]);
    const raced = await get(source.path);
    assert.equal(raced.availableAmount, "2.5000");
    if (allocation.status === 200) {
      assert.equal(refund.body.error.code, "REFUND_EXCEEDS_AVAILABLE");
      f.ok(await post(`${source.path}/allocations/${raced.allocations[0].id}/unapply`, { version: raced.version }, clerk));
      confirm.eventId = randomUUID();
    } else {
      assert.equal(allocation.body.error.code, "VERSION_CONFLICT");
    }
    const confirmed = f.ok(await post(path + "/confirm", confirm));
    assert.equal(confirmed.status, "CONFIRMED");
    assert.deepEqual(f.ok(await post(path + "/confirm", confirm)), confirmed);
    const partial = await get(source.path, clerk);
    assert.deepEqual([partial.refundedAmount, partial.availableAmount, partial.allocatedAmount], ["7.5000", "2.5000", "0.0000"]);
    assert.ok(!partial.allowedActions.includes("void"));
    assert.equal(failure(await post(source.path + "/void", { version: partial.version, reason: "Synthetic test" }, clerk))[1],
      `${side}_${type.toUpperCase()}_HAS_REFUNDS`);
    f.ok(await post(source.path + "/allocations", { version: partial.version, allocations: [{ invoiceId, amount: "2.50" }] }, clerk));
    const allocated = await get(source.path, clerk);
    assert.deepEqual([allocated.refundedAmount, allocated.availableAmount], ["7.5000", "0.0000"]);
    const active = allocated.allocations.find(row => row.status === "ACTIVE");
    f.ok(await post(`${source.path}/allocations/${active.id}/unapply`, { version: allocated.version }, clerk));
    const released = await get(source.path);
    assert.deepEqual([released.refundedAmount, released.availableAmount], ["7.5000", "2.5000"]);
    const rest = f.ok(await post(base, { ...fields, amount: "2.50" }));
    const restPath = `${base}/${rest.id}`;
    f.ok(await post(restPath + "/confirm", { version: 1 }));
    assert.equal((await get(source.path)).availableAmount, "0.0000");
    assert.deepEqual(await aging(), before);
    assert.equal(failure(await post(base, fields))[1], "REFUND_EXCEEDS_AVAILABLE");
    const correction = { version: 2, reason: "Synthetic correction", eventId: randomUUID() };
    const voided = f.ok(await post(path + "/void", correction));
    assert.equal(voided.status, "VOID");
    assert.deepEqual(failure(await post(path + "/void", { ...correction, password: "wrong" })).slice(0, 2), [403, "PASSWORD_INVALID"]);
    assert.deepEqual(f.ok(await post(path + "/void", correction)), voided);
    const after = await get(source.path);
    assert.deepEqual([after.refundedAmount, after.availableAmount], ["2.5000", "7.5000"]);
    const [[audit]] = await f.db.query(`SELECT detail FROM ${area}_audit_logs WHERE target_type = 'REFUND'
      AND target_id = ? AND action = 'refund.confirmed' AND outcome = 'SUCCEEDED'`, [draft.id]);
    assert.equal(audit.detail[key], source.id);
    f.ok(await post(restPath + "/void", { version: 2, reason: "Synthetic correction" }));
    const pending = f.ok(await post(base, fields));
    const restored = await get(source.path);
    assert.equal(restored.availableAmount, "10.0000");
    f.ok(await post(source.path + "/void", { version: restored.version, reason: "Synthetic correction" }, clerk));
    assert.deepEqual((await get(`${base}/${pending.id}`)).allowedActions, ["cancel"]);
    assert.equal(failure(await post(`${base}/${pending.id}/confirm`, { version: 1 }))[1], "REFUND_SOURCE_STATE_CONFLICT");
    f.ok(await post(`${base}/${pending.id}/cancel`, { version: 1 }));
    assert.equal((await get(source.path)).availableAmount, "0.0000");
  });
}
