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
  const fixture = { customerId: null };
  t.after(async () => {
    try {
      if (fixture.customerId) {
        await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM customer_activation_requests WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM sales_quotations WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM customers WHERE id = ?", [fixture.customerId]);
      }
      if (fixture.categoryId) await db.execute("DELETE FROM customer_categories WHERE id = ?", [fixture.categoryId]);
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
  const withdrawn = await call(requestToken, `${detail}/approval/withdraw`, { approvalRequestId: own.json.data.withdrawalRequest.id, version: own.json.data.withdrawalRequest.version });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.json.data.status, "withdrawn");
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
    const [[audit]] = await db.execute("SELECT reason, detail FROM customer_audit_logs WHERE customer_id = ? AND action = 'customer.update'", [customerId]);
    assert.deepEqual([audit.reason, audit.detail.before.legalName, audit.detail.after.legalName], [reason, code, update.legalName]);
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
