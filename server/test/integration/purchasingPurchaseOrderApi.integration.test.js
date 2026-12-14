/**
 * TASK-015／TC-003：PO Draft create／update 經真 HTTP、真 JWT、真 framework idempotency 同真 MySQL（設計 §5.1、§5.2、§10.4）。
 *
 * 呢度證明嘅係接線：route、auth、permission、Idempotency-Key＝eventId、response schema 同真 provider。業務規則喺
 * purchasingPurchaseOrders.integration.test.js。HTTP 寫入一定 commit：user 同角色完咗刪走；PO、主檔、status history、operation、audit 同當月
 * purchasing_document_sequences 有 trigger 擋 DELETE，會留低。用 HKD、唔建 Payment Term（TC-001 要求冇 Payment Term）。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

function request(url, { method = "POST", token, key, body } = {}) {
  return fetch(url, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { "Idempotency-Key": key } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  }).then(async (response) => ({ status: response.status, requestId: response.headers.get("X-Request-Id"), body: await response.json() }));
}

/** 已 commit 嘅最少主檔；t.after 刪走 PO、主檔同 token version。 */
async function setup(t) {
  const source = defaultConfigurationSource();
  const application = await createApplication({ configurationSource: { ...source, application: { ...source.application, port: 0 } } });
  const db = application.services.require("mysqldatabase"), jwt = application.services.require("jwt");
  const tag = randomUUID().replaceAll("-", "").slice(0, 12), now = Date.now(), created = {};
  const insert = async (table, row) => Number((await db.query(`INSERT INTO ${table} SET ?`, [row]))[0].insertId);
  t.after(async () => {
    try {
      // PO 有 status history（只准新增），刪唔到；連帶佢 FK 住嘅主檔都留低，隨機 tag 唔會撞。user FK 係 SET NULL，所以 user 刪得走。
      for (const [table, column, id] of [["user_roles", "user_id", created.buyer],
        ["user_roles", "user_id", created.viewer], ["role_permissions", "role_id", created.mgmtRole], ["role_permissions", "role_id", created.viewRole],
        ["roles", "id", created.mgmtRole], ["roles", "id", created.viewRole], ["fr_token_versions", "subject", created.buyer && String(created.buyer)],
        ["fr_token_versions", "subject", created.viewer && String(created.viewer)], ["users", "id", created.buyer], ["users", "id", created.viewer]]) {
        if (id) await db.query(`DELETE FROM ${table} WHERE ${column} = ?`, [id]);
      }
    } finally { await application.shutdown("purchasing_po_api_integration_complete"); }
  });

  const actor = async (suffix, permission) => {
    const role = await insert("roles", { name: `po_api_${suffix}_${tag}`, created_at: now });
    await db.query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [role, permission]);
    const user = await insert("users", { username: `po_api_${suffix}_${tag}`, password_hash: "synthetic", display_name: `Buyer ${suffix}`,
      created_at: now, updated_at: now });
    await db.query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [user, role]);
    const version = await application.services.require("tokenRevocation").currentVersion(String(user));
    const token = await jwt.issue({ roles: [`po_api_${suffix}_${tag}`], permissions: [permission] },
      { subject: String(user), version, authTime: Math.floor(now / 1000) });
    return { role, user, token };
  };
  const mgmt = await actor("mgmt", "purchasing.mgmt");
  Object.assign(created, { mgmtRole: mgmt.role, buyer: mgmt.user });
  const view = await actor("view", "purchasing.view");
  Object.assign(created, { viewRole: view.role, viewer: view.user });
  created.supplier = await insert("suppliers", { supplier_code: `POA-${tag}`, supplier_code_key: `poa-${tag}`, supplier_name: "API Supplier",
    supplier_name_key: "api supplier", default_currency_code: "HKD", status: "active", created_at: now, updated_at: now });
  created.item = await insert("items", { name: `API ${tag}`, status: "active", created_at: now, updated_at: now });
  created.uom = await insert("item_uoms", { code: `A${tag}`, name: "Each", created_at: now, updated_at: now });
  created.sku = await insert("item_skus", { item_id: created.item, sku_code: `POA-${tag}`, sku_name: "API SKU", status: "active",
    created_at: now, updated_at: now });
  created.skuUom = await insert("item_sku_uoms", { sku_id: created.sku, uom_id: created.uom, to_base_factor: 1, is_base: 1, created_at: now, updated_at: now });
  const { url } = await application.start();
  const today = application.services.require("time").fileDate();
  const body = (overrides = {}) => ({ eventId: randomUUID(), supplierId: created.supplier, currencyCode: "HKD", orderDate: today,
    buyerId: created.buyer, lines: [{ skuId: created.sku, purchaseSkuUomId: created.skuUom, orderedQuantity: "2", unitPrice: "1.25" }], ...overrides });
  return { db, url, body, created, token: mgmt.token, viewToken: view.token };
}

integrationTest("Create 經 HTTP 回 201；同 key 同內容 replay、同 key 唔同內容 409；key 同 eventId 唔一致或者帶 client total 被拒", async (t) => {
  const { db, url, body, created, token } = await setup(t), input = body(), create = `${url}/api/v1/purchase-orders/create`;

  const first = await request(create, { token, key: input.eventId, body: input });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.match(first.body.data.number, /^PO-\d{6}-\d{6}$/u);
  assert.deepEqual({ ...first.body.data, id: 0, number: "" }, { id: 0, number: "", status: "DRAFT", version: 1, warnings: [], replayed: false });
  const [[header]] = await db.query("SELECT po_number, created_by, total_amount, buyer_label FROM purchase_orders WHERE id = ?", [first.body.data.id]);
  assert.deepEqual({ ...header }, { po_number: first.body.data.number, created_by: created.buyer, total_amount: "2.5000", buyer_label: "Buyer mgmt" });

  const [audit] = await db.query("SELECT correlation_id FROM purchasing_audit_logs WHERE purchase_order_id = ?", [first.body.data.id]);
  assert.ok(first.requestId);
  assert.deepEqual(audit.map(row => row.correlation_id), [first.requestId]);

  const replay = await request(create, { token, key: input.eventId, body: input });
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.body.data, first.body.data);
  const changed = await request(create, { token, key: input.eventId, body: { ...input, notes: "changed" } });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "IDEMPOTENCY_CONFLICT");

  const other = body();
  const mismatch = await request(create, { token, key: randomUUID(), body: other });
  assert.equal(mismatch.status, 400);
  assert.deepEqual(mismatch.body.error.details, { field: "eventId" });
  assert.equal(mismatch.body.error.code, "PURCHASING_INPUT_INVALID");
  const missing = await request(create, { token, body: other });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "IDEMPOTENCY_KEY_REQUIRED");
  const spoofed = body({ totalAmount: "0.01" });
  const total = await request(create, { token, key: spoofed.eventId, body: spoofed });
  assert.equal(total.status, 400);
  assert.equal(total.body.error.code, "PURCHASING_INPUT_INVALID");

  for (const unitPrice of ["-1.25", "1,25", "1.23456"]) {
    const invalid = body({ lines: [{ ...input.lines[0], unitPrice }] });
    const rejected = await request(create, { token, key: invalid.eventId, body: invalid });
    assert.deepEqual([rejected.status, rejected.body.error.code, rejected.body.error.details],
      [400, "PURCHASING_INPUT_INVALID", { field: "lines.0.unitPrice" }], JSON.stringify(rejected.body));
  }
  for (const [field, value] of [["currencyCode", "HK1"], ["supplierReference", "R".repeat(191)], ["notes", "字".repeat(2001)]]) {
    const invalid = body({ [field]: value });
    const rejected = await request(create, { token, key: invalid.eventId, body: invalid });
    assert.deepEqual([rejected.status, rejected.body.error.code, rejected.body.error.details],
      [400, "PURCHASING_INPUT_INVALID", { field }], JSON.stringify(rejected.body));
  }

  const [[{ count }]] = await db.query("SELECT COUNT(*) count FROM purchase_orders WHERE created_by = ?", [created.buyer]);
  assert.equal(Number(count), 1);
  const [operations] = await db.query("SELECT command_type FROM purchasing_operation_requests WHERE actor_user_id = ?", [created.buyer]);
  assert.deepEqual(operations.map((row) => row.command_type), ["CREATE_PURCHASE_ORDER"]);
});

integrationTest("Update 經 HTTP 回 200；舊 version 409 只回 currentVersion；冇 purchasing.mgmt 403、冇 token 401", async (t) => {
  const { db, url, body, created, token, viewToken } = await setup(t), input = body();
  const first = await request(`${url}/api/v1/purchase-orders/create`, { token, key: input.eventId, body: input });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const path = `${url}/api/v1/purchase-orders/${first.body.data.id}/update`;
  const [[line]] = await db.query("SELECT id FROM purchase_order_lines WHERE purchase_order_id = ?", [first.body.data.id]);

  const edit = body({ version: 1, notes: "第二版", lines: [{ id: Number(line.id), skuId: created.sku, purchaseSkuUomId: created.skuUom,
    orderedQuantity: "4", unitPrice: "1.25" }] });
  const updated = await request(path, { token, key: edit.eventId, body: edit });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.deepEqual(updated.body.data, { ...first.body.data, version: 2 });
  const [[header]] = await db.query("SELECT version, notes, total_amount FROM purchase_orders WHERE id = ?", [first.body.data.id]);
  assert.deepEqual({ ...header }, { version: 2, notes: "第二版", total_amount: "5.0000" });

  const stale = { ...edit, eventId: randomUUID(), notes: "舊版本" };
  const conflict = await request(path, { token, key: stale.eventId, body: stale });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "VERSION_CONFLICT");
  assert.deepEqual(conflict.body.error.details, { currentVersion: 2 });

  const viewOnly = body({ version: 2 });
  const forbidden = await request(path, { token: viewToken, key: viewOnly.eventId, body: viewOnly });
  assert.equal(forbidden.status, 403);
  const anonymous = await request(path, { key: viewOnly.eventId, body: viewOnly });
  assert.equal(anonymous.status, 401);
  const viewerCreate = body();
  assert.equal((await request(`${url}/api/v1/purchase-orders/create`, { token: viewToken, key: viewerCreate.eventId, body: viewerCreate })).status, 403);

  const [[after]] = await db.query("SELECT version, notes FROM purchase_orders WHERE id = ?", [first.body.data.id]);
  assert.deepEqual({ ...after }, { version: 2, notes: "第二版" });
  const [[{ count }]] = await db.query("SELECT COUNT(*) count FROM purchase_orders WHERE created_by = ?", [created.viewer]);
  assert.equal(Number(count), 0);
});

integrationTest("List 同 Detail 經 HTTP：view 讀到過咗 response schema 嘅安全 projection；mgmt 冇 view 403、冇 token 401、唔存在 404", async (t) => {
  const { url, body, created, token, viewToken } = await setup(t), input = body({ supplierReference: `REF-${randomUUID()}` });
  const { body: { data: po } } = await request(`${url}/api/v1/purchase-orders/create`, { token, key: input.eventId, body: input });
  const get = (path, options) => request(`${url}/api/v1/purchase-orders${path}`, { method: "GET", ...options });

  const list = await get(`?supplierId=${created.supplier}&status=DRAFT&hasOutstanding=false&pageSize=5&q=${encodeURIComponent(input.supplierReference)}`, { token: viewToken });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual([list.body.data.total, list.body.data.page, list.body.data.pageSize, list.body.data.items[0].id], [1, 1, 5, po.id]);
  assert.deepEqual([list.body.data.items[0].totalAmount, list.body.data.items[0].allowedActions], ["2.50", []]);

  const detail = await get(`/${po.id}`, { token: viewToken });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.deepEqual([detail.body.data.number, detail.body.data.lines[0].orderedBaseQuantity, detail.body.data.lines[0].lineAmount], [po.number, "2", "2.50"]);
  assert.deepEqual(detail.body.data.currentMasterDifferences, { supplier: null, lines: [] });

  const bad = await get("?sortBy=password_hash", { token: viewToken });
  assert.deepEqual([bad.status, bad.body.error.code, bad.body.error.details], [400, "PURCHASING_INPUT_INVALID", { field: "sortBy" }]);
  const search = await get("?q=" + "a".repeat(191), { token: viewToken });
  assert.deepEqual([search.status, search.body.error.code, search.body.error.details],
    [400, "PURCHASING_INPUT_INVALID", { field: "q" }], JSON.stringify(search.body));
  const invalidId = await get("/PO-invalid", { token: viewToken });
  assert.deepEqual([invalidId.status, invalidId.body.error.code, invalidId.body.error.details[0].path],
    [400, "REQUEST_VALIDATION_FAILED", "/id"], JSON.stringify(invalidId.body));
  const missing = await get(`/${Number.MAX_SAFE_INTEGER}`, { token: viewToken });
  assert.deepEqual([missing.status, missing.body.error.code], [404, "PURCHASE_ORDER_NOT_FOUND"]);
  assert.equal((await get(`/${po.id}`, { token })).status, 403, "六個權限互不繼承：mgmt 唔包 view");
  assert.equal((await get("", { token })).status, 403);
  assert.equal((await get(`/${po.id}`)).status, 401);
  assert.equal((await get("")).status, 401);
});

integrationTest("NFR-002 PO audit pages preserve order, total, permissions and safe fields", async (t) => {
  const { db, url, body, created, token, viewToken } = await setup(t), input = body();
  const base = url + "/api/v1/purchase-orders";
  const result = await request(base + "/create", { token, key: input.eventId, body: input });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const po = result.body.data;
  const at = Date.now() + 1000;
  await db.query("INSERT INTO purchasing_audit_logs (occurred_at, actor_label, action, outcome, target_type, purchase_order_id, reason, detail, ip) VALUES ?",
    [Array.from({ length: 24 }, (_, index) => [at, "Audit actor", "purchase_order.updated", "SUCCEEDED", "PO", po.id,
      "Synthetic audit " + index, '{"privateMarker":"not public"}', "203.0.113.9"])]);
  const [stored] = await db.query("SELECT id FROM purchasing_audit_logs WHERE purchase_order_id = ? ORDER BY occurred_at DESC, id DESC", [po.id]);
  const audit = (query = "", auth = viewToken, id = po.id) => request(base + "/" + id + "/audit-logs" + query, { method: "GET", token: auth });
  const first = await audit();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.data, { total: 25, page: 1, pageSize: 20,
    items: stored.slice(0, 20).map(({ id }, index) => ({ id: Number(id), action: "purchase_order.updated", outcome: "SUCCEEDED",
      actorLabel: "Audit actor", occurredAt: at, reason: "Synthetic audit " + (23 - index) })) });
  const second = await audit("?page=2");
  assert.equal(second.status, 200);
  assert.deepEqual([second.body.data.total, second.body.data.page, second.body.data.items.map(({ id }) => id)],
    [25, 2, stored.slice(20).map(({ id }) => Number(id))]);
  assert.equal((await audit("?pageSize=100")).body.data.items.length, 25);
  assert.equal((await audit("?pageSize=101")).status, 400);
  assert.equal((await audit("", token)).status, 403);
  assert.equal((await audit("", viewToken, Number.MAX_SAFE_INTEGER)).status, 404);
  await db.query("DELETE FROM role_permissions WHERE role_id = ?", [created.viewRole]);
  assert.deepEqual((await audit()).body.error.code, "PERMISSION_STALE");
});

integrationTest("Outstanding query lists only receivable orders and uses line delivery dates for overdue", async (t) => {
  const { db, url, body, created, token, viewToken } = await setup(t);
  const base = `${url}/api/v1/purchase-orders`;
  const order = async (status, lineDeliveryDate) => {
    const input = body({ orderDate: "2020-01-01", expectedDeliveryDate: "2098-12-10" });
    input.lines[0].expectedDeliveryDate = lineDeliveryDate;
    const result = await request(`${base}/create`, { token, key: input.eventId, body: input });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    await db.query("UPDATE purchase_orders SET status = ? WHERE id = ?", [status, result.body.data.id]);
    return result.body.data.id;
  };
  const overdue = await order("CONFIRMED", "2020-12-01");
  const notOverdue = await order("PARTIALLY_RECEIVED", undefined);
  await order("CLOSED", "2020-12-01");
  await order("CANCELLED", "2020-12-01");
  const scope = `supplierId=${created.supplier}&skuId=${created.sku}&buyerId=${created.buyer}`;
  const query = (extra = "", auth = viewToken) => request(`${base}/outstanding?${scope}${extra}`, { method: "GET", token: auth });

  const page = await query("&sortBy=number&descending=false&pageSize=1");
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const { total, items } = page.body.data;
  assert.deepEqual([total, items.map(({ id, hasOutstanding, outstandingBaseQuantity, totalAmount, allowedActions }) =>
    [id, hasOutstanding, outstandingBaseQuantity, totalAmount, allowedActions])], [2, [[overdue, true, "2", "2.50", []]]]);
  assert.deepEqual((await query("&sortBy=number&descending=false&pageSize=1&page=2")).body.data.items.map(({ id }) => id), [notOverdue]);
  assert.deepEqual((await query("&overdue=true")).body.data.items.map(({ id }) => id), [overdue]);
  assert.deepEqual((await query("&overdue=false")).body.data.items.map(({ id }) => id), [notOverdue]);
  assert.deepEqual((await query("&expectedDeliveryDateFrom=2020-12-01&expectedDeliveryDateTo=2020-12-05"))
    .body.data.items.map(({ id }) => id), [overdue]);
  assert.deepEqual((await query("&expectedDeliveryDateFrom=2098-12-10")).body.data.items.map(({ id }) => id), [notOverdue]);
  assert.deepEqual((await query("&expectedDeliveryDateTo=2020-11-30")).body.data.items, []);
  assert.equal((await query("&overdue=invalid")).status, 400);
  assert.equal((await query("&hasOutstanding=false")).status, 400);
  assert.equal((await query("", token)).status, 403);
  assert.equal((await request(`${base}/outstanding`, { method: "GET" })).status, 401);
});

integrationTest("Copy 經 HTTP 回 201 同新編號；同 key replay；只有 view 403、冇 token 401、唔存在 404", async (t) => {
  const { db, url, body, token, viewToken } = await setup(t), input = body();
  const { body: { data: po } } = await request(`${url}/api/v1/purchase-orders/create`, { token, key: input.eventId, body: input });
  const path = `${url}/api/v1/purchase-orders/${po.id}/copy`, eventId = randomUUID(), payload = { eventId };

  const copy = await request(path, { token, key: eventId, body: payload });
  assert.equal(copy.status, 201, JSON.stringify(copy.body));
  assert.notEqual(copy.body.data.id, po.id);
  assert.notEqual(copy.body.data.number, po.number);
  assert.deepEqual([copy.body.data.status, copy.body.data.version, copy.body.data.warnings], ["DRAFT", 1, []]);
  const replay = await request(path, { token, key: eventId, body: payload });
  assert.deepEqual([replay.status, replay.body.data], [201, copy.body.data]);

  const extra = randomUUID();
  const refused = await request(path, { token, key: extra, body: { eventId: extra, supplierId: 1 } });
  assert.deepEqual([refused.status, refused.body.error.code], [400, "PURCHASING_INPUT_INVALID"]);
  const other = randomUUID();
  assert.equal((await request(path, { token: viewToken, key: other, body: { eventId: other } })).status, 403);
  assert.equal((await request(path, { key: other, body: { eventId: other } })).status, 401);
  const missing = await request(`${url}/api/v1/purchase-orders/${Number.MAX_SAFE_INTEGER}/copy`, { token, key: other, body: { eventId: other } });
  assert.deepEqual([missing.status, missing.body.error.code], [404, "PURCHASE_ORDER_NOT_FOUND"]);

  const [[{ count }]] = await db.query("SELECT COUNT(*) count FROM purchase_orders WHERE id IN (?)", [[po.id, copy.body.data.id]]);
  assert.equal(Number(count), 2);
});

integrationTest("Submit 經 HTTP 回 200 同 outcome；同 key replay；唔准嘅欄位 400、view 403、冇 token 401、舊 version 409；確認咗之後唔再改得", async (t) => {
  const { db, url, body, token, viewToken } = await setup(t), input = body();
  const { body: { data: po } } = await request(`${url}/api/v1/purchase-orders/create`, { token, key: input.eventId, body: input });
  const path = `${url}/api/v1/purchase-orders/${po.id}/submit`, eventId = randomUUID(), payload = { eventId, version: 1 };

  const anotherEvent = randomUUID();
  assert.equal((await request(path, { token: viewToken, key: anotherEvent, body: { eventId: anotherEvent, version: 1 } })).status, 403);
  assert.equal((await request(path, { key: anotherEvent, body: { eventId: anotherEvent, version: 1 } })).status, 401);
  const withApprover = await request(path, { token, key: anotherEvent, body: { eventId: anotherEvent, version: 1, assignedApproverId: 1 } });
  assert.deepEqual([withApprover.status, withApprover.body.error.code], [400, "PURCHASING_INPUT_INVALID"]);
  const staleEvent = randomUUID();
  const stale = await request(path, { token, key: staleEvent, body: { eventId: staleEvent, version: 9 } });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.details], [409, "VERSION_CONFLICT", { currentVersion: 1 }]);

  const submitted = await request(path, { token, key: eventId, body: payload });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.deepEqual(submitted.body.data, { id: po.id, number: po.number, status: "CONFIRMED", outcome: "CONFIRMED", version: 2, warnings: [], replayed: false });
  const replay = await request(path, { token, key: eventId, body: payload });
  assert.deepEqual([replay.status, replay.body.data], [200, submitted.body.data]);

  const detail = await request(`${url}/api/v1/purchase-orders/${po.id}`, { method: "GET", token: viewToken });
  assert.deepEqual([detail.status, detail.body.data.status, detail.body.data.hasOutstanding, detail.body.data.lines[0].outstandingBaseQuantity], [200, "CONFIRMED", true, "2"]);
  const edit = body({ version: 2 });
  const refused = await request(`${url}/api/v1/purchase-orders/${po.id}/update`, { token, key: edit.eventId, body: edit });
  assert.deepEqual([refused.status, refused.body.error.code], [409, "PO_STATE_CONFLICT"]);
  const [[header]] = await db.query("SELECT status, version FROM purchase_orders WHERE id = ?", [po.id]);
  assert.deepEqual({ ...header }, { status: "CONFIRMED", version: 2 });
});

