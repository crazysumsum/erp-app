import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { CustomerAuditLogService } from "../../modules/customer/CustomerAuditLogService.js";
import { CUSTOMER_ROUTE_POLICIES } from "../../modules/customer/customerPermissions.js";
import { CUSTOMER_CHILD_LIST_QUERY, CUSTOMER_ID_PARAMS } from "./customerSchemas.js";

const AUDIT_TIMESTAMP = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

const QUERY = Object.freeze({
  ...CUSTOMER_CHILD_LIST_QUERY,
  properties: {
    ...CUSTOMER_CHILD_LIST_QUERY.properties,
    action: { type: "string", maxLength: 80, pattern: "^[a-z][a-z0-9_.]*$" },
    actor: { type: "string", maxLength: 190, pattern: "\\S" },
    targetType: { type: "string", enum: ["customer", "address", "contact", "identifier", "credit", "approval", "bank", "attachment"] },
    from: AUDIT_TIMESTAMP,
    to: AUDIT_TIMESTAMP
  }
});
const SNAPSHOT = {
  type: "object",
  properties: { changedFields: { type: "array", maxItems: 9, uniqueItems: true, items: { type: "string" } } },
  additionalProperties: {
    anyOf: [
      { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" },
      { type: "array", items: {
        type: "object", additionalProperties: false, required: ["code", "isDefault"],
        properties: { code: { type: "string" }, isDefault: { type: "boolean" } }
      } }
    ]
  }
};
const ENTRY = {
  type: "object", additionalProperties: false,
  required: ["id", "occurredAt", "actorUsername", "action", "targetType", "targetLabel", "reason", "detail", "requestId"],
  properties: {
    id: { type: "integer", minimum: 1 }, occurredAt: { type: "integer", minimum: 0 },
    actorUsername: { type: "string" }, action: { type: "string" }, targetType: { type: "string" },
    targetLabel: { type: "string" }, reason: { type: "string" }, requestId: { type: "string" },
    detail: { type: ["object", "null"], additionalProperties: false, properties: { before: SNAPSHOT, after: SNAPSHOT } }
  }
};
const RESPONSE = Object.freeze({
  type: "object", additionalProperties: false, required: ["items", "total", "page", "pageSize"],
  properties: {
    items: { type: "array", maxItems: 100, items: ENTRY }, total: { type: "integer", minimum: 0 },
    page: { type: "integer", minimum: 1 }, pageSize: { type: "integer", enum: [10, 20, 50, 100] }
  }
});

export class ListCustomerAuditLogsHandler extends BaseRequestHandler {
  static handlerName = "listCustomerAuditLogs";
  static api = {
    method: "GET", path: "/api/v1/customers/:id/audit-logs", description: "查詢指定客戶的變更歷程。",
    authorizationPolicies: [CUSTOMER_ROUTE_POLICIES.generalRead],
    requestSchema: { params: CUSTOMER_ID_PARAMS, query: QUERY }, responseSchema: { 200: RESPONSE }
  };

  constructor(services = {}) {
    super(services);
    this.audit = new CustomerAuditLogService({ database: services.require("mysqldatabase") });
  }

  async execute(req) {
    return this.response(await this.audit.list({
      ...req.input.query, customerId: req.input.params.id,
      actorId: Number(req.auth.claims.sub), claimedRoles: req.auth.claims.roles, claimedPermissions: req.auth.claims.permissions
    }));
  }
}
