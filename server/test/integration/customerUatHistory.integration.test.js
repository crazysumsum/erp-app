import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { CustomerSettingsService } from "../../src/modules/customer/CustomerSettingsService.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const FIXTURE_PASSWORD = "Synthetic-Customer-UAT-Only-1!";

async function fixture(t) {
  const source = defaultConfigurationSource();
  const root = await mkdtemp(path.join(os.tmpdir(), "customer-uat-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = await createApplication({
    configurationSource: {
      ...source, application: { ...source.application, port: 0 },
      customer: { ...source.customer, attachment: {
        ...source.customer.attachment, generalRoot: path.join(root, "general"),
        bankSensitiveRoot: path.join(root, "bank"), tempRoot: path.join(root, "temp"),
        malwareScanner: { mode: "clamd", host: "127.0.0.1", port: 1, timeoutMs: 1000 }
      } }
    }
  });
  const db = app.services.require("mysqldatabase");
  const tag = randomUUID().slice(0, 12);
  const now = Date.now();
  const users = [];
  const roles = [];
  const customers = [];
  const settingsEventIds = [];
  t.after(async () => {
    try {
      for (const id of settingsEventIds) {
        await db.execute("DELETE FROM customer_audit_logs WHERE id = ?", [id]);
      }
      for (const id of customers) {
        await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [id]);
        await db.execute("DELETE FROM customers WHERE id = ?", [id]);
      }
      for (const id of users) {
        await db.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ?", [id]);
        await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(id)]);
        await db.execute("DELETE FROM user_roles WHERE user_id = ?", [id]);
        await db.execute("DELETE FROM users WHERE id = ?", [id]);
      }
      for (const id of roles) {
        await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [id]);
        await db.execute("DELETE FROM roles WHERE id = ?", [id]);
      }
    } finally {
      await app.shutdown("customer_uat_history_test_complete");
    }
  });

  async function user(label, permissions, passwordHash = "unused") {
    const name = `uat-history-${tag}-${label}`;
    const [role] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [name, now]);
    roles.push(role.insertId);
    for (const permission of permissions) {
      const [grant] = await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [role.insertId, permission]);
      assert.equal(grant.affectedRows, 1);
    }
    const [actor] = await db.execute("INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [name, passwordHash, name, now, now]);
    users.push(actor.insertId);
    await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [actor.insertId, role.insertId]);
    const subject = String(actor.insertId);
    const version = await app.services.require("tokenRevocation").currentVersion(subject);
    const token = await app.services.require("jwt").issue({ roles: [name], permissions }, { subject, version, authTime: Math.floor(now / 1000) });
    return { id: actor.insertId, roleId: role.insertId, name, token };
  }

  async function customer(label) {
    const code = `UAT-${tag}-${label}`;
    const [row] = await db.execute("INSERT INTO customers (customer_code, customer_code_key, legal_name, legal_name_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [code, code, code, code, now, now]);
    customers.push(row.insertId);
    return row.insertId;
  }

  async function attachment(customerId, actorId, sensitivity) {
    const operationId = randomUUID();
    await db.execute(
      "INSERT INTO customer_operation_requests (id, actor_user_id, route_key, idempotency_key, payload_hash, status, created_at, updated_at) VALUES (?, ?, 'customer.attachment.upload', ?, ?, 'succeeded', ?, ?)",
      [operationId, actorId, randomUUID(), randomBytes(32), now, now]
    );
    const [row] = await db.execute(`INSERT INTO customer_attachments
      (customer_id, display_name, document_type, sensitivity, original_filename, operation_id, stored_name,
       mime_type, extension, size_bytes, sha256, storage_class, scan_status, status, created_at, updated_at)
      VALUES (?, 'Synthetic attachment', ?, ?, 'synthetic.pdf', ?, ?, 'application/pdf', 'pdf', 20, ?, ?, 'clean', 'active', ?, ?)`,
      [customerId, sensitivity === "general" ? "contract" : "bank_proof", sensitivity, operationId, randomBytes(32).toString("hex"), randomBytes(32),
        sensitivity === "general" ? "general_private" : "bank_sensitive_private", now, now]);
    return row.insertId;
  }

  async function event({ customerId, action, actor, detail = null, targetId = null, targetType = "customer", reason = "Synthetic reason", occurredAt = now }) {
    const [insert] = await db.execute(`INSERT INTO customer_audit_logs
      (occurred_at, actor_user_id, actor_username, action, target_type, target_id, customer_id, target_label, reason, detail, request_id, ip)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'Synthetic customer', ?, ?, ?, '127.0.0.1')`,
      [occurredAt, actor.id, actor.name, action, targetType, targetId, customerId, reason, detail && JSON.stringify(detail), randomUUID()]);
    if (customerId === null) settingsEventIds.push(insert.insertId);
    return Number(insert.insertId);
  }

  const { url } = await app.start();
  async function call(actor, route, body) {
    const headers = { Authorization: `Bearer ${actor.token}` };
    if (body) Object.assign(headers, { "Content-Type": "application/json", "Idempotency-Key": randomUUID() });
    const response = await fetch(new URL(route, url), {
      method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, cache: response.headers.get("Cache-Control"), body: await response.json() };
  }
  return { db, now, tag, user, customer, attachment, event, call };
}

integrationTest("Customer Viewer history is scoped, ordered, masked and excludes access events", async (t) => {
  const { db, now, user, customer, attachment, event, call } = await fixture(t);
  const actor = await user("view", ["customer.view"]);
  const bankViewer = await user("bank-view", ["customer.view", "customer.bank.view"]);
  const customerId = await customer("one");
  const otherId = await customer("two");
  const general = await attachment(customerId, actor.id, "general");
  const sensitive = await attachment(customerId, actor.id, "bank_sensitive");
  const fullAccount = "900000123456";
  await event({ customerId: otherId, action: "customer.create", actor, reason: "Other customer's history" });
  await event({ customerId, action: "bank.update", actor, targetType: "bank", occurredAt: now - 3,
    detail: { after: { maskedAccountNumber: "••••3456", accountNumber: fullAccount, changedFields: ["accountNumber", fullAccount] } } });
  await event({ customerId, action: "customer.update", actor: bankViewer, occurredAt: now - 2,
    detail: { before: { legalName: "Original" }, after: { legalName: "Revised" } } });
  await event({ customerId, action: "attachment.update", actor, targetType: "attachment", targetId: general, occurredAt: now - 1 });
  await event({ customerId, action: "attachment.upload", actor, targetType: "attachment", targetId: sensitive, occurredAt: now });
  for (const action of ["attachment.view", "attachment.download", "bank.reveal", "bank.key_rotated", "bank.reindexed", "export.create", "export.download", "import.result_download"]) {
    await event({ customerId, action, actor });
  }

  const route = `/api/v1/customers/${customerId}/audit-logs`;
  const publicResult = await call(actor, route);
  assert.equal(publicResult.status, 200);
  assert.match(publicResult.cache, /no-store/u);
  assert.deepEqual(publicResult.body.data.items.map(row => row.action), ["attachment.update", "customer.update", "bank.update"]);
  assert.equal(publicResult.body.data.total, 3);
  assert.deepEqual(publicResult.body.data.items[2].detail, { after: { maskedAccountNumber: "••••3456", changedFields: ["accountNumber"] } });
  assert.equal(JSON.stringify(publicResult.body).includes(fullAccount), false);
  assert.equal(publicResult.body.data.items.some(row => Object.hasOwn(row, "ip")), false);

  const scoped = await call(actor, `/api/v1/customers/${otherId}/audit-logs`);
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.data.items.map(row => row.reason), ["Other customer's history"]);
  const filtered = await call(actor, `${route}?action=customer.update&page=1&pageSize=10`);
  assert.deepEqual(filtered.body.data.items.map(row => row.detail), [{ before: { legalName: "Original" }, after: { legalName: "Revised" } }]);
  const privileged = await call(bankViewer, route);
  assert.deepEqual(privileged.body.data.items.map(row => row.action), ["attachment.upload", "attachment.update", "customer.update", "bank.update"]);

  const scenarios = [
    [{ actor: bankViewer.name }, ["customer.update"]],
    [{ targetType: "bank" }, ["bank.update"]],
    [{ from: now - 2 }, ["attachment.update", "customer.update"]],
    [{ to: now - 2 }, ["customer.update", "bank.update"]],
    [{ actor: actor.name, targetType: "attachment", from: now - 1, to: now }, ["attachment.update"]],
    [{ targetType: "attachment", from: now, to: now }, []]
  ];
  for (const [filters, actions] of scenarios) {
    const query = new URLSearchParams(filters);
    const result = await call(actor, route + "?" + query);
    assert.equal(result.status, 200, String(query));
    assert.deepEqual(result.body.data.items.map(row => row.action), actions);
    assert.equal(result.body.data.total, actions.length);
  }
  const bankScope = await call(bankViewer, route + "?targetType=attachment&from=" + (now - 1) + "&to=" + now);
  assert.equal(bankScope.status, 200);
  assert.deepEqual(bankScope.body.data.items.map(row => row.action), ["attachment.upload", "attachment.update"]);
  assert.equal(bankScope.body.data.total, 2);
  for (const query of ["targetType=unlisted", "from=" + now + "&to=" + (now - 1)]) {
    assert.equal((await call(actor, route + "?" + query)).status, 400);
  }
  await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [bankViewer.roleId]);
  const revoked = await call(bankViewer, route);
  assert.equal(revoked.status, 403);
  assert.equal(revoked.body.error.code, "PERMISSION_STALE");
});

integrationTest("Customer history returns 403 to an actor without customer.view", async (t) => {
  const { user, customer, call } = await fixture(t);
  const actor = await user("no-view", ["customer.approval"]);
  const id = await customer("denied");
  const response = await call(actor, `/api/v1/customers/${id}/audit-logs`);
  assert.equal(response.status, 403);
  assert.equal(Object.hasOwn(response.body, "data"), false);
});

integrationTest("UAT-005 Customer child routes preserve ownership and the public not-found response", async (t) => {
  const { db, now, tag, user, customer, attachment, call } = await fixture(t);
  const actor = await user("ownership", ["customer.view", "customer.mgmt", "customer.bank.view"], await hashPassword(FIXTURE_PASSWORD));
  const firstId = await customer("parent");
  const secondId = await customer("owner");
  const [address] = await db.execute("INSERT INTO customer_addresses (customer_id, label, address_line1, country_code, created_at, updated_at) VALUES (?, 'Synthetic shipping', 'Test address', 'HK', ?, ?)", [secondId, now, now]);
  const [contact] = await db.execute("INSERT INTO customer_contacts (customer_id, name, created_at, updated_at) VALUES (?, 'Synthetic contact', ?, ?)", [secondId, now, now]);
  const [identifier] = await db.execute("INSERT INTO customer_identifiers (customer_id, identifier_type, issuer_country_code, identifier_value, identifier_value_key, created_at, updated_at) VALUES (?, 'company_registration', 'HK', ?, ?, ?, ?)", [secondId, tag, tag, now, now]);
  const [bank] = await db.execute(`INSERT INTO customer_bank_accounts
    (customer_id, crypto_context, account_holder_name, bank_name, account_ciphertext, account_iv, account_auth_tag,
     encryption_key_id, account_blind_index, blind_index_key_id, last_four, account_length, created_at, updated_at)
    VALUES (?, ?, 'Synthetic owner', 'Synthetic bank', ?, ?, ?, 'fixture-key', ?, 'fixture-index', '1010', 12, ?, ?)`,
    [secondId, randomUUID(), randomBytes(16), randomBytes(12), randomBytes(16), randomBytes(32), now, now]);
  const attachmentId = await attachment(secondId, actor.id, "general");
  const versioned = { version: 1, reason: "Synthetic ownership regression" };
  const paths = [
    { name: "addresses", id: address.insertId, action: "deactivate", body: versioned },
    { name: "contacts", id: contact.insertId, action: "deactivate", body: versioned },
    { name: "identifiers", id: identifier.insertId, action: "deactivate", body: versioned },
    { name: "bank-accounts", id: bank.insertId, action: "reveal", body: { reason: versioned.reason, password: FIXTURE_PASSWORD } },
    { name: "attachments", id: attachmentId, action: "preview" }
  ];
  async function snapshot() {
    const tables = ["customers", "customer_addresses", "customer_contacts", "customer_identifiers", "customer_bank_accounts", "customer_attachments", "customer_audit_logs"];
    return Promise.all(tables.map(async table => {
      const parentKey = table === "customers" ? "id" : "customer_id";
      const [rows] = await db.query(`SELECT * FROM ${table} WHERE ${parentKey} = ? ORDER BY id`, [secondId]);
      return rows;
    }));
  }
  const before = await snapshot();
  for (const row of paths) {
    const prefix = `/api/v1/customers/${firstId}/${row.name}`;
    const otherOwner = await call(actor, `${prefix}/${row.id}/${row.action}`, row.body);
    const absent = await call(actor, `${prefix}/2147483647/${row.action}`, row.body);
    assert.equal(otherOwner.status, 404, row.name);
    assert.deepEqual(
      [otherOwner.status, otherOwner.body.error.code, otherOwner.body.error.message],
      [absent.status, absent.body.error.code, absent.body.error.message],
      row.name
    );
  }
  assert.deepEqual(await snapshot(), before);
});

integrationTest("Customer settings history requires current Settings permissions", async (t) => {
  const { db, user, call } = await fixture(t);
  const settings = await user("settings", ["customer.view", "customer.settings"]);
  const viewer = await user("settings-viewer", ["customer.view"]);
  const route = "/api/v1/customer-settings/history";
  assert.equal((await call(settings, route)).status, 200);
  assert.equal((await call(viewer, route)).status, 403);
  await db.execute(`DELETE role_permissions FROM role_permissions JOIN permissions
    ON permissions.id = role_permissions.permission_id
    WHERE role_permissions.role_id = ? AND permissions.name = 'customer.settings'`, [settings.roleId]);
  const stale = await call(settings, route);
  assert.equal(stale.status, 403);
  assert.equal(stale.body.error.code, "PERMISSION_STALE");
});

integrationTest("Customer settings history pages only singleton changes and preserves nullable snapshots", async (t) => {
  const { db, now, user, customer, event, call } = await fixture(t);
  const manager = await user("settings-history", ["customer.view", "customer.settings"]);
  const customerId = await customer("history-excluded");
  const occurredAt = now + 60_000;
  const [[count]] = await db.query(`SELECT COUNT(*) AS total FROM customer_audit_logs WHERE
    target_type='setting' AND target_id=1 AND action='setting.update' AND customer_id IS NULL`);
  const ids = [];
  for (let index = 0; index < 21; index += 1) {
    ids.push(await event({
      customerId: null, actor: manager, action: "setting.update", targetId: 1, targetType: "setting", occurredAt,
      detail: index === 0 ? null : { before: { requireActivationApproval: false }, after: { requireActivationApproval: true } }
    }));
  }
  await event({ customerId: null, actor: manager, action: "catalog.update", targetId: 1, targetType: "setting", occurredAt });
  await event({ customerId, actor: manager, action: "setting.update", targetId: 1, targetType: "setting", occurredAt });
  const route = "/api/v1/customer-settings/history";
  const first = await call(manager, route);
  assert.equal(first.status, 200);
  assert.equal(first.body.data.total, Number(count.total) + 21);
  assert.equal(first.body.data.pageSize, 20);
  assert.deepEqual(first.body.data.items.map(item => item.id), ids.slice(1).reverse());
  assert.deepEqual(first.body.data.items[0], {
    id: ids.at(-1), occurredAt, actorUsername: manager.name, reason: "Synthetic reason",
    before: { requireActivationApproval: false }, after: { requireActivationApproval: true }
  });
  const next = await call(manager, `${route}?page=2`);
  assert.equal(next.status, 200);
  assert.equal(next.body.data.page, 2);
  assert.deepEqual(next.body.data.items[0], {
    id: ids[0], occurredAt, actorUsername: manager.name, reason: "Synthetic reason",
    before: { requireActivationApproval: null }, after: { requireActivationApproval: null }
  });
  assert.equal((await call(manager, `${route}?pageSize=50`)).status, 400);

  const reviewer = await user("settings-reviewer", ["customer.view", "customer.approval"]);
  const rollback = new Error("discard dedicated approval and setting test rows");
  await assert.rejects(db.withTransaction(async (connection) => {
    for (const [status, decidedAt, decidedBy] of [["pending", null, null], ["approved", now, reviewer.id]]) {
      await connection.execute(`INSERT INTO customer_activation_requests
        (customer_id, requested_by, assigned_approver_id, customer_version, critical_snapshot_hash,
         summary, approval_setting_value, approval_setting_version, requested_at, status, decided_at, decided_by)
        VALUES (?, ?, ?, 1, ?, '{}', 1, 1, ?, ?, ?, ?)`,
      [customerId, manager.id, reviewer.id, randomBytes(32), now, status, decidedAt, decidedBy]);
    }
    const read = async () => (await connection.execute(`SELECT status, version, assigned_approver_id,
      decided_at, decided_by, approval_setting_version FROM customer_activation_requests WHERE customer_id=? ORDER BY id`, [customerId]))[0];
    const before = await read();
    assert.equal(before.length, 2);
    const [[original]] = await connection.execute("SELECT require_activation_approval, version FROM customer_settings WHERE id=1");
    const service = new CustomerSettingsService({ database: { withTransaction: (work) => work(connection) }, time: { nowMs: () => now } });
    const next = await service.updateSettings({
      actorId: manager.id, claimedRoles: [manager.name], claimedPermissions: ["customer.view", "customer.settings"],
      version: Number(original.version), requireActivationApproval: !Number(original.require_activation_approval), reason: "Synthetic prospective settings change"
    });
    assert.equal(next.version, Number(original.version) + 1);
    assert.equal(next.requireActivationApproval, !Number(original.require_activation_approval));
    assert.deepEqual(await read(), before);
    throw rollback;
  }), (error) => error === rollback || error.cause === rollback);

});
