import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest("Customer UAT withdrawal stays requester-scoped and currency options exclude inactive values", async t => {
  const source = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: { ...source, application: { ...source.application, port: 0 } } });
  const db = app.services.require("mysqldatabase");
  const now = Date.now();
  const tag = randomUUID().slice(0, 8);
  const people = [];
  const currencies = [];
  const fixture = { customerId: null };
  t.after(async () => {
    try {
      if (fixture.customerId) {
        await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM customer_activation_requests WHERE customer_id = ?", [fixture.customerId]);
        await db.execute("DELETE FROM customers WHERE id = ?", [fixture.customerId]);
      }
      for (const code of currencies) await db.execute("DELETE FROM currencies WHERE code = ?", [code]);
      for (const person of people) {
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
      "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, 'unused', 'Synthetic Customer UAT role', ?, ?)",
      [role, now, now]);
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
});
