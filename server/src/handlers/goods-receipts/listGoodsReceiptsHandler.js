import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { GoodsReceiptInquiryService } from "../../modules/purchasing/GoodsReceiptInquiryService.js";
import { EMPTY, PURCHASE_ORDER_READ_POLICY } from "../purchasing/purchasingSchemas.js";
import { GOODS_RECEIPT_LIST_RESPONSE } from "../purchasing/receivingSchemas.js";

/** 收貨單列表與 CSV 共用單頭篩選，只有清單接受分頁。 */
export class ListGoodsReceiptsHandler extends BaseRequestHandler {
  static handlerName = "listGoodsReceipts";
  static api = { method: "GET", path: "/api/v1/goods-receipts", description: "List Goods Receipts",
    authorizationPolicies: [PURCHASE_ORDER_READ_POLICY], requestSchema: { params: EMPTY, query: {}, body: EMPTY },
    responseSchema: { 200: GOODS_RECEIPT_LIST_RESPONSE } };
  constructor(services = {}) {
    super(services);
    this.inquiry = new GoodsReceiptInquiryService({ database: services.require("mysqldatabase"), logger: services.require("logging").logger,
      time: services.require("time") });
  }
  async execute(req) {
    return this.response(await this.inquiry.list({ claims: req.auth.claims, query: req.input.query ?? {} }));
  }
}
