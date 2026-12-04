import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { assertActorFresh } from "../../modules/authorization/directoryLookups.js";
import { CUSTOMER_ROUTE_POLICIES } from "../../modules/customer/customerPermissions.js";
import { EMPTY } from "../customers/customerSchemas.js";

const LIMIT = 200;
const ID = { type: "integer", minimum: 1 };
const TEXT = { type: "string" };
const options = (properties) => ({
  type: "array", maxItems: LIMIT,
  items: { type: "object", additionalProperties: false, required: Object.keys(properties), properties }
});
const RESPONSE = {
  type: "object", additionalProperties: false, required: ["paymentTerms", "accountManagers"],
  properties: {
    paymentTerms: options({ id: ID, code: TEXT, name: TEXT }),
    accountManagers: options({ id: ID, name: TEXT })
  }
};

export class ListCustomerEditOptionsHandler extends BaseRequestHandler {
  static handlerName = "listCustomerEditOptions";
  static api = {
    method: "GET",
    path: "/api/v1/customer-lookups/edit-options",
    description: "列出客戶建立和編輯可用的啟用付款條件及負責人。",
    authType: "jwt",
    authorizationPolicies: [CUSTOMER_ROUTE_POLICIES.generalManage],
    requestSchema: { params: EMPTY, query: EMPTY, body: EMPTY },
    responseSchema: { 200: RESPONSE }
  };

  constructor(services = {}) {
    super(services);
    this.database = services.require("mysqldatabase");
  }

  async execute(req) {
    await assertActorFresh(this.database, {
      actorId: Number(req.auth.claims.sub),
      claimedRoles: req.auth.claims.roles,
      claimedPermissions: req.auth.claims.permissions
    });
    const [[terms], [managers]] = await Promise.all([
      this.database.query("SELECT id, code, name FROM payment_terms WHERE status = 'ACTIVE' ORDER BY name, id LIMIT ?", [LIMIT]),
      this.database.query("SELECT id, display_name AS name FROM users WHERE status = 'active' ORDER BY display_name, id LIMIT ?", [LIMIT])
    ]);
    return this.response({
      paymentTerms: terms.map(({ id, code, name }) => ({ id: Number(id), code, name })),
      accountManagers: managers.map(({ id, name }) => ({ id: Number(id), name: name ?? "" }))
    });
  }
}
