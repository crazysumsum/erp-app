import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { SalesInquiryService } from "../../modules/sales/SalesInquiryService.js";
import {
  EMPTY, SALES_ORDER_ID_PARAMS, SALES_ORDER_READ_POLICY,
  SALES_RESERVATION_AUDIT_QUERY, SALES_RESERVATION_AUDIT_RESPONSE
} from "../sales/salesSchemas.js";

export class ListSalesReservationAuditLogsHandler extends BaseRequestHandler {
  static handlerName = "listSalesReservationAuditLogs";
  static api = {
    method: "GET", path: "/api/v1/sales-orders/:id/reservation-audit-logs",
    description: "Read reservation creation and release history for an Active Sales Order",
    authorizationPolicies: [SALES_ORDER_READ_POLICY],
    requestSchema: { params: SALES_ORDER_ID_PARAMS, query: SALES_RESERVATION_AUDIT_QUERY, body: EMPTY },
    responseSchema: { 200: SALES_RESERVATION_AUDIT_RESPONSE }
  };
  constructor(services = {}) {
    super(services);
    this.inquiry = new SalesInquiryService({database: services.require("mysqldatabase"), time: services.require("time")});
  }
  async execute(req) {
    return this.response(await this.inquiry.listReservationAudit({
      claims: req.auth.claims, id: Number(req.input.params.id), input: req.input.query
    }));
  }
}
