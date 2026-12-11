import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

function request(url, { method = "GET", token, key, body } = {}) {
  return fetch(url, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  }).then(async (response) => ({ status: response.status, headers: response.headers, body: await response.json() }));
}

integrationTest("TC-012 Customer HTTP create, replay, list, update and operation result are durable", async (t) => {
  const source = defaultConfigurationSource();
  const application = await createApplication({
    configurationSource: { ...source, application: { ...source.application, port: 0 } }
  });
  const db = application.services.require("mysqldatabase");
  const nowMs = Date.now();
  const suffix = randomUUID().slice(0, 8);
  const roleName = `customer-role-${suffix}`;
  const username = `customer-user-${suffix}`;
  const customerCode = `CUS-${suffix}`;
  let userId = null;
  let roleId = null;
  let customerId = null;
  t.after(async () => {
    if (customerId) {
      await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [customerId]);
      await db.execute("DELETE FROM customer_operation_requests WHERE resource_type = 'customer' AND resource_id = ?", [customerId]);
      await db.execute("DELETE FROM customers WHERE id = ?", [customerId]);
    }
    if (userId) {
      await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(userId)]);
      await db.execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
      await db.execute("DELETE FROM users WHERE id = ?", [userId]);
    }
    if (roleId) {
      await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
      await db.execute("DELETE FROM roles WHERE id = ?", [roleId]);
    }
    await application.shutdown("customer_root_http_test_complete");
  });

  const [role] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [roleName, nowMs]);
  roleId = Number(role.insertId);
  for (const permissionName of ["customer.view", "customer.mgmt"]) {
    const [[permission]] = await db.query("SELECT id FROM permissions WHERE name = ?", [permissionName]);
    await db.execute("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)", [roleId, permission.id]);
  }
  const [user] = await db.execute(
    "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [username, await hashPassword("Customer-Root-Test-1!"), "Customer Root Integration", nowMs, nowMs]
  );
  userId = Number(user.insertId);
  await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
  const jwt = application.services.require("jwt");
  const version = await application.services.require("tokenRevocation").currentVersion(String(userId));
  const token = await jwt.issue(
    { roles: [roleName], permissions: ["customer.view", "customer.mgmt"] },
    { subject: String(userId), version, authTime: Math.floor(nowMs / 1000) }
  );

  const { url } = await application.start();
  const createKey = randomUUID();
  const createBody = { customerCode: ` ${customerCode} `, legalName: " Acme Customer Limited ", tradingName: " Acme " };
  const created = await request(`${url}/api/v1/customers/create`, { method: "POST", token, key: createKey, body: createBody });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  customerId = created.body.data.customer.id;
  assert.equal(created.body.data.customer.status, "draft");
  const operationId = created.body.data.operation.operationId;

  const replay = await request(`${url}/api/v1/customers/create`, { method: "POST", token, key: createKey, body: createBody });
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal(replay.body.data.customer.id, customerId);

  const listed = await request(`${url}/api/v1/customers?q=${encodeURIComponent(customerCode.slice(0, 7))}`, { token });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.data.items[0].id, customerId);
  const filtered = await request(`${url}/api/v1/customers?status[]=draft&missing[]=credit&missing[]=contactDefault&createdFrom=0&sortBy=accountManager&sortDirection=asc`, { token });
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
  assert.ok(filtered.body.data.items.some((item) => item.id === customerId));

  const updateBody = {
    legalName: "Acme Customer Limited", tradingName: "Acme Updated", defaultCurrencyCode: null,
    defaultPaymentTermId: null, accountManagerUserId: null, categoryId: null, industryId: null,
    territoryId: null, website: "", generalPhone: "", generalEmail: "", notes: "", version: 1,
    reason: "integration update"
  };
  const updated = await request(`${url}/api/v1/customers/${customerId}/update`, { method: "POST", token, key: randomUUID(), body: updateBody });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.data.customer.version, 2);

  const addressBody = { label: "Warehouse", addressLine1: "1 Harbour Road", countryCode: "HK", purposes: [{ code: "shipping", isDefault: true }] };
  const address = await request(`${url}/api/v1/customers/${customerId}/addresses/create`, { method: "POST", token, key: randomUUID(), body: addressBody });
  assert.equal(address.status, 201, JSON.stringify(address.body));
  const addressId = address.body.data.id;
  assert.equal(address.body.data.version, 1);
  const detail = await request(`${url}/api/v1/customers/${customerId}`, { token });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.addresses[0].id, addressId);
  assert.deepEqual(detail.body.data.addresses[0].purposes, [{ code: "shipping", isDefault: true }]);
  assert.deepEqual(detail.body.data.contacts, []);
  assert.deepEqual(detail.body.data.identifiers, []);
  assert.equal(detail.body.data.credit.status, "not_configured");
  const listedAddresses = await request(`${url}/api/v1/customers/${customerId}/addresses?page=1&pageSize=10`, { token });
  assert.equal(listedAddresses.status, 200, JSON.stringify(listedAddresses.body));
  assert.equal(listedAddresses.body.data.items[0].id, addressId);
  assert.equal(listedAddresses.body.data.total, 1);
  const listedContacts = await request(`${url}/api/v1/customers/${customerId}/contacts`, { token });
  assert.equal(listedContacts.status, 200, JSON.stringify(listedContacts.body));
  assert.deepEqual(listedContacts.body.data.items, []);
  const listedIdentifiers = await request(`${url}/api/v1/customers/${customerId}/identifiers`, { token });
  assert.equal(listedIdentifiers.status, 200, JSON.stringify(listedIdentifiers.body));
  assert.deepEqual(listedIdentifiers.body.data.items, []);
  const addressUpdate = await request(`${url}/api/v1/customers/${customerId}/addresses/${addressId}/update`, { method: "POST", token, key: randomUUID(), body: { ...addressBody, label: "Main Warehouse", version: 1, reason: "label correction" } });
  assert.equal(addressUpdate.status, 200, JSON.stringify(addressUpdate.body));
  assert.equal(addressUpdate.body.data.version, 2);
  const addressDeactivate = await request(`${url}/api/v1/customers/${customerId}/addresses/${addressId}/deactivate`, { method: "POST", token, key: randomUUID(), body: { version: 2, reason: "warehouse closed" } });
  assert.equal(addressDeactivate.status, 200, JSON.stringify(addressDeactivate.body));
  assert.equal(addressDeactivate.body.data.status, "inactive");
  const [[addressAudit]] = await db.query("SELECT COUNT(*) AS count FROM customer_audit_logs WHERE customer_id = ? AND action IN ('customer.address.create','customer.address.update','customer.address.deactivate')", [customerId]);
  assert.equal(Number(addressAudit.count), 3);
  const [[correlatedAddressAudit]] = await db.query("SELECT COUNT(*) AS count FROM customer_audit_logs WHERE customer_id = ? AND action LIKE 'customer.address.%' AND request_id <> '' AND ip <> ''", [customerId]);
  assert.equal(Number(correlatedAddressAudit.count), 3);

  const operation = await request(`${url}/api/v1/customer-operations/${operationId}`, { token });
  assert.equal(operation.status, 200, JSON.stringify(operation.body));
  assert.equal(operation.body.data.resourceId, customerId);
  assert.equal(operation.body.data.status, "succeeded");

  // Legacy incomplete Drafts can exist even though the current create form requires identity fields.
  for (const missing of ["customerCode", "legalName", "defaultCurrencyCode"]) {
    const code = missing === "customerCode" ? "" : `INCOMPLETE-${missing}-${suffix}`;
    const legalName = missing === "legalName" ? "" : `Incomplete ${missing} ${suffix}`;
    const currency = missing === "defaultCurrencyCode" ? null : "HKD";
    const [legacy] = await db.execute(`INSERT INTO customers
      (customer_code, customer_code_key, legal_name, legal_name_key, default_currency_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, [code, code.toLowerCase(), legalName, legalName.toLowerCase(), currency, nowMs, nowMs]);
    try {
      const rejected = await request(`${url}/api/v1/customers/${legacy.insertId}/activate`, {
        method: "POST", token, key: randomUUID(), body: { version: 1 }
      });
      assert.equal(rejected.status, 400, missing);
      assert.equal(rejected.body.error.code, "CUSTOMER_ACTIVATION_INCOMPLETE", missing);
      const [[draft]] = await db.execute("SELECT status, version FROM customers WHERE id = ?", [legacy.insertId]);
      assert.deepEqual([draft.status, Number(draft.version)], ["draft", 1], missing);
      const [[audits]] = await db.execute("SELECT COUNT(*) AS total FROM customer_audit_logs WHERE customer_id = ?", [legacy.insertId]);
      assert.equal(Number(audits.total), 0, missing);
    } finally {
      await db.execute("DELETE FROM customer_audit_logs WHERE customer_id = ?", [legacy.insertId]);
      await db.execute("DELETE FROM customer_operation_requests WHERE actor_user_id = ? AND resource_id = ? AND resource_type IN ('customer','customer_activation_approval')", [userId, legacy.insertId]);
      await db.execute("DELETE FROM customer_activation_requests WHERE customer_id = ?", [legacy.insertId]);
      await db.execute("DELETE FROM customers WHERE id = ?", [legacy.insertId]);
    }
  }
});
