import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { BusinessMasterProvider } from "../../modules/businessMaster/BusinessMasterProvider.js";
import { BusinessMasterRepository } from "../../modules/businessMaster/BusinessMasterRepository.js";
import { CUSTOMER_ROUTE_POLICIES } from "../../modules/customer/customerPermissions.js";
import { EMPTY } from "../customers/customerSchemas.js";

export class ListCustomerCurrencyOptionsHandler extends BaseRequestHandler {
  static handlerName = "listCustomerCurrencyOptions";
  static api = {
    method: "GET",
    path: "/api/v1/customer-lookups/currencies",
    description: "列出客戶建檔可選用的啟用貨幣。",
    authType: "jwt",
    authorizationPolicies: [CUSTOMER_ROUTE_POLICIES.generalRead],
    requestSchema: { params: EMPTY, query: EMPTY, body: EMPTY },
    responseSchema: {
      200: {
        type: "object", additionalProperties: false, required: ["items"],
        properties: { items: { type: "array", maxItems: 100, items: {
          type: "object", additionalProperties: false, required: ["code", "name", "decimalPlaces", "status", "version"],
          properties: {
            code: { type: "string", pattern: "^[A-Z]{3}$" }, name: { type: "string" },
            decimalPlaces: { type: "integer", minimum: 0, maximum: 4 }, status: { type: "string", enum: ["ACTIVE"] },
            version: { type: "integer", minimum: 1 }
          }
        } } }
      }
    }
  };

  constructor(services = {}) {
    super(services);
    this.businessMaster = new BusinessMasterProvider({
      database: services.require("mysqldatabase"), repository: new BusinessMasterRepository()
    });
  }

  async execute() {
    return this.response({ items: await this.businessMaster.listActiveCurrencies({ page: 1, pageSize: 100 }) });
  }
}
