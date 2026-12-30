import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { GoodsReceiptInquiryService } from "../../modules/purchasing/GoodsReceiptInquiryService.js";
import { normalizePurchasingConfig } from "../../modules/purchasing/normalizePurchasingConfig.js";
import { PurchasingAuditService } from "../../modules/purchasing/PurchasingAuditService.js";
import { EMPTY, PURCHASE_ORDER_READ_POLICY } from "../purchasing/purchasingSchemas.js";

export class ExportGoodsReceiptsHandler extends BaseRequestHandler {
  static handlerName = "exportGoodsReceipts";
  static api = {
    method: "GET", path: "/api/v1/goods-receipts/export", description: "Export filtered goods receipts as CSV",
    authorizationPolicies: [PURCHASE_ORDER_READ_POLICY],
    download: { enabled: true },
    requestSchema: { params: EMPTY, query: {}, body: EMPTY },
    responseSchema: { 200: { type: "object", additionalProperties: true } }
  };

  constructor(services = {}) {
    super(services);
    const { auditDetailMaxBytes } = normalizePurchasingConfig(services.config?.purchasing);
    this.inquiry = new GoodsReceiptInquiryService({ database: services.require("mysqldatabase"), logger: this.logger,
      time: services.require("time"), audit: new PurchasingAuditService({ auditDetailMaxBytes }) });
  }

  async execute(req) {
    const content = await this.inquiry.exportGoodsReceiptsCsv({
      claims: req.auth.claims, query: req.input.query ?? {},
      context: { requestId: req.requestId ?? "", correlationId: req.correlationId ?? "", ip: req.ip ?? "" }
    });
    return this.file({ buffer: Buffer.from(content, "utf8"), fileName: "goods-receipts.csv", contentType: "text/csv; charset=utf-8" });
  }
}
