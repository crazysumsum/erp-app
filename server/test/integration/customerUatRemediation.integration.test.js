import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

import { CustomerAuditLogService } from "../../src/modules/customer/CustomerAuditLogService.js";
import { CustomerApprovalService } from "../../src/modules/customer/CustomerApprovalService.js";
import { CustomerService } from "../../src/modules/customer/CustomerService.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";

const PASSWORD = "Synthetic-Customer-1!";
const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest("Customer UAT withdrawal stays requester-scoped and currency options exclude inactive values", async t => {
  const source = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: { ...source, application: { ...source.application, port: 0 } } });
  const db = app.services.require("mysqldatabase");
  const now = Date.now();
  const tag = randomUUID().slice(0, 8);
  const people = [];
  const passwordHash = await hashPassword(PASSWORD);
  const currencies = [];
  const fixture = { customerId: null, activeCatalogs: [], snapshotRows: [] };
  t.after(async () => {
    try {
      if (fixture.customerId) {
        await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM customer_activation_requests WHERE customer_id = ?", [fixture.customerId]);
        for (const [table, id] of fixture.snapshotRows.reverse()) await db.query("DELETE FROM ?? WHERE id = ?", [table, id]);
        await db.execute("DELETE FROM sales_quotations WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM customers WHERE id = ?", [fixture.customerId]);
      }
      if (fixture.categoryId) await db.execute("DELETE FROM customer_categories WHERE id = ?", [fixture.categoryId]);
      for (const [table, id] of fixture.activeCatalogs) await db.query("DELETE FROM ?? WHERE id = ?", [table, id]);
      if (fixture.termId) await db.execute("DELETE FROM payment_terms WHERE id = ?", [fixture.termId]);
      for (const code of currencies) await db.execute("DELETE FROM currencies WHERE code = ?", [code]);
      for (const person of people) {
        await db.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ?", [person.id]);
        await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(person.id)]);
        await db.execute("DELETE FROM user_roles WHERE user_id = ?", [person.id]);
        await db.execute("DELETE FROM users WHERE id = ?", [person.id]);
        await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [person.roleId]);
        await db.execute("DELETE FROM roles WHERE id = ?", [person.roleId]);
      }
    } finally {
      await app.shutdown("customer_uat_remediation_test_complete");
    }
  });

  async function insertSnapshotFixture(table, values) {
    const [row] = await db.query("INSERT INTO ?? SET ?", [table, { ...values, created_at: now, updated_at: now }]);
    fixture.snapshotRows.push([table, row.insertId]);
    return row.insertId;
  }

  async function person(label, permissions) {
    const role = `cust-uat-${label}-${tag}`;
    const [createdRole] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [role, now]);
    const [createdUser] = await db.execute(
      "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, ?, 'Synthetic Customer UAT role', ?, ?)",
      [role, passwordHash, now, now]);
    const account = { id: createdUser.insertId, roleId: createdRole.insertId, role };
    people.push(account);
    await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [account.id, account.roleId]);
    for (const permission of permissions) {
      await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [account.roleId, permission]);
    }
    account.token = await issue(account, permissions);
    return account;
  }

  async function issue({ id, role }, permissions) {
    const subject = String(id);
    const version = await app.services.require("tokenRevocation").currentVersion(subject);
    return app.services.require("jwt").issue({ roles: [role], permissions }, { subject, version, authTime: Math.floor(now / 1000) });
  }

  const { url } = await app.start();
  async function call(token, path, body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) Object.assign(headers, { "Content-Type": "application/json", "Idempotency-Key": randomUUID() });
    const response = await fetch(new URL(path, url), { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, cacheControl: response.headers.get("Cache-Control"), json: await response.json() };
  }

  const manager = ["customer.view", "customer.mgmt"];
  const requester = await person("requester", manager);
  const otherManager = await person("manager", manager);
  const viewer = await person("viewer", ["customer.view"]);
  const approver = await person("approver", ["customer.view", "customer.approval"]);
  const noView = await person("approval-only", ["customer.approval"]);
  const code = `UAT-${tag}`;
  const [customer] = await db.execute(`INSERT INTO customers
    (customer_code, customer_code_key, legal_name, legal_name_key, status, version, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending_approval', 2, ?, ?)`, [code, code, code, code, now, now]);
  const customerId = customer.insertId;
  fixture.customerId = customerId;
  const [request] = await db.execute(`INSERT INTO customer_activation_requests
    (customer_id, requested_by, assigned_approver_id, customer_version, critical_snapshot_hash, summary,
     approval_setting_value, approval_setting_version, requested_at, status, version)
    VALUES (?, ?, ?, 2, ?, '{}', 1, 1, ?, 'pending', 3)`, [customerId, requester.id, approver.id, Buffer.alloc(32), now]);
  const detail = `/api/v1/customers/${customerId}`;
  const own = await call(requester.token, detail);
  assert.equal(own.status, 200);
  assert.match(own.cacheControl, /no-store/);
  assert.deepEqual(own.json.data.withdrawalRequest, { id: request.insertId, version: 3 });
  for (const account of [otherManager, viewer, approver]) {
    const result = await call(account.token, detail);
    assert.equal(result.status, 200);
    assert.equal(Object.hasOwn(result.json.data, "withdrawalRequest"), false);
  }
  assert.equal((await call(noView.token, detail)).status, 403);

  await db.execute(`DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = ? AND p.name = 'customer.mgmt'`, [requester.roleId]);
  const stale = await call(requester.token, detail);
  assert.equal(stale.status, 403);
  assert.equal(stale.json.error.code, "PERMISSION_STALE");
  const afterRevocation = await call(await issue(requester, ["customer.view"]), detail);
  assert.equal(afterRevocation.status, 200);
  assert.equal(Object.hasOwn(afterRevocation.json.data, "withdrawalRequest"), false);
  await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = 'customer.mgmt'", [requester.roleId]);
  const requestToken = await issue(requester, manager);
  const withdrawInput = { approvalRequestId: own.json.data.withdrawalRequest.id, version: own.json.data.withdrawalRequest.version };
  const withdrawPath = detail + "/approval/withdraw";
  const reason = "Revise the application before resubmitting";
  for (const input of [withdrawInput, { ...withdrawInput, reason: "   " }, { ...withdrawInput, reason: "r".repeat(501) }]) {
    assert.equal((await call(requestToken, withdrawPath, input)).status, 400);
  }
  const [[beforeWithdraw]] = await db.execute("SELECT status,version FROM customer_activation_requests WHERE id=?", [withdrawInput.approvalRequestId]);
  assert.deepEqual([beforeWithdraw.status, Number(beforeWithdraw.version)], ["pending", withdrawInput.version]);
  const withdrawn = await call(requestToken, withdrawPath, { ...withdrawInput, reason: "  " + reason + "  " });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.json.data.status, "withdrawn");
  assert.equal((await call(requestToken, withdrawPath, { ...withdrawInput, reason })).status, 200);
  const [[decision]] = await db.execute("SELECT decision_reason,decided_by,decided_at FROM customer_activation_requests WHERE id=?", [withdrawInput.approvalRequestId]);
  assert.equal(decision.decision_reason, reason);
  assert.equal(Number(decision.decided_by), requester.id);
  assert.ok(Number(decision.decided_at) > 0);
  const [withdrawAudit] = await db.execute("SELECT reason,actor_user_id,request_id FROM customer_audit_logs WHERE customer_id=? AND action='approval.withdraw'", [customerId]);
  assert.deepEqual(withdrawAudit.map(row => [row.reason, Number(row.actor_user_id)]), [[reason, requester.id]]);
  assert.ok(withdrawAudit[0].request_id);
  const history = await call(requestToken, detail + "/audit-logs");
  assert.equal(history.json.data.items.find(row => row.action === "approval.withdraw").reason, reason);
  const draft = await call(requestToken, detail);
  assert.equal(draft.json.data.status, "draft");
  assert.equal(Object.hasOwn(draft.json.data, "withdrawalRequest"), false);

  const [existing] = await db.query("SELECT code FROM currencies");
  const reserved = new Set(existing.map(row => row.code));
  const [active, inactive] = ["AAA", "AAB", "AAC", "AAD"].filter(code => !reserved.has(code));
  assert.ok(active && inactive);
  for (const [code, status] of [[active, "ACTIVE"], [inactive, "INACTIVE"]]) {
    await db.execute("INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES (?, 'Synthetic test currency', 2, ?, 1, ?, ?)", [code, status, now, now]);
    currencies.push(code);
  }
  const options = "/api/v1/customer-lookups/currencies";
  const lookup = await call(viewer.token, options);
  assert.equal(lookup.status, 200);
  assert.deepEqual(lookup.json.data.items.find(row => row.code === active), { code: active, name: "Synthetic test currency", decimalPlaces: 2, status: "ACTIVE", version: 1 });
  assert.ok(lookup.json.data.items.every(row => row.status === "ACTIVE" && row.code !== inactive));
  assert.equal((await call(noView.token, options)).status, 403);
  assert.equal((await call(viewer.token, `${options}?status=INACTIVE`)).status, 400);

  const approvals = new CustomerApprovalService({ database: db, time: app.services.require("time") });
  const customerService = new CustomerService({ database: db, time: app.services.require("time") });
  const approvalSetting = { require_activation_approval: 1, version: 1 };
  const customerState = async () => {
    const [[row]] = await db.execute("SELECT status, version FROM customers WHERE id = ?", [customerId]);
    return [row.status, Number(row.version)];
  };
  const submit = (approverUserId) => db.withTransaction(connection => approvals.submitInTransaction(connection, {
    actorId: requester.id, claimedRoles: [requester.role], claimedPermissions: manager, customerId, approverUserId, requestNote: "synthetic nomination", requestId: `submit-${tag}`
  }, { setting: approvalSetting }));

  await t.test("FR-024/072 approval submission rejects the requester, an unqualified user and a disabled approver", async () => {
    const disabled = await person("disabled", ["customer.view", "customer.approval"]);
    await db.execute("UPDATE users SET status = 'disabled' WHERE id = ?", [disabled.id]);
    const before = await customerState();
    const [[beforeRows]] = await db.execute("SELECT COUNT(*) AS total FROM customer_activation_requests WHERE customer_id = ?", [customerId]);

    await assert.rejects(submit(requester.id), { code: "APPROVER_MUST_DIFFER" });
    await assert.rejects(submit(viewer.id), { code: "APPROVER_NOT_ELIGIBLE" });
    await assert.rejects(submit(disabled.id), { code: "APPROVER_NOT_ELIGIBLE" });

    assert.deepEqual(await customerState(), before);
    const [[afterRows]] = await db.execute("SELECT COUNT(*) AS total FROM customer_activation_requests WHERE customer_id = ?", [customerId]);
    assert.equal(afterRows.total, beforeRows.total);
    const [[audits]] = await db.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE customer_id = ? AND action = 'approval.submit'", [customerId]);
    assert.equal(Number(audits.total), 0);
  });

  await t.test("FR-077 two competing approval decisions persist one result and its audit", async () => {
    await db.execute("UPDATE customers SET default_currency_code = ? WHERE id = ?", [active, customerId]);
    const open = await submit(approver.id);
    const pending = await customerState();
    const decision = { actorId: approver.id, claimedRoles: [approver.role], claimedPermissions: ["customer.view", "customer.approval"], id: open.id, version: open.version, reason: "synthetic decision" };

    const selfReviewer = await person("self-reviewer", ["customer.view", "customer.approval"]);
    await db.execute("UPDATE customer_activation_requests SET requested_by=?,assigned_approver_id=? WHERE id=?", [selfReviewer.id, selfReviewer.id, open.id]);
    const self = await call(selfReviewer.token, `/api/v1/customer-approvals/${open.id}/approve`, {
      version: open.version, reason: decision.reason, password: PASSWORD
    });
    assert.equal(self.status, 409);
    assert.equal(self.json.error.code, "APPROVER_MUST_DIFFER");
    await db.execute("UPDATE customer_activation_requests SET requested_by=?,assigned_approver_id=? WHERE id=?", [requester.id, approver.id, open.id]);
    await db.execute("UPDATE users SET status='disabled' WHERE id=?", [approver.id]);
    try {
      const disabled = await call(approver.token, `/api/v1/customer-approvals/${open.id}/approve`, {
        version: open.version, reason: decision.reason, password: PASSWORD
      });
      assert.ok([401, 403].includes(disabled.status), JSON.stringify(disabled.json));
    } finally {
      await db.execute("UPDATE users SET status='active' WHERE id=?", [approver.id]);
    }
    const [[stillPending]] = await db.execute("SELECT status, version, decided_at FROM customer_activation_requests WHERE id=?", [open.id]);
    assert.deepEqual([stillPending.status, Number(stillPending.version), stillPending.decided_at], ["pending", open.version, null]);

    const result = await Promise.allSettled([
      approvals.approve({ ...decision, idempotencyKey: `accept-${tag}`, requestId: `accept-${tag}` }),
      approvals.reject({ ...decision, idempotencyKey: `reject-${tag}`, requestId: `reject-${tag}` })
    ]);

    const winners = result.filter(item => item.status === "fulfilled");
    const rejected = result.filter(item => item.status === "rejected");
    assert.equal(winners.length, 1, JSON.stringify(result));
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, "APPROVAL_REQUEST_NOT_OPEN");
    const winner = winners[0].value;
    const expected = winner.status === "approved"
      ? { action: "approval.approve", status: "active", id: `accept-${tag}` }
      : { action: "approval.reject", status: "draft", id: `reject-${tag}` };
    const [[terminal]] = await db.execute("SELECT status, version, decided_by FROM customer_activation_requests WHERE id = ?", [open.id]);
    assert.deepEqual([terminal.status, Number(terminal.version), Number(terminal.decided_by)], [winner.status, 2, approver.id]);
    const [audits] = await db.execute("SELECT action, request_id FROM customer_audit_logs WHERE customer_id = ? AND action IN ('approval.approve','approval.reject')", [customerId]);
    assert.deepEqual(audits.map(row => [row.action, row.request_id]), [[expected.action, expected.id]]);
    assert.deepEqual(await customerState(), [expected.status, pending[1] + 1]);

    const nextApprover = await person("reassigned-approver", ["customer.view", "customer.approval"]);
    const editReason = "Validate critical edits before a new approval";
    const submitReason = "synthetic nomination";
    const rootEdit = {
      legalName: code, tradingName: "", defaultCurrencyCode: active, defaultPaymentTermId: null,
      accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null,
      website: "", generalPhone: "", generalEmail: "", notes: "", reason: editReason
    };
    async function changeRoot(version, changes) {
      const response = await call(requestToken, detail + "/update", { ...rootEdit, ...changes, version });
      assert.equal(response.status, 200, JSON.stringify(response.json));
    }
    for (const status of ["draft", "active", "suspended", "blocked"]) {
      await db.execute("UPDATE customers SET status=? WHERE id=?", [status, customerId]);
      const [, version] = await customerState();
      await changeRoot(version, { tradingName: status });
      assert.deepEqual(await customerState(), [status, version + 1]);
    }
    await db.execute("UPDATE customers SET status='draft' WHERE id=?", [customerId]);

    const mutations = [
      async version => customerService.changeCode({
        actorId: requester.id, claimedRoles: [requester.role], claimedPermissions: manager,
        id: customerId, version, customerCode: "C-" + code, reason: editReason, idempotencyKey: randomUUID()
      }),
      version => changeRoot(version, { defaultCurrencyCode: "HKD" }),
      async () => {
        const response = await call(requestToken, detail + "/identifiers/create", {
          identifierType: "tax", issuerCountryCode: "HK", identifierValue: "TAX-" + code,
          validFrom: null, expiresAt: null, notes: ""
        });
        assert.equal(response.status, 201, JSON.stringify(response.json));
      },
      async () => {
        const response = await call(requestToken, detail + "/credit-policy/save", {
          version: null, creditLimit: "10.0000", creditCurrencyCode: "HKD", creditStatus: "on_hold", reason: editReason
        });
        assert.equal(response.status, 200, JSON.stringify(response.json));
      }
    ];
    for (const mutate of mutations) {
      const submitted = await submit(approver.id);
      const [, version] = await customerState();
      await mutate(version);
      assert.equal((await customerState())[0], "draft");
      const [[invalidated]] = await db.execute("SELECT status,decided_by,decided_at FROM customer_activation_requests WHERE id=?", [submitted.id]);
      assert.equal(invalidated.status, "invalidated");
      assert.equal(Number(invalidated.decided_by), requester.id);
      assert.ok(Number(invalidated.decided_at) > 0);
      const [events] = await db.execute(
        "SELECT action,actor_user_id,occurred_at,reason FROM customer_audit_logs WHERE target_type='approval' AND target_id=? ORDER BY id",
        [submitted.id]
      );
      assert.deepEqual(events.map(({ action, actor_user_id }) => [action, Number(actor_user_id)]), [
        ["approval.submit", requester.id], ["approval.invalidate", requester.id]
      ]);
      assert.equal(events[0].reason, submitReason);
      assert.ok(events[1].reason);
      assert.ok(events.every(event => Number(event.occurred_at) > 0));
    }

    const reopened = await submit(approver.id);
    await assert.rejects(submit(approver.id), { code: "CUSTOMER_NOT_DRAFT" });
    const [, pendingVersion] = await customerState();
    const [[current]] = await db.execute("SELECT default_currency_code FROM customers WHERE id=?", [customerId]);
    await changeRoot(pendingVersion, { tradingName: "Non-critical edit", defaultCurrencyCode: current.default_currency_code });
    assert.deepEqual(await customerState(), ["pending_approval", pendingVersion + 1]);
    const reassignReason = "Assign the request to an available reviewer";
    const reassigned = await approvals.reassign({
      ...decision, id: reopened.id, version: reopened.version, approverUserId: nextApprover.id,
      reason: reassignReason, idempotencyKey: randomUUID(), requestId: randomUUID()
    });
    const [[reassignAudit]] = await db.execute(
      "SELECT actor_user_id,occurred_at,reason FROM customer_audit_logs WHERE target_type='approval' AND target_id=? AND action='approval.reassign'",
      [reopened.id]
    );
    assert.equal(Number(reassignAudit.actor_user_id), approver.id);
    assert.ok(Number(reassignAudit.occurred_at) > 0);
    assert.equal(reassignAudit.reason, reassignReason);
    const approveInput = {
      ...decision, actorId: nextApprover.id, claimedRoles: [nextApprover.role], id: reopened.id, version: reassigned.version,
      idempotencyKey: randomUUID(), requestId: randomUUID()
    };
    const agreed = await approvals.approve(approveInput);
    assert.equal(agreed.status, "approved");
    assert.equal((await approvals.approve(approveInput)).replayed, true);
    assert.equal((await approvals.approve({ ...approveInput, idempotencyKey: randomUUID() })).replayed, true);

    await db.execute("UPDATE customers SET status='draft' WHERE id=?", [customerId]);
    const rejectable = await submit(approver.id);
    const rejectInput = { ...decision, id: rejectable.id, version: rejectable.version, idempotencyKey: randomUUID(), requestId: randomUUID() };
    assert.equal((await approvals.reject(rejectInput)).status, "rejected");
    assert.equal((await approvals.reject(rejectInput)).replayed, true);
    assert.equal((await approvals.reject({ ...rejectInput, idempotencyKey: randomUUID() })).replayed, true);
    for (const [id, action] of [[reopened.id, "approval.approve"], [rejectable.id, "approval.reject"]]) {
      const [[count]] = await db.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE target_type='approval' AND target_id=? AND action=?", [id, action]);
      assert.equal(Number(count.total), 1);
    }
  });

  await t.test("FR-035/036 lifecycle rejects missing reauthentication, reason and unblock authority", async () => {
    await db.execute("UPDATE customers SET status = 'active' WHERE id = ?", [customerId]);
    const before = await customerState();
    const noPassword = await call(requestToken, `${detail}/suspend`, { version: before[1], reason: "synthetic status reason" });
    assert.equal(noPassword.status, 400);
    assert.equal(noPassword.json.error.code, "PASSWORD_REQUIRED");
    assert.deepEqual(await customerState(), before);
    const noReason = await call(requestToken, `${detail}/suspend`, { version: before[1], password: PASSWORD });
    assert.equal(noReason.status, 400, JSON.stringify(noReason.json));
    assert.deepEqual(await customerState(), before);

    await db.execute("UPDATE customers SET status = 'blocked' WHERE id = ?", [customerId]);
    const unblock = { id: customerId, version: before[1], reason: "synthetic unblock", idempotencyKey: `unblock-${tag}` };
    await assert.rejects(customerService.unblock({ ...unblock, actorId: requester.id, claimedRoles: [requester.role], claimedPermissions: manager }), { code: "APPROVAL_PERMISSION_LOST" });
    assert.deepEqual(await customerState(), ["blocked", before[1]]);
    const [[audits]] = await db.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE customer_id = ? AND action IN ('customer.suspend','customer.unblock')", [customerId]);
    assert.equal(Number(audits.total), 0);
  });

  await t.test("FR-028/029 referenced Customer rename requires a reason and rejects an inactive catalog entry", async () => {
    await db.execute("UPDATE customers SET status = 'active' WHERE id = ?", [customerId]);
    const before = await customerState();
    await db.execute(`INSERT INTO sales_quotations
      (quotation_number, status, customer_id, customer_code_snapshot, customer_name_snapshot, currency_code,
       quotation_date, valid_until, line_count, total_amount, created_at, updated_at, last_business_updated_at)
      VALUES (?, 'DRAFT', ?, ?, ?, ?, '2026-01-01', '2026-01-02', 1, 0, ?, ?, ?)`,
    [code, customerId, code, code, active, now, now, now]);
    const customerSnapshot = { customer_id: customerId, customer_code_snapshot: code, customer_name_snapshot: code };
    const warehouseId = await insertSnapshotFixture("inventory_warehouses", {
      warehouse_code: code, normalized_code: code.toUpperCase(), warehouse_name: code
    });
    const warehouseSnapshot = { warehouse_code_snapshot: code, warehouse_name_snapshot: code };
    const date = "2026-01-01";
    const salesOrderId = await insertSnapshotFixture("sales_orders", {
      ...customerSnapshot, ...warehouseSnapshot, sales_order_number: code, status: "CONFIRMED", source_type: "MANUAL",
      currency_code: active, fulfillment_warehouse_id: warehouseId, order_date: date,
      line_count: 1, total_amount: "10.0000", last_business_updated_at: now
    });
    const fulfillmentId = await insertSnapshotFixture("fulfillments", {
      ...customerSnapshot, ...warehouseSnapshot, fulfillment_number: code, sales_order_id: salesOrderId,
      sales_order_number_snapshot: code, warehouse_id: warehouseId, status: "PICKED", line_count: 1,
      last_business_updated_at: now
    });
    const addressId = await insertSnapshotFixture("customer_addresses", {
      customer_id: customerId, label: "Synthetic shipping", address_line1: "Synthetic shipping address"
    });
    const shipmentId = await insertSnapshotFixture("shipments", {
      shipment_number: code, fulfillment_id: fulfillmentId, sales_order_id: salesOrderId,
      customer_id: customerId, warehouse_id: warehouseId, shipping_address_id: addressId, shipping_address_version: 1,
      status: "DRAFT", line_count: 1, last_business_updated_at: now
    });
    await db.execute("UPDATE shipments SET status = 'SHIPPING', version = version + 1 WHERE id = ?", [shipmentId]);
    await db.execute(`UPDATE shipments SET status = 'SHIPPED', version = version + 1, shipped_at = ?,
      customer_code_snapshot = ?, customer_name_snapshot = ? WHERE id = ?`, [now, code, code, shipmentId]);
    const returnId = await insertSnapshotFixture("customer_returns", {
      ...customerSnapshot, shipment_id: shipmentId, return_date: date, reason: "synthetic return",
      created_by_label: code
    });
    const arSnapshot = { ...customerSnapshot, currency_code: active, currency_decimal_places: 2, created_by_label: code };
    const invoiceId = await insertSnapshotFixture("ar_invoices", {
      ...arSnapshot, invoice_date: date, due_date: date, total_amount: "10.0000", outstanding_amount: "10.0000"
    });
    const creditNoteId = await insertSnapshotFixture("ar_credit_notes", {
      ...arSnapshot, invoice_id: invoiceId, customer_return_id: returnId, credit_date: date,
      reason: "synthetic credit", total_amount: "1.0000", available_amount: "1.0000"
    });
    const receiptId = await insertSnapshotFixture("ar_receipts", {
      ...arSnapshot, receipt_date: date, amount: "1.0000", available_amount: "1.0000", payment_method: "CASH"
    });
    async function assertStoredHistoricalNames() {
      for (const [table, id] of [["customer_returns", returnId], ["ar_credit_notes", creditNoteId], ["ar_receipts", receiptId]]) {
        const [[row]] = await db.query("SELECT customer_name_snapshot FROM ?? WHERE id = ? AND customer_id = ?", [table, id, customerId]);
        assert.equal(row?.customer_name_snapshot, code, table);
      }
    }
    await assertStoredHistoricalNames();

    const [category] = await db.execute(`INSERT INTO customer_categories
      (code, code_key, name, status, version, created_at, updated_at)
      VALUES (?, ?, 'Synthetic inactive category', 'inactive', 1, ?, ?)`, [code, code.toLowerCase(), now, now]);
    fixture.categoryId = category.insertId;

    const update = {
      legalName: `Renamed ${code}`, tradingName: "", defaultCurrencyCode: active, defaultPaymentTermId: null,
      accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null,
      website: "", generalPhone: "", generalEmail: "", notes: "", version: before[1]
    };
    assert.equal((await call(requestToken, `${detail}/update`, update)).status, 400);
    const reason = "synthetic referenced rename";
    const inactive = await call(requestToken, `${detail}/update`, { ...update, categoryId: category.insertId, reason });
    assert.equal(inactive.status, 400, JSON.stringify(inactive.json));
    assert.deepEqual(await customerState(), before);
    const renamed = await call(requestToken, `${detail}/update`, { ...update, reason });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    const [[quote]] = await db.execute("SELECT customer_name_snapshot FROM sales_quotations WHERE quotation_number = ?", [code]);
    assert.equal(quote.customer_name_snapshot, code);
    await assertStoredHistoricalNames();
    const [[audit]] = await db.execute("SELECT reason, detail FROM customer_audit_logs WHERE customer_id = ? AND action = 'customer.update' ORDER BY id DESC LIMIT 1", [customerId]);
    assert.deepEqual([audit.reason, audit.detail.before.legalName, audit.detail.after.legalName], [reason, code, update.legalName]);

    const catalogIds = [];
    for (const table of ["customer_categories", "customer_industries", "customer_territories"]) {
      const [entry] = await db.query(
        "INSERT INTO ?? (code, code_key, name, status, version, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, ?, ?)",
        [table, `A-${code}`, `a-${code.toLowerCase()}`, `Synthetic ${table}`, now, now]
      );
      fixture.activeCatalogs.push([table, entry.insertId]);
      catalogIds.push(entry.insertId);
    }
    const [term] = await db.execute(`INSERT INTO payment_terms
      (code, code_key, name, calculation_type, status, version, created_at, updated_at)
      VALUES (?, ?, 'Synthetic active term', 'IMMEDIATE', 'ACTIVE', 1, ?, ?)`, [code, code, now, now]);
    fixture.termId = term.insertId;
    const changes = {
      defaultCurrencyCode: "HKD", defaultPaymentTermId: term.insertId, accountManagerUserId: otherManager.id,
      categoryId: catalogIds[0], industryId: catalogIds[1], territoryId: catalogIds[2]
    };
    const defaultsReason = "synthetic business defaults update";
    const saved = await call(requestToken, `${detail}/update`, {
      ...update, ...changes, reason: defaultsReason, version: renamed.json.data.customer.version
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const readback = await call(requestToken, detail);
    assert.equal(readback.status, 200);
    for (const [name, value] of Object.entries(changes)) assert.equal(readback.json.data[name], value, name);
    const [[defaultsAudit]] = await db.execute(
      "SELECT reason, detail, request_id FROM customer_audit_logs WHERE customer_id=? AND action='customer.update' ORDER BY id DESC LIMIT 1", [customerId]
    );
    assert.equal(defaultsAudit.reason, defaultsReason);
    assert.ok(defaultsAudit.request_id);
    assert.equal(defaultsAudit.detail.before.defaultCurrencyCode, active);
    for (const [name, value] of Object.entries(changes)) {
      if (name !== "defaultCurrencyCode") assert.equal(defaultsAudit.detail.before[name], null, name);
      assert.equal(defaultsAudit.detail.after[name], value, name);
    }
  });

  await t.test("FR-096 Customer audit storage and Viewer history omit unsupported sensitive fields", async () => {
    const marker = `synthetic-${tag}`;
    await db.withTransaction(connection => new CustomerAuditLogService().record(connection, {
      occurredAt: now, actorUserId: requester.id, actorUsername: requester.role, action: "customer.update",
      targetType: "customer", targetId: customerId, customerId, targetLabel: code,
      requestId: `sanitization-${tag}`,
      detail: {
        after: { status: "draft", bankAccountNumber: marker, fileContent: marker, password: marker, token: marker, devicePrivateKey: marker, governmentId: marker }
      }
    }));
    const [[written]] = await db.execute("SELECT detail FROM customer_audit_logs WHERE customer_id = ? AND request_id = ?", [customerId, `sanitization-${tag}`]);
    assert.deepEqual(written.detail, { after: { status: "draft" } });
    const history = await call(viewer.token, `${detail}/audit-logs`);
    assert.equal(history.status, 200, JSON.stringify(history.json));
    assert.ok(history.json.data.items.some(item => item.action === "customer.update" && item.detail?.after?.status === "draft"));
    assert.ok(!JSON.stringify(history.json.data).includes(marker));
  });
});
