import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { arError } from "../../modules/ar/arErrors.js";
import { permissionStaleError } from "../../modules/authorization/adminGuard.js";
import { assertActorFresh } from "../../modules/authorization/directoryLookups.js";
import { getArInvoicePrint } from "../../modules/ar/getArInvoicePrint.js";
import { AR_VIEW_POLICY, EMPTY, ID_PARAMS, INVOICE_PRINT_RESPONSE } from "../ar/arSchemas.js";

export class GetArInvoicePrintHandler extends BaseRequestHandler {
  static handlerName = "getArInvoicePrint";
  static api = {
    method: "GET", path: "/api/v1/ar-invoices/:id/print", description: "Read an issued AR invoice for printing",
    authorizationPolicies: [AR_VIEW_POLICY],
    requestSchema: { params: ID_PARAMS, query: EMPTY, body: EMPTY }, responseSchema: { 200: INVOICE_PRINT_RESPONSE }
  };

  constructor(services = {}) {
    super(services);
    this.database = services.require("mysqldatabase");
    this.company = services.config.company;
  }

  async execute(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const id = Number(req.input.params.id), claims = req.auth.claims;
    const requestId = String(req.requestId ?? "").slice(0, 64);
    const correlationId = String(req.correlationId ?? requestId).slice(0, 64);
    const ip = String(req.ip ?? "").slice(0, 45);
    const document = await this.database.withTransaction(async (tx) => {
      const actor = await assertActorFresh(tx, { actorId: Number(claims.sub), claimedRoles: claims.roles, claimedPermissions: claims.permissions });
      if (!actor.permissions.includes("ar.view")) throw permissionStaleError();
      const data = await getArInvoicePrint({ database: tx, company: this.company, id });
      const [audit] = await tx.execute(`
        INSERT INTO ar_audit_logs (occurred_at, actor_user_id, actor_label, action, outcome, target_type, target_id, customer_id,
          request_id, correlation_id, ip)
        SELECT ?, ?, ?, 'invoice.print_opened', 'SUCCEEDED', 'INVOICE', id, customer_id, ?, ?, ?
        FROM ar_invoices WHERE id = ? AND status = 'CONFIRMED'`,
      [this.time.nowMs(), actor.id, actor.username, requestId, correlationId, ip, id]);
      if (audit.affectedRows !== 1) throw arError("AR_INVOICE_NOT_PRINTABLE");
      return data;
    });
    return this.response(document);
  }
}
