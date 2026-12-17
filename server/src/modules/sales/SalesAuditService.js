import { EXPORT_MAX_ROWS } from "./salesConstants.js";
import { normalizeMoney } from "./salesMoneyMath.js";
import { salesDate, salesEventId, salesReason } from "./salesValidation.js";

export const SALES_IMPORT_SYSTEM_ACTOR = "sales.importWorker";

// An asynchronous CSV event retains its own event ID. Only a unique upstream
// audit for this job and actor can identify the HTTP request that initiated it.
export async function readSalesImportTrace(tx, jobId, actorId, action) {
  if (!["sales_import.uploaded", "sales_import.confirmed"].includes(action)) {
    throw new TypeError("Invalid Sales import trace source");
  }
  const [rows] = await tx.query(`SELECT actor_user_id, request_id, correlation_id FROM sales_audit_logs
    WHERE target_type='IMPORT_JOB' AND target_id=? AND action=? AND outcome='SUCCESS' LIMIT 2`,
  [positive(jobId), action]);
  if (rows.length !== 1 || Number(rows[0].actor_user_id) !== positive(actorId)) return {};
  const { request_id: requestId, correlation_id: correlationId } = rows[0];
  if (![requestId, correlationId].every(value => typeof value === "string" && /^[\x20-\x7e]{0,64}$/u.test(value))) return {};
  return { requestId, correlationId };
}

const DOCUMENT = ["version", "lineCount", "totalAmount", "currencyCode"];
const TRANSITION = ["fromStatus", "toStatus", "version"];
const CONVERSION = ["quotationId", "salesOrderId", "addedCount", "removedCount", "quantityChangedCount", "priceChangedCount", "differenceHash"];
const EXPORT = ["scope","filtersHash","rowCount"];
const BUILDERS = Object.freeze({
  "sales_export.created": EXPORT, "sales_export.completed": EXPORT, "sales_export.failed": EXPORT,
  "sales_export.downloaded": EXPORT, "sales_export.expired": EXPORT, "sales_quotation.created": DOCUMENT, "sales_quotation.updated": DOCUMENT,
  "sales_order.created": DOCUMENT, "sales_order.updated": DOCUMENT, "sales_quotation.issued": TRANSITION,
  "sales_quotation.expired": TRANSITION, "sales_quotation.cancelled": TRANSITION, "sales_quotation.converted": CONVERSION,
  "sales_order.withdrawn": [...TRANSITION,"commitmentHash"], "sales_order.cancelled": [...TRANSITION,"commitmentHash"], "sales_order.remaining_closed": [...TRANSITION,"commitmentHash"],
  "sales_order.fulfillment_confirmed": [...TRANSITION,"commitmentHash"], "sales_order.fulfillment_reversed": [...TRANSITION,"commitmentHash"],
  "sales_order.backorder_allocated": [...TRANSITION,"commitmentHash"], "sales_order.backorder_deferred": [...TRANSITION,"commitmentHash"], "sales_order.backorder_stale": [...TRANSITION,"commitmentHash"],
  "sales_order.confirm_started": TRANSITION, "sales_order.confirmation_recovered": TRANSITION, "sales_order.confirmed": TRANSITION, "sales_order.confirm_failed": TRANSITION,
  "sales_import.uploaded": ["version"], "sales_import.confirmed": TRANSITION, "sales_import.cancelled": TRANSITION,
  "sales_import.prechecked": ["version","rowCount","sourceOrderCount","validCount","invalidCount","duplicateCount","systemActor"],
  "sales_import.completed": ["version","sourceOrderCount","successCount","failedCount","invalidCount","duplicateCount","systemActor"] });
const STATUSES = ["DRAFT", "ISSUED", "EXPIRED", "CANCELLED", "CONVERTED", "CONFIRMING", "CONFIRMED", "PARTIALLY_FULFILLED", "COMPLETED", "CLOSED"];
const IMPORT_STATUSES=["UPLOADED","VALIDATING","READY","QUEUED","PROCESSING","COMPLETED","PARTIAL_SUCCESS","FAILED","CANCELLED"];
function bounded(value, maximum, { ascii = false, empty = false } = {}) {
  if (typeof value !== "string" || !empty && !value || [...value].length > maximum ||
      (ascii ? /[^\x20-\x7e]/u.test(value) : [...value].some(character => character.codePointAt(0) < 32 || character.codePointAt(0) === 127))) throw new TypeError("Invalid Sales audit label");
  return value;
}
function positive(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError("Invalid Sales audit identifier");
  return value;
}
function detailsFor(action, details) {
  const fields = BUILDERS[action];
  if (!fields || !details || Object.keys(details).sort().join(",") !== [...fields].sort().join(",")) throw new TypeError("Invalid Sales audit details");
  for (const [key, value] of Object.entries(details)) {
    if (key === "scope") { if (value !== "ACTIVE") throw new TypeError("Invalid Sales export scope"); }
    else if (key === "totalAmount") { if (typeof value !== "string" || normalizeMoney(value) !== value) throw new TypeError("Invalid Sales audit amount"); }
    else if (key === "currencyCode") { if (typeof value !== "string" || !/^[A-Z]{3}$/u.test(value)) throw new TypeError("Invalid Sales audit currency"); }
    else if (key === "filtersHash" || key === "differenceHash" || key === "commitmentHash") { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new TypeError("Invalid Sales audit hash"); }
    else if (key === "fromStatus" || key === "toStatus") { if (!(action.startsWith("sales_import.")?IMPORT_STATUSES:STATUSES).includes(value)) throw new TypeError("Invalid Sales audit status"); }
    else if (key === "systemActor") { if (value !== SALES_IMPORT_SYSTEM_ACTOR) throw new TypeError("Invalid Sales audit system actor"); }
    else if (key.endsWith("Count")) { if (!Number.isSafeInteger(value) || value < (key === "lineCount" ? 1 : 0) || value > (action.startsWith("sales_export.")?EXPORT_MAX_ROWS:action.startsWith("sales_import.")?(key==="rowCount"?100000:10000):100)) throw new TypeError("Invalid Sales audit count"); }
    else positive(value);
  }
  return JSON.stringify(Object.fromEntries(fields.map(field => [field, details[field]])));
}

export class SalesAuditService {
  async recordReportExport(connection, { actor, query, trace, nowMs, rowCount, resultCode }) {
    const success = resultCode === "EXPORT";
    if (!["EXPORT", "REPORT_TOO_LARGE", "QUERY_FAILED", "RENDER_FAILED"].includes(resultCode)
        || !Number.isSafeInteger(nowMs) || nowMs < 0
        || (success ? !Number.isSafeInteger(rowCount) || rowCount < 0 : rowCount !== null)) {
      throw new TypeError("Invalid Sales report audit");
    }
    const details = {
      dateFrom: salesDate(query.dateFrom), dateTo: salesDate(query.dateTo),
      hasCustomerFilter: Boolean(query.customerCode?.trim()), hasSkuFilter: Boolean(query.skuCode?.trim()),
      rowCount, resultCode
    };
    await connection.execute(`INSERT INTO sales_audit_logs
      (occurred_at, actor_user_id, actor_label, action, target_type, target_id, target_number, outcome,
       reason, details, event_id, request_id, correlation_id, ip_address)
      VALUES (?, ?, ?, 'sales.report.export', 'REPORT_EXPORT', NULL, 'SALES_ORDERS_CSV', ?, ?, ?, '', ?, ?, ?)`,
    [nowMs, positive(actor.id), bounded(actor.username, 190), success ? "SUCCESS" : "FAILED",
      resultCode, JSON.stringify(details), bounded(trace.requestId, 64, { ascii: true }),
      bounded(trace.correlationId, 64, { ascii: true, empty: true }), bounded(trace.ipAddress, 45, { ascii: true, empty: true })]);
  }

  async record(connection, { actor, action, targetId, targetNumber, eventId, details, nowMs, reason = "", requestId = "", correlationId = "", ipAddress = "" }) {
    const summary = detailsFor(action, details);
    const outcome = action === "sales_order.confirm_failed" || action === "sales_export.failed" ? "FAILED" : "SUCCESS";
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("Invalid Sales audit timestamp");
    await connection.execute(`INSERT INTO sales_audit_logs
      (occurred_at, actor_user_id, actor_label, action, target_type, target_id, target_number, reason, details,
        event_id, request_id, correlation_id, ip_address, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [nowMs, actor.id === null ? null : positive(actor.id), bounded(actor.username, 190), action, action.startsWith("sales_quotation.") ? "QUOTATION" : action.startsWith("sales_import.") ? "IMPORT_JOB" : action.startsWith("sales_export.") ? "EXPORT_JOB" : "ORDER",
      positive(targetId), bounded(targetNumber, 30, { ascii: true }), reason === "" ? "" : salesReason(reason), summary, salesEventId(eventId),
      bounded(requestId, 64, { ascii: true, empty: true }), bounded(correlationId, 64, { ascii: true, empty: true }), bounded(ipAddress, 45, { ascii: true, empty: true }), outcome]);
  }
}
