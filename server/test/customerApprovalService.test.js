import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createAuthorizationPolicyRegistry } from "../src/framework/authorization/authorizationPolicyRegistry.js";
import { GetCustomerApprovalHandler } from "../src/handlers/customer-approvals/approvalHandlers.js";
import { CustomerApprovalService } from "../src/modules/customer/CustomerApprovalService.js";

function harness({ approvalEnabled = true, approverId = 9, assignedApproverId = approverId, approverPermissions = ["customer.approval"], approverStatus = "active", actorId = 2, actorPermissions = ["customer.view", "customer.mgmt"], customerStatus = "draft", duplicateSubmit = false } = {}) {
  const events = [];
  const customer = {
    id: 4, customer_code: "CUS-004", customer_code_key: "cus004", legal_name: "Demo Customer",
    legal_name_key: "democustomer", default_currency_code: "HKD", status: customerStatus, version: 3
  };
  const request = { id: 8, customer_id: 4, requested_by: 2, assigned_approver_id: assignedApproverId, status: "pending", version: 1 };
  const connection = {
    async query(sql, params) {
      const text = String(sql);
      events.push(["query", text, params]);
      if (text.includes("FROM customer_settings")) return [[{ require_activation_approval: approvalEnabled ? 1 : 0, version: 5 }]];
      if (text.includes("FROM customers")) return [[customer]];
      if (text.includes("FROM customer_identifiers")) return [[{ identifier_type: "tax", issuer_country_code: "HK", identifier_value_key: "HK123" }]];
      if (text.includes("FROM customer_credit_profiles")) return [[{ credit_status: "on_hold" }]];
      if (text.includes("FROM users")) {
        if (approverStatus !== "active" && text.includes("status = 'active'")) return [[]];
        return [[{ id: params?.[0] ?? approverId, username: "approver" }]];
      }
      if (text.includes("FROM customer_activation_requests")) return [[request]];
      return [[]];
    },
    async execute(sql, params) {
      events.push(["execute", String(sql), params]);
      if (String(sql).includes("INSERT INTO customer_activation_requests")) {
        if (duplicateSubmit) throw Object.assign(new Error("duplicate pending request"), { code: "ER_DUP_ENTRY" });
        return [{ insertId: 8 }];
      }
      return [{ affectedRows: 1 }];
    }
  };
  const service = new CustomerApprovalService({
    database: { withTransaction: (work) => work(connection), query: connection.query }, time: { nowMs: () => 100 },
    authorize: async () => ({ id: actorId, username: "requester", permissions: actorPermissions }),
    loadPermissions: async () => approverPermissions,
    audit: { async record(_connection, input) { events.push(["audit", input]); } }
  });
  return { service, events, customer, request, connection };
}

const input = {
  actorId: 2, claimedRoles: [], claimedPermissions: ["customer.view", "customer.mgmt"], customerId: 4,
  approverUserId: 9, requestNote: "請覆核客戶啟用", requestId: "req-1", ip: "127.0.0.1", idempotencyKey: "approval-8"
};

test("approval submit locks settings then Customer, records an immutable safe snapshot and moves Draft to pending", async () => {
  const { service, events } = harness();
  const result = await service.submit(input);
  assert.deepEqual(result, { id: 8, customerId: 4, customerStatus: "pending_approval", status: "pending", version: 1 });
  const queried = events.filter(([kind]) => kind === "query").map(([, sql]) => sql);
  assert.match(queried[0], /customer_settings.*FOR SHARE/us);
  assert.match(queried[1], /customers.*FOR UPDATE/us);
  const insert = events.find(([kind, sql]) => kind === "execute" && sql.includes("INSERT INTO customer_activation_requests"));
  assert.match(insert[1], /VALUES \(\?, \?, \?, \?, \?, CAST\(\? AS JSON\), 1, \?, 'pending'/u, "request snapshots approval ON");
  assert.equal(insert[2][6], 5, "request snapshots settings version");
  assert.equal(Buffer.isBuffer(insert[2][4]), true, "critical hash is binary SHA-256");
  const summary = JSON.parse(insert[2][5]);
  assert.equal(JSON.stringify(summary).includes("bank"), false);
  assert.equal(events.find(([kind]) => kind === "audit")[1].action, "approval.submit");
});

test("approval submit rejects self, disabled and unauthorized approvers before changing Customer state", async () => {
  for (const config of [
    { approverId: 2 },
    { approverPermissions: [] },
    { approvalEnabled: false }
  ]) {
    const { service, events } = harness(config);
    await assert.rejects(() => service.submit({ ...input, approverUserId: config.approverId ?? input.approverUserId }), (error) => /APPROVER|APPROVAL_REQUIRED/u.test(error.publicCode));
    assert.equal(events.some(([kind]) => kind === "execute"), false);
  }
});

test("concurrent second submit is a stable conflict and never changes Customer state", async () => {
  const { service, events } = harness({ duplicateSubmit: true });
  await assert.rejects(() => service.submit(input), (error) => error.publicCode === "APPROVAL_REQUEST_OPEN");
  assert.equal(events.some(([kind, sql]) => kind === "execute" && sql.includes("UPDATE customers SET status")), false);
});

test("withdraw is scoped to the Customer and only the requester can return the pending request to Draft", async () => {
  const { service, events, request } = harness({ customerStatus: "pending_approval" });
  const reason = "更正前先撤回本次申請";
  await assert.rejects(() => service.withdraw({ ...input, approvalRequestId: 8, version: 1, reason: "    " }), { publicCode: "APPROVAL_REASON_REQUIRED" });
  assert.equal(events.some(([kind]) => kind === "execute"), false);
  const result = await service.withdraw({ ...input, approvalRequestId: 8, version: 1, reason });
  assert.deepEqual(result, { id: 8, customerId: 4, customerStatus: "draft", status: "withdrawn", version: 2 });
  const audit = events.find(([kind]) => kind === "audit")[1];
  assert.equal(audit.action, "approval.withdraw");
  assert.equal(audit.reason, reason);
  request.customer_id = 5;
  await assert.rejects(() => service.withdraw({ ...input, approvalRequestId: 8, version: 1, reason }), (error) => error.publicCode === "CUSTOMER_NOT_FOUND");
});

test("critical edits invalidate the only pending request and return the locked Customer to Draft", async () => {
  const { service, events, customer, connection } = harness({ customerStatus: "pending_approval" });
  assert.equal(await service.invalidateForCriticalChange(connection, {
    customer, actorId: 2, actorUsername: "requester", reason: "變更法定名稱", requestId: "req-1", ip: "127.0.0.1"
  }), true);
  assert.equal(events.find(([kind]) => kind === "audit")[1].action, "approval.invalidate");
  assert.ok(events.some(([kind, sql]) => kind === "execute" && sql.includes("status = 'draft'")));
});

test("TC-034 approval locks Customer before request, revalidates the currency, and permits one outcome", async () => {
  const events = [];
  const customer = { id: 4, customer_code: "CUS-004", customer_code_key: "cus004", legal_name: "Demo Customer", legal_name_key: "democustomer", default_currency_code: "HKD", status: "pending_approval", version: 4, ever_activated_at: null };
  const request = { id: 8, customer_id: 4, requested_by: 2, assigned_approver_id: 9, customer_version: 4, critical_snapshot_hash: createHash("sha256").update(JSON.stringify({ customerCodeKey: "cus004", legalNameKey: "democustomer", defaultCurrencyCode: "HKD", identifiers: [], creditStatus: "not_configured" })).digest(), status: "pending", version: 1 };
  const connection = {
    async query(sql) {
      const text = String(sql); events.push(["query", text]);
      if (text.startsWith("SELECT customer_id")) return [[{ customer_id: 4 }]];
      if (text.includes("FROM customers")) return [[customer]];
      if (text.includes("FROM customer_activation_requests")) return [[request]];
      return [[]];
    },
    async execute(sql, params) { events.push(["execute", String(sql), params]); return [{ affectedRows: 1 }]; }
  };
  const service = new CustomerApprovalService({
    database: { withTransaction: (work) => work(connection) }, time: { nowMs: () => 100 },
    authorize: async () => ({ username: "approver", permissions: ["customer.approval"] }),
    audit: { async record(_connection, event) { events.push(["audit", event]); } },
    businessMaster: { async assertCurrencyUsableInTransaction(_connection, input) { events.push(["currency", input]); } }
  });
  const result = await service.approve({ actorId: 9, claimedRoles: [], claimedPermissions: ["customer.approval"], id: 8, version: 1, idempotencyKey: "approve-8", requestId: "req-8", ip: "127.0.0.1" });
  assert.deepEqual(result, { id: 8, customerId: 4, customerStatus: "active", status: "approved", version: 2, replayed: false });
  const queries = events.filter(([kind]) => kind === "query").map(([, sql]) => sql);
  assert.ok(queries.findIndex((sql) => sql.includes("FROM customers") && sql.includes("FOR UPDATE")) < queries.findIndex((sql) => sql.includes("customer_activation_requests") && sql.includes("FOR UPDATE")));
  assert.equal(events.find(([kind]) => kind === "currency")[1].code, "HKD");
  assert.equal(events.find(([kind]) => kind === "audit")[1].action, "approval.approve");
  request.critical_snapshot_hash = Buffer.alloc(32);
  await assert.rejects(() => service.approve({ actorId: 9, claimedRoles: [], claimedPermissions: ["customer.approval"], id: 8, version: 1, idempotencyKey: "approve-8-stale", requestId: "req-8", ip: "127.0.0.1" }), (error) => error.publicCode === "APPROVAL_REQUEST_STALE");
});

test("TC-037 a current approval holder can reassign but never to the requester", async () => {
  const { service, events } = harness({ customerStatus: "pending_approval", actorId: 8, actorPermissions: ["customer.approval"], approverId: 10, assignedApproverId: 9 });
  const result = await service.reassign({ ...input, actorId: 8, id: 8, version: 1, approverUserId: 10, reason: "改派給另一位審批人" });
  assert.deepEqual(result, { id: 8, assignedApproverId: 10, version: 2, replayed: false });
  assert.equal(events.find(([kind]) => kind === "audit")[1].action, "approval.reassign");
  await assert.rejects(() => service.reassign({ ...input, actorId: 8, id: 8, version: 1, approverUserId: 2, reason: "不可改派給提交人", idempotencyKey: "approval-8-self" }), (error) => error.publicCode === "APPROVER_MUST_DIFFER");
});

test("TC-036 reassign replays its durable Customer operation outcome", async () => {
  const service = new CustomerApprovalService({
    database: { withTransaction: (work) => work({}) }, time: { nowMs: () => 100 },
    authorize: async () => ({ username: "approver", permissions: ["customer.approval"] }),
    operations: { async begin() { return { operationId: "operation-8", replay: { status: "succeeded", resourceType: "customer_activation_request_assignment", resourceId: 10, resultVersion: 2 } }; } }
  });
  const result = await service.reassign({ ...input, actorId: 8, id: 8, version: 1, approverUserId: 10, reason: "改派給另一位審批人" });
  assert.deepEqual(result, { id: 8, assignedApproverId: 10, version: 2, replayed: true });
});

test("TC-036 approval replay returns its original terminal outcome after a later lifecycle change", async () => {
  const connection = { async query(sql) { return String(sql).includes("customer_activation_requests") ? [[{ customer_id: 4, status: "approved", version: 2 }]] : [[{ id: 4 }]]; } };
  const service = new CustomerApprovalService({
    database: { withTransaction: (work) => work(connection) }, time: { nowMs: () => 100 },
    authorize: async () => ({ username: "approver", permissions: ["customer.approval"] }),
    operations: { async begin() { return { operationId: "operation-8", replay: { status: "succeeded", resourceType: "customer_activation_request_decision", resourceId: 8, resultVersion: 2 } }; } }
  });
  const result = await service.approve({ ...input, actorId: 9, id: 8, version: 1 });
  assert.deepEqual(result, { id: 8, customerId: 4, customerStatus: "active", status: "approved", version: 2, replayed: true });
});

test("Customer approval decision rejects the original requester even when assigned", async () => {
  const { service, events, customer, request } = harness({
    assignedApproverId: 2, actorPermissions: ["customer.view", "customer.approval"], customerStatus: "pending_approval"
  });
  service.operations = { async begin() { return { operationId: "synthetic" }; } };
  await assert.rejects(
    () => service.approve({ ...input, id: 8, version: 1 }),
    (error) => error.statusCode === 409 && error.publicCode === "APPROVER_MUST_DIFFER"
  );
  assert.equal(request.status, "pending");
  assert.equal(customer.status, "pending_approval");
  assert.ok(events.every(([kind]) => kind !== "execute" && kind !== "audit"));
});

test("Customer approval submission rejects a disabled directory user", async () => {
  const { service, events, customer } = harness({ approverStatus: "disabled" });
  await assert.rejects(() => service.submit(input), (error) => error.publicCode === "APPROVER_NOT_ELIGIBLE");
  assert.equal(customer.status, "draft");
  assert.ok(events.every(([kind]) => kind !== "execute" && kind !== "audit"));
});

test("Customer approval detail is readable by a non-assigned approval holder", async () => {
  const permissions = ["customer.view", "customer.approval"];
  const { service, request, events } = harness({ actorId: 10, actorPermissions: permissions });
  const handler = Object.create(GetCustomerApprovalHandler.prototype);
  handler.approvals = service;
  const req = { auth: { claims: { sub: "10", roles: [], permissions } }, input: { params: { id: "8" } } };
  const route = GetCustomerApprovalHandler.api;
  await createAuthorizationPolicyRegistry().authorize(route.authorizationPolicies, req, route);
  const result = await handler.execute(req);
  assert.equal(result.statusCode, 200);
  assert.equal(result.data.id, 8);
  assert.equal(result.data.assignedApprover.id, request.assigned_approver_id);
  assert.notEqual(result.data.assignedApprover.id, 10);
  assert.ok(events.every(([kind]) => kind !== "execute" && kind !== "audit"));
});

test("Customer approval detail requires approval permission", async () => {
  const route = GetCustomerApprovalHandler.api;
  const req = { auth: { claims: { sub: "10", roles: [], permissions: ["customer.view"] } } };
  await assert.rejects(
    createAuthorizationPolicyRegistry().authorize(route.authorizationPolicies, req, route),
    (error) => error.statusCode === 403
  );
});

test("Customer approval decisions by a non-assigned approver leave state unchanged", async () => {
  const { service, events, customer, request } = harness({
    actorId: 10, actorPermissions: ["customer.view", "customer.approval"], customerStatus: "pending_approval"
  });
  service.operations = { async begin() { return { operationId: "synthetic" }; } };
  for (const action of ["approve", "reject"]) {
    await assert.rejects(
      () => service[action]({ ...input, actorId: 10, id: 8, version: 1, reason: "Not the assigned approver" }),
      (error) => error.statusCode === 409 && error.publicCode === "APPROVAL_NOT_ASSIGNED"
    );
  }
  assert.equal(request.status, "pending");
  assert.equal(request.version, 1);
  assert.equal(customer.status, "pending_approval");
  assert.equal(customer.version, 3);
  assert.ok(events.every(([kind]) => kind !== "execute" && kind !== "audit"));
});
