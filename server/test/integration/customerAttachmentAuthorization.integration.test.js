import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const general = ["customer.view", "customer.mgmt"];
const bank = ["customer.view", "customer.bank.view", "customer.bank.mgmt"];

function attachmentForm() {
  const form = new FormData();
  form.set("displayName", "Synthetic contract");
  form.set("documentType", "contract");
  form.set("sensitivity", "general");
  form.set("reason", "Attachment authorization regression");
  form.set("file", new Blob(["%PDF-1.7\nsynthetic contract\n%%EOF\n"], { type: "application/pdf" }), "synthetic.pdf");
  return form;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "customer-attachment-authorization-"));
  let application = null;
  const users = [];
  const roles = [];
  let customerId = null;
  t.after(async () => {
    try {
      if (!application) return;
      const db = application.services.require("mysqldatabase");
      if (customerId) {
        await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [customerId]);
        await db.execute("DELETE FROM customers WHERE id = ?", [customerId]);
      }
      for (const userId of users) {
        await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(userId)]);
        await db.execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
        await db.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ?", [userId]);
        await db.execute("DELETE FROM users WHERE id = ?", [userId]);
      }
      for (const roleId of roles) {
        await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
        await db.execute("DELETE FROM roles WHERE id = ?", [roleId]);
      }
    } finally {
      await application?.shutdown("customer_attachment_authorization_test_complete");
      await rm(root, { recursive: true, force: true });
    }
  });

  const source = defaultConfigurationSource();
  const tempRoot = path.join(root, "temp");
  application = await createApplication({ configurationSource: {
    ...source,
    application: { ...source.application, port: 0 },
    customer: { ...source.customer, attachment: {
      ...source.customer.attachment, generalRoot: path.join(root, "general"),
      bankSensitiveRoot: path.join(root, "bank"), tempRoot,
      malwareScanner: { mode: "clamd", host: "127.0.0.1", port: 1, timeoutMs: 1000 }
    } }
  } });
  const db = application.services.require("mysqldatabase");
  const suffix = randomUUID().slice(0, 8);
  const now = Date.now();
  const [customer] = await db.execute(
    "INSERT INTO customers (customer_code,customer_code_key,legal_name,legal_name_key,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    [`AUTH-${suffix}`, `auth-${suffix}`, `Attachment Auth ${suffix}`, `attachment auth ${suffix}`, now, now]
  );
  customerId = customer.insertId;

  async function actor(permissions) {
    const name = `attach-auth-${suffix}-${roles.length}`;
    const [role] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [name, now]);
    roles.push(role.insertId);
    for (const permission of permissions) {
      const [grant] = await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [role.insertId, permission]);
      assert.equal(grant.affectedRows, 1);
    }
    const [user] = await db.execute("INSERT INTO users (username,password_hash,display_name,created_at,updated_at) VALUES (?,?,?,?,?)",
      [name, "unused", name, now, now]);
    users.push(user.insertId);
    await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [user.insertId, role.insertId]);
    const subject = String(user.insertId);
    const version = await application.services.require("tokenRevocation").currentVersion(subject);
    const token = await application.services.require("jwt").issue({ roles: [name], permissions },
      { subject, version, authTime: Math.floor(now / 1000) });
    return { token, userId: user.insertId, roleId: role.insertId };
  }

  const { url } = await application.start();
  async function upload(token, body, contentType) {
    const headers = { Authorization: `Bearer ${token}`, "Idempotency-Key": randomUUID() };
    if (contentType) headers["Content-Type"] = contentType;
    const response = await fetch(`${url}/api/v1/customers/${customerId}/attachments/upload`, { method: "POST", headers, body });
    return [response.status, (await response.json()).error?.code];
  }

  async function assertNothingStaged(userId) {
    const files = await readdir(tempRoot).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    assert.deepEqual(files, []);
    const [[row]] = await db.query(
      "SELECT COUNT(*) AS count FROM customer_operation_requests WHERE actor_user_id = ? AND route_key = 'customer.attachment.upload'", [userId]
    );
    assert.equal(Number(row.count), 0);
  }

  return { actor, upload, assertNothingStaged, db };
}

integrationTest("Customer attachment upload denies stale database permissions after route access", async (t) => {
  const { actor, upload, assertNothingStaged, db } = await fixture(t);
  const { token, userId, roleId } = await actor(general);
  await db.execute("DELETE FROM role_permissions WHERE role_id = ? AND permission_id = (SELECT id FROM permissions WHERE name = 'customer.mgmt')", [roleId]);

  assert.deepEqual(await upload(token, attachmentForm()), [403, "PERMISSION_STALE"]);
  await assertNothingStaged(userId);
});

integrationTest("Customer attachment upload rejects incomplete permission groups before processing the body", async (t) => {
  const { actor, upload, assertNothingStaged } = await fixture(t);
  for (const permissions of [general, bank]) {
    const { token, userId } = await actor(permissions);
    assert.deepEqual(await upload(token, "{}", "application/json"), [415, "UPLOAD_CONTENT_TYPE_INVALID"]);
    await assertNothingStaged(userId);
  }
  for (const permissions of [["customer.view"], ["customer.mgmt"], ["customer.view", "customer.bank.mgmt"]]) {
    const { token, userId } = await actor(permissions);
    assert.deepEqual(await upload(token, "{}", "application/json"), [403, "Forbidden"]);
    await assertNothingStaged(userId);
  }
  const readOnly = await actor(["customer.view"]);
  assert.deepEqual(await upload(readOnly.token, attachmentForm()), [403, "Forbidden"]);
  await assertNothingStaged(readOnly.userId);
});
