import { financialVoidAuth, prepareFinancialVoid } from "../_financialVoid.js";
import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { PAYMENT_METHODS } from "../../modules/ar/ArReceiptService.js";
import { RefundInquiryService } from "../../modules/refunds/RefundInquiryService.js";
import { refundError } from "../../modules/refunds/refundErrors.js";
import { REFUND_KINDS, REFUND_STATES } from "../../modules/refunds/refundTypes.js";
import { AMOUNT, CURRENCY, DATE, EMPTY, ID, ID_PARAMS, NULLABLE_TEXT, NULLABLE_TIME, PAGE, TEXT, TIME,
  actions, object } from "../ar/arSchemas.js";

const STATES = { enum: REFUND_STATES };
const IDENTITY = { id: ID, number: NULLABLE_TEXT, status: STATES, version: ID, amount: AMOUNT };
const RESULT = object({ ...IDENTITY, replayed: { type: "boolean" } });
const NULLABLE_ID = { ...ID, type: ["integer", "null"] };
const SUMMARY = {
  ...IDENTITY, creditNoteId: NULLABLE_ID, creditNoteNumber: NULLABLE_TEXT, partyName: TEXT, currencyCode: CURRENCY,
  currencyDecimalPlaces: { type: "integer", minimum: 0, maximum: 4 }, refundDate: DATE,
  paymentMethod: { enum: PAYMENT_METHODS }, reference: TEXT
};
const DETAIL = {
  notes: TEXT, voidReason: TEXT, createdByLabel: TEXT, confirmedByLabel: TEXT, voidedByLabel: TEXT,
  createdAt: TIME, confirmedAt: NULLABLE_TIME, voidedAt: NULLABLE_TIME, allowedActions: actions("confirm", "cancel", "void")
};
export function readHandler(name, side, list = false) {
  const { original } = REFUND_KINDS[side.kind];
  const listQuery = object({ ...PAGE, page: { ...PAGE.page, maximum: 1_000_000 }, creditNoteId: ID, [original.key]: ID, status: STATES }, []);
  const summary = { ...SUMMARY, [side.party]: ID, [original.key]: NULLABLE_ID, [original.numberKey]: NULLABLE_TEXT };
  const response = list
    ? object({ items: { type: "array", items: object(summary), maxItems: 100 }, total: { type: "integer", minimum: 0 }, ...PAGE })
    : object({ ...summary, ...DETAIL });

  return class extends BaseRequestHandler {
    static handlerName = name;
    static api = {
      method: "GET", path: list ? side.base : side.base + "/:id", description: list ? "List refund records" : "Read a refund record",
      authType: "jwt", authorizationPolicies: [side.read],
      requestSchema: { params: list ? EMPTY : ID_PARAMS, query: list ? listQuery : EMPTY, body: EMPTY },
      responseSchema: { 200: response }
    };

    constructor(services) {
      super(services);
      this.inquiry = new RefundInquiryService({ database: services.require("mysqldatabase"), kind: side.kind });
    }

    async execute(req) {
      if (list) return this.response(await this.inquiry.list(req.input.query));
      return this.response(await this.inquiry.get(req.input.params.id, req.auth.claims.permissions ?? []));
    }
  };
}

export function writeHandler(name, side, action, WriteHandler = BaseRequestHandler) {
  const create = action === "create";
  return class extends WriteHandler {
    static handlerName = name;
    static api = {
      method: "POST", path: create ? side.base : `${side.base}/:id/${action}`,
      description: `${action[0].toUpperCase()}${action.slice(1)} a refund record`, authType: "jwt", authorizationPolicies: [side.write],
      ...(action === "void" ? financialVoidAuth : {}),
      idempotency: { enabled: true },
      requestSchema: { params: create ? EMPTY : ID_PARAMS, query: EMPTY, body: {} },
      responseSchema: { 200: RESULT }
    };

    constructor(services) {
      super(services);
      if (action === "void") this.prepareIdempotency = prepareFinancialVoid;
      this.refunds = side.service({ database: services.require("mysqldatabase"), time: services.require("time") });
    }

    async execute(req) {
      const input = req.input.body;
      if (!input?.eventId || req.get("Idempotency-Key") !== input.eventId) throw refundError("REFUND_INPUT_INVALID", { field: "eventId" });
      const context = { requestId: req.requestId, correlationId: req.correlationId, ip: req.ip };
      const result = await this.refunds[action]({ claims: req.auth.claims, refundId: req.input.params.id, input, context });
      return this.response(result);
    }
  };
}
