import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import {
  EMPTY, PURCHASE_ORDER_AUDIT_RESPONSE, PURCHASE_ORDER_ID_PARAMS, PURCHASE_ORDER_READ_POLICY, purchaseOrderAuditRequest, purchasingInquiryService
} from "../purchasing/purchasingSchemas.js";

export class ListPurchaseOrderAuditLogsHandler extends BaseRequestHandler {
  static handlerName = "listPurchaseOrderAuditLogs";
  static api = { method: "GET", path: "/api/v1/purchase-orders/:id/audit-logs", description: "List audit entries for a Purchase Order",
    authorizationPolicies: [PURCHASE_ORDER_READ_POLICY], requestSchema: { params: PURCHASE_ORDER_ID_PARAMS, query: {}, body: EMPTY },
    responseSchema: { 200: PURCHASE_ORDER_AUDIT_RESPONSE } };

  constructor(services = {}) {
    super(services);
    this.inquiry = purchasingInquiryService(services, this.logger);
  }

  async execute(req) {
    return this.response(await this.inquiry.auditLogs(purchaseOrderAuditRequest(req)));
  }
}
