import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { assertActorFresh } from "../../modules/authorization/directoryLookups.js";
import { CUSTOMER_ROUTE_POLICIES } from "../../modules/customer/customerPermissions.js";
import { EMPTY } from "../customers/customerSchemas.js";

const ID = { type: "integer", minimum: 1 };
const NAME = { type: "string" };
const CATALOG_FIELDS = {
  code: { type: "string" }, name: NAME, status: { type: "string", enum: ["ACTIVE", "INACTIVE"] }
};
const options = (fields) => ({
  type: "array", maxItems: 100, items: {
    type: "object", additionalProperties: false, required: Object.keys(fields), properties: fields
  }
});
const RESPONSE = {
  type: "object", additionalProperties: false, required: ["currencies", "paymentTerms", "accountManagers"],
  properties: {
    currencies: options(CATALOG_FIELDS),
    paymentTerms: options({ id: ID, ...CATALOG_FIELDS }),
    accountManagers: options({ id: ID, name: NAME })
  }
};

export class ListCustomerFilterOptionsHandler extends BaseRequestHandler {
  static handlerName = "listCustomerFilterOptions";
  static api = {
    method: "GET", path: "/api/v1/customer-lookups/filter-options",
    description: "列出客戶資料已引用的清單篩選選項。",
    authorizationPolicies: [CUSTOMER_ROUTE_POLICIES.generalRead],
    requestSchema: { params: EMPTY, query: EMPTY, body: EMPTY }, responseSchema: { 200: RESPONSE }
  };

  constructor(services = {}) {
    super(services);
    this.database = services.require("mysqldatabase");
  }

  async execute(req) {
    await assertActorFresh(this.database, {
      actorId: Number(req.auth.claims.sub), claimedRoles: req.auth.claims.roles, claimedPermissions: req.auth.claims.permissions
    });
    const [[currencies], [terms], [managers]] = await Promise.all([
      this.database.query(`SELECT ref.code, ref.name, ref.status FROM currencies ref
        WHERE EXISTS (SELECT 1 FROM customers WHERE default_currency_code = ref.code)
        ORDER BY ref.code LIMIT 100`),
      this.database.query(`SELECT ref.id, ref.code, ref.name, ref.status FROM payment_terms ref
        WHERE EXISTS (SELECT 1 FROM customers WHERE default_payment_term_id = ref.id)
        ORDER BY ref.name, ref.id LIMIT 100`),
      this.database.query(`SELECT ref.id, ref.display_name AS name FROM users ref
        WHERE EXISTS (SELECT 1 FROM customers WHERE account_manager_user_id = ref.id)
        ORDER BY ref.display_name, ref.id LIMIT 100`)
    ]);
    return this.response({
      currencies,
      paymentTerms: terms.map(row => ({ ...row, id: Number(row.id) })),
      accountManagers: managers.map(({ id, name }) => ({ id: Number(id), name: name ?? "" }))
    });
  }
}
