import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";

const enabled = process.env.DB_INTEGRATION_TESTS === "1";
const integrationTest = enabled ? test : test.skip;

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

integrationTest("TC-012 real HTTP authentication and authorized admin flow", async (t) => {
  const source = defaultConfigurationSource();
  const application = await createApplication({
    configurationSource: { ...source, application: { ...source.application, port: 0 } },
    serviceDiscoveryOptions: {
      additionalModuleUrls: [
        new URL("../../src/modules/businessMaster/BusinessMasterService.js", import.meta.url).href,
        new URL("../../src/modules/supplier/SupplierProviderServices.js", import.meta.url).href
      ]
    }
  });
  const db = application.services.require("mysqldatabase");
  const nowMs = Date.now();
  const suffix = randomUUID().slice(0, 8);
  const roleName = `bm-role-${suffix}`;
  const username = `bm-user-${suffix}`;
  const passwordHash = await hashPassword("Business-Master-Test-1!");
  const [roleResult] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [roleName, nowMs]);
  for (const permissionName of ["business_master.view", "business_master.mgmt"]) {
    const [[permission]] = await db.query("SELECT id FROM permissions WHERE name = ?", [permissionName]);
    await db.execute("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)", [roleResult.insertId, permission.id]);
  }
  const [userResult] = await db.execute(
    "INSERT INTO users (username, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [username, passwordHash, "Business Master Integration", nowMs, nowMs]
  );
  await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userResult.insertId, roleResult.insertId]);
  const jwt = application.services.require("jwt");
  const version = await application.services.require("tokenRevocation").currentVersion(String(userResult.insertId));
  const token = await jwt.issue(
    { roles: [roleName], permissions: ["business_master.view", "business_master.mgmt"] },
    { subject: String(userResult.insertId), version, authTime: Math.floor(nowMs / 1000) }
  );
  const termIds = [];
  let customerId = null, invoiceId = null, creditId = null;
  const currencyCode = "NZD";
  t.after(async () => {
    await db.execute("DELETE FROM business_master_audit_logs WHERE actor_user_id = ?", [userResult.insertId]);
    for (const id of termIds) await db.execute("DELETE FROM payment_terms WHERE id = ?", [id]);
    if (creditId !== null) await db.execute("DELETE FROM ar_credit_notes WHERE id = ?", [creditId]);
    if (invoiceId !== null) await db.execute("DELETE FROM ar_invoices WHERE id = ?", [invoiceId]);
    if (customerId !== null) await db.execute("DELETE FROM customers WHERE id = ?", [customerId]);
    await db.execute("DELETE FROM currencies WHERE code = ?", [currencyCode]);
    await db.execute("DELETE FROM user_roles WHERE user_id = ?", [userResult.insertId]);
    await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleResult.insertId]);
    await db.execute("DELETE FROM users WHERE id = ?", [userResult.insertId]);
    await db.execute("DELETE FROM roles WHERE id = ?", [roleResult.insertId]);
    await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(userResult.insertId)]);
    await application.shutdown("business_master_http_test_complete");
  });

  const { url } = await application.start();
  assert.equal((await request(`${url}/api/v1/business-master/currencies`)).status, 401);

  const createKey = randomUUID();
  const createBody = { code: ` ${currencyCode} `, name: "New Zealand Dollar", decimalPlaces: 2 };
  const created = await request(`${url}/api/v1/business-master/currencies`, { method: "POST", token, key: createKey, body: createBody });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.code, currencyCode);
  const replay = await request(`${url}/api/v1/business-master/currencies`, { method: "POST", token, key: createKey, body: createBody });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  const reused = await request(`${url}/api/v1/business-master/currencies`, { method: "POST", token, key: createKey, body: { ...createBody, name: "Different" } });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.error.code, "IDEMPOTENCY_CONFLICT");

  const protectedPatch = await request(`${url}/api/v1/business-master/currencies/${currencyCode}`, {
    method: "PATCH", token, key: randomUUID(), body: { name: "NZ Dollar", decimalPlaces: 3, version: 1 }
  });
  assert.equal(protectedPatch.status, 400);

  const preview = await request(`${url}/api/v1/business-master/currencies/${currencyCode}/impact-preview`, {
    method: "POST", token, key: randomUUID(), body: { operation: "DEACTIVATE", version: 1, proposedChange: {} }
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.results.length, 6);
  assert.deepEqual(
    preview.body.data.results.map(({ checkerId, status, activeDefaultCount, openUseCount, historicalCount }) => ({ checkerId, status, activeDefaultCount, openUseCount, historicalCount })),
    [
      { checkerId: "ap", status: "READY", activeDefaultCount: 0, openUseCount: 0, historicalCount: 0 },
      { checkerId: "ar", status: "READY", activeDefaultCount: 0, openUseCount: 0, historicalCount: 0 },
      { checkerId: "customer", status: "READY", activeDefaultCount: 0, openUseCount: 0, historicalCount: 0 },
      { checkerId: "purchasing", status: "READY", activeDefaultCount: 0, openUseCount: 0, historicalCount: 0 },
      { checkerId: "sales", status: "READY", activeDefaultCount: 0, openUseCount: 0, historicalCount: 0 },
      { checkerId: "supplier", status: "READY", activeDefaultCount: 0, openUseCount: 0, historicalCount: 0 }
    ]
  );
  const rejected = await request(`${url}/api/v1/business-master/currencies/${currencyCode}/deactivate`, {
    method: "POST", token, key: randomUUID(), body: { version: 1, reason: "stale impact test", impactToken: "invalid-token" }
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, "IMPACT_TOKEN_INVALID");

  const code = `BM-${suffix}`, name = `Credit reference ${suffix}`;
  const [{ insertId: customer }] = await db.query("INSERT INTO customers SET ?", [{
    customer_code: code, customer_code_key: code.toLowerCase(), legal_name: name, legal_name_key: name.toLowerCase(),
    default_currency_code: "HKD", status: "active", version: 1, created_at: nowMs, updated_at: nowMs
  }]);
  customerId = customer;
  const party = { customer_id: customerId, customer_code_snapshot: code, customer_name_snapshot: name, currency_code: currencyCode,
    currency_decimal_places: 2, created_by_label: "fixture", created_at: nowMs, updated_at: nowMs };
  const [{ insertId: invoice }] = await db.query("INSERT INTO ar_invoices SET ?", [{
    ...party, status: "CONFIRMED", invoice_date: "2026-01-01", due_date: "2026-01-01",
    total_amount: "10.0000", allocated_amount: "10.0000", outstanding_amount: "0.0000"
  }]);
  invoiceId = invoice;
  const [{ insertId: credit }] = await db.query("INSERT INTO ar_credit_notes SET ?", [{
    ...party, invoice_id: invoiceId, credit_date: "2026-01-01", reason: "Impact preview fixture", total_amount: "5.0000", available_amount: "5.0000"
  }]);
  creditId = credit;
  const changed = await request(`${url}/api/v1/business-master/currencies/${currencyCode}/deactivate`, {
    method: "POST", token, key: randomUUID(), body: { version: 1, reason: "credit added since preview", impactToken: preview.body.data.impactToken }
  });
  assert.equal(changed.body.error.code, "IMPACT_CHANGED");
  const currentPreview = await request(`${url}/api/v1/business-master/currencies/${currencyCode}/impact-preview`, {
    method: "POST", token, key: randomUUID(), body: { operation: "DEACTIVATE", version: 1, proposedChange: {} }
  });
  assert.equal(currentPreview.status, 200, JSON.stringify(currentPreview.body));
  const ar = currentPreview.body.data.results.find(({ checkerId }) => checkerId === "ar");
  assert.deepEqual([ar.openUseCount, ar.historicalCount], [1, 1]);
  const deactivateUrl = `${url}/api/v1/business-master/currencies/${currencyCode}/deactivate`;
  const deactivateOptions = {
    method: "POST", token, key: randomUUID(),
    body: { version: 1, reason: "integration test", impactToken: currentPreview.body.data.impactToken }
  };
  const deactivated = await request(deactivateUrl, deactivateOptions);
  assert.equal(deactivated.status, 200);
  assert.equal(deactivated.body.data.status, "INACTIVE");
  const repeated = await request(deactivateUrl, deactivateOptions);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(repeated.body.data, deactivated.body.data);

  const listUrl = `${url}/api/v1/business-master/currencies?q=${currencyCode}&status=INACTIVE&sort=code&pageSize=10`;
  const listing = await request(listUrl, { token });
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.body.data, { items: [deactivated.body.data], total: 1, page: 1, pageSize: 10 });
  const secondPage = await request(listUrl + "&page=2", { token });
  assert.equal(secondPage.status, 200);
  assert.deepEqual(secondPage.body.data, { items: [], total: 1, page: 2, pageSize: 10 });
  const audit = await request(`${url}/api/v1/business-master/audit?entityType=CURRENCY&entityKey=${currencyCode}`, { token });
  assert.equal(audit.status, 200, JSON.stringify(audit.body));
  assert.deepEqual(new Set(audit.body.data.items.map((entry) => entry.result)), new Set(["SUCCESS", "REJECTED"]));

  assert.equal(audit.body.data.items.filter(entry => entry.action === "DEACTIVATE" && entry.result === "SUCCESS").length, 1);

  const termsUrl = `${url}/api/v1/business-master/payment-terms`;
  const post = (path, body) => request(path, { method: "POST", token, key: randomUUID(), body });
  for (const [calculationType, dueDays, dueDate] of [
    ["IMMEDIATE", null, "2024-02-28"], ["NET_DAYS", 30, "2024-03-29"],
    ["END_OF_MONTH", null, "2024-02-29"], ["MANUAL", null, null]
  ]) {
    const term = await post(termsUrl, {
      code: `${calculationType}-${suffix}`, name: calculationType, description: "", calculationType, dueDays
    });
    assert.equal(term.status, 201);
    const { id, version } = term.body.data;
    termIds.push(id);
    const calculateUrl = `${termsUrl}/${id}/calculate`;
    const body = { baseDate: "2024-02-28", expectedVersion: version };
    const calculated = await post(calculateUrl, body);
    assert.equal(calculated.status, 200);
    assert.equal(calculated.body.data.dueDate, dueDate);
    assert.equal(calculated.body.data.requiresManualDueDate, calculationType === "MANUAL");
    if (calculationType === "NET_DAYS") {
      const january = await post(calculateUrl, { ...body, baseDate: "2026-01-31" });
      assert.equal(january.body.data.dueDate, "2026-03-02");
      const stale = await post(calculateUrl, { ...body, expectedVersion: version + 1 });
      assert.deepEqual([stale.status, stale.body.error.code], [409, "VERSION_CONFLICT"]);
      const invalid = await post(calculateUrl, { ...body, baseDate: "2025-02-29" });
      assert.deepEqual([invalid.status, invalid.body.error.code], [400, "BASE_DATE_INVALID"]);
      await db.execute("UPDATE payment_terms SET status = 'INACTIVE' WHERE id = ?", [id]);
      const inactive = await post(calculateUrl, body);
      assert.deepEqual([inactive.status, inactive.body.error.code], [409, "PAYMENT_TERM_NOT_ACTIVE"]);
    }
  }

  const beforeAudit = await db.query("SELECT id FROM business_master_audit_logs WHERE actor_user_id = ? ORDER BY id", [userResult.insertId]);
  await db.execute(
    "DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ? AND p.name = ?",
    [roleResult.insertId, "business_master.mgmt"]
  );
  const refused = await request(`${url}/api/v1/business-master/currencies/${currencyCode}`, {
    method: "PATCH", token, key: randomUUID(), body: { name: "Proposed rename", version: deactivated.body.data.version }
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, "PERMISSION_STALE");
  const [[stored]] = await db.query("SELECT name, version FROM currencies WHERE code = ?", [currencyCode]);
  assert.deepEqual([stored.name, Number(stored.version)], [createBody.name, deactivated.body.data.version]);
  const afterAudit = await db.query("SELECT id FROM business_master_audit_logs WHERE actor_user_id = ? ORDER BY id", [userResult.insertId]);
  assert.deepEqual(afterAudit[0], beforeAudit[0]);
});
