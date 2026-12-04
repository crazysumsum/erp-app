import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";
import { createTestDevice } from "../../test-support/testDevice.js";

const integration = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function fixture(t) {
  const source = defaultConfigurationSource();
  const app = await createApplication({
    configurationSource: { ...source, application: { ...source.application, port: 0 } }
  });
  const db = app.services.require("mysqldatabase");
  const { url } = await app.start();
  const tag = `uat060061-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const password = randomUUID();
  const subjects = [];
  const roles = [];
  const rows = [];
  t.after(async () => {
    try {
      for (const [table, column, value] of rows.reverse()) {
        await db.execute(`DELETE FROM ${table} WHERE ${column} = ?`, [value]);
      }
      for (const userId of subjects) {
        await db.execute("DELETE FROM customer_audit_logs WHERE actor_user_id = ?", [userId]);
        await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(userId)]);
        await db.execute("DELETE FROM user_devices WHERE user_id = ?", [userId]);
        await db.execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
        await db.execute("DELETE FROM users WHERE id = ?", [userId]);
      }
      for (const roleId of roles) {
        await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
        await db.execute("DELETE FROM roles WHERE id = ?", [roleId]);
      }
    } finally {
      await app.shutdown("customer_uat_060_061_complete");
    }
  });

  async function actor(label, permissions, { signed = false, status = "active" } = {}) {
    const name = `${tag}-${label}`;
    const [user] = await db.execute(
      "INSERT INTO users (username, display_name, password_hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [name, name, signed ? await hashPassword(password) : "unused", status, now, now]
    );
    const id = Number(user.insertId);
    subjects.push(id);
    if (permissions.length === 0) return { id, name };
    const [role] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [name, now]);
    const roleId = Number(role.insertId);
    roles.push(roleId);
    await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [id, roleId]);
    for (const permission of permissions) {
      const [grant] = await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?",
        [roleId, permission]);
      assert.equal(grant.affectedRows, 1);
    }
    const device = signed ? await createTestDevice() : null;
    if (device) {
      await db.execute(
        "INSERT INTO user_devices (user_id, device_id, public_key, label, status, requested_at, requested_ip, requested_ua, reviewed_at) VALUES (?, ?, ?, '', 'approved', ?, '', '', ?)",
        [id, device.deviceId, device.publicKeyDer, now, now]
      );
    }
    const version = await app.services.require("tokenRevocation").currentVersion(String(id));
    const token = await app.services.require("jwt").issue({
      roles: [name], permissions, ...(device && { did: device.deviceId })
    }, { subject: String(id), version, authTime: Math.floor(now / 1000) });
    return { id, name, device, token, roleId };
  }

  async function request(user, path, value) {
    const method = value === undefined ? "GET" : "POST";
    const body = value === undefined ? undefined : JSON.stringify({ ...value, password });
    const signed = body !== undefined && user.device ? await user.device.headers({ method, path, body, token: user.token }) : {};
    const response = await fetch(new URL(path, url), {
      method, headers: { ...signed, Authorization: `Bearer ${user.token}` }, body
    });
    return { status: response.status, body: await response.json() };
  }
  return { db, tag, now, rows, actor, request };
}

integration("Customer catalog writes return closed HTTP responses for all three catalogs", async (t) => {
  const { db, tag, rows, actor, request } = await fixture(t);
  const admin = await actor("settings", ["customer.view", "customer.settings"], { signed: true });
  const observed = [];
  for (const catalog of ["categories", "industries", "territories"]) {
    const path = `/api/v1/customer-catalog/${catalog}`;
    const table = `customer_${catalog}`;
    const fields = { code: tag.toUpperCase(), name: `Synthetic ${catalog}`, description: "", sortOrder: 3 };
    const reason = "Synthetic catalog change";
    rows.push([table, "code_key", tag]);
    const created = await request(admin, `${path}/create`, { ...fields, reason });
    const [[row]] = await db.execute(`SELECT id, version FROM ${table} WHERE code_key = ?`, [tag]);
    assert.ok(row, `${catalog}: create committed`);
    const id = Number(row.id);
    const changed = { ...fields, description: "Synthetic description", sortOrder: 4 };
    const updated = await request(admin, `${path}/${id}/update`, { ...changed, version: 1, reason });
    const deactivated = await request(admin, `${path}/${id}/deactivate`, { version: 2, reason });
    observed.push({ catalog, id, fields, changed, created, updated, deactivated });
  }

  assert.deepEqual(observed.map(({ catalog, created, updated, deactivated }) =>
    [catalog, created.status, updated.status, deactivated.status]), [
    ["categories", 201, 200, 200], ["industries", 201, 200, 200], ["territories", 201, 200, 200]
  ]);
  for (const { id, fields, changed, created, updated, deactivated } of observed) {
    const createdAt = created.body.data.createdAt;
    assert.ok(Number.isSafeInteger(createdAt) && createdAt > 0);
    for (const [response, values, status, version] of [
      [created, fields, "active", 1], [updated, changed, "active", 2], [deactivated, changed, "inactive", 3]
    ]) {
      const updatedAt = response.body.data.updatedAt;
      assert.ok(Number.isSafeInteger(updatedAt) && updatedAt >= createdAt);
      assert.deepEqual(response.body.data, { id, ...values, status, version, createdAt, updatedAt });
    }
  }
  const [audit] = await db.execute(
    "SELECT action, COUNT(*) AS count FROM customer_audit_logs WHERE actor_user_id = ? GROUP BY action ORDER BY action", [admin.id]
  );
  assert.deepEqual(audit.map(({ action, count }) => [action, Number(count)]), [
    ["catalog.create", 3], ["catalog.deactivate", 3], ["catalog.update", 3]
  ]);
});

integration("Customer edit options are fresh, active-only and scoped to Customer managers", async (t) => {
  const { db, tag, now, rows, actor, request } = await fixture(t);
  const editor = await actor("editor", ["customer.view", "customer.mgmt"]);
  const viewer = await actor("viewer", ["customer.view"]);
  const activeManager = await actor("active", []);
  const inactiveManager = await actor("disabled", [], { status: "disabled" });
  for (const status of ["ACTIVE", "INACTIVE"]) {
    const code = `${tag}-${status}`;
    const [term] = await db.execute(
      "INSERT INTO payment_terms (code, code_key, name, calculation_type, status, version, created_at, updated_at) VALUES (?, ?, ?, 'IMMEDIATE', ?, 1, ?, ?)",
      [code, code.toUpperCase(), code, status, now, now]
    );
    rows.push(["payment_terms", "id", term.insertId]);
  }
  const path = "/api/v1/customer-lookups/edit-options";
  const result = await request(editor, path);
  assert.equal(result.status, 200);
  const { paymentTerms, accountManagers } = result.body.data;
  assert.deepEqual(paymentTerms.filter(({ code }) => code.startsWith(tag)), [{
    id: Number(rows[0][2]), code: `${tag}-ACTIVE`, name: `${tag}-ACTIVE`
  }]);
  assert.deepEqual(accountManagers.filter(({ id }) => [activeManager.id, inactiveManager.id].includes(id)),
    [{ id: activeManager.id, name: activeManager.name }]);
  assert.equal((await request(viewer, path)).status, 403);
  await db.execute("DELETE FROM role_permissions WHERE role_id = ? AND permission_id IN (SELECT id FROM permissions WHERE name = 'customer.mgmt')", [editor.roleId]);
  const stale = await request(editor, path);
  assert.equal(stale.status, 403);
  assert.equal(stale.body.error.code, "PERMISSION_STALE");
});
