import { createHash } from "node:crypto";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { getTransactionOutcome } from "../../services/mysqldatabase/MySqlDatabaseService.js";
import { reason as validReason } from "./purchasingValidation.js";

const DOCUMENT = ["version", "lineCount", "totalAmount", "currencyCode"];
// 每個 action 固定 target type 同 detail 欄位（設計 §12.2）；其餘 §12.2 action 由用到嘅 Task 加 builder。
const ACTIONS = Object.freeze({
  "purchase_order.created": { target: "PO", fields: DOCUMENT },
  "purchase_order.updated": { target: "PO", fields: DOCUMENT },
  "purchase_order.copied": { target: "PO", fields: [...DOCUMENT, "sourcePurchaseOrderId"] },
  "purchase_order.submitted": { target: "PO", fields: [...DOCUMENT, "policyVersion", "assignedApproverId"] },
  "purchase_order.confirmed": { target: "PO", fields: [...DOCUMENT, "policyVersion"] },
  "purchase_order.approved": { target: "PO", fields: ["version"] },
  "purchase_order.rejected": { target: "PO", fields: ["version"] },
  "purchase_order.approval_withdrawn": { target: "PO", fields: ["version"] },
  "purchase_order.confirmation_withdrawn": { target: "PO", fields: ["version"] },
  "purchase_order.cancelled": { target: "PO", fields: ["version"] },
  "purchase_order.remaining_closed": { target: "PO", fields: ["version", "lineCount"] },
  "purchasing.setting.updated": { target: "SETTING", fields: ["requirePoApproval", "version"] },
  "goods_receipt.created": { target: "GR", fields: ["version"] },
  "goods_receipt.updated": { target: "GR", fields: ["version"] },
  "goods_receipt.cancelled": { target: "GR", fields: ["version"] },
  "goods_receipt.confirmed": { target: "GR", fields: ["version"] },
  "goods_receipt.over_received": { target: "GR", fields: ["version"] },
  "goods_receipt.supplier_exception": { target: "GR", fields: ["version"] },
  "goods_receipt.sku_exception": { target: "GR", fields: ["version"] },
  "goods_receipt.expiry_overridden": { target: "GR", fields: ["version"] },
  "purchasing.exported": { target: "EXPORT", fields: ["rowCount", "filters"] },
  "goods_receipt.reversed": { target: "GR", fields: ["version", "reversalId"] }
});
// 冇業務寫入嘅拒絕結果（§4.15）：同名 action 加 outcome REJECTED；同 event 唔同內容另用 operation_conflict（§12.2）。
const SOURCES = { PO: "PURCHASING_ORDER", GR: "PURCHASING_RECEIVING", SETTING: "PURCHASING_SETTINGS", EXPORT: "PURCHASING_REPORT" };
const STATUSES = new Set(["DRAFT", "PENDING_APPROVAL", "CONFIRMED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED", "CANCELLED",
  "PARTIALLY_REVERSED", "REVERSED"]);
const COUNTS = new Set(["lineCount", "rowCount", "outstandingBaseQuantity", "receivedBaseQuantity", "overReceivedBaseQuantity", "minimumLifeDays", "remainingLifeDays"]);
const IDS = new Set(["version", "supplierId", "skuId", "purchaseOrderLineId", "goodsReceiptDetailId", "lineNumber"]);
const SNAPSHOT_FIELDS = new Set(["status", "version", "lineCount", "rowCount", "totalAmount", "currencyCode", "requirePoApproval",
  "receivedBaseQuantity", "reversedBaseQuantity", "supplierId"]);
const EVIDENCE_FIELDS = {
  "purchase_order.updated": ["change", "purchaseOrderLineId", "lineNumber", "skuId"],
  "goods_receipt.over_received": ["purchaseOrderLineId", "outstandingBaseQuantity", "receivedBaseQuantity", "overReceivedBaseQuantity"],
  "goods_receipt.supplier_exception": ["supplierId", "supplierStatus"],
  "goods_receipt.sku_exception": ["purchaseOrderLineId", "skuId"],
  "goods_receipt.expiry_overridden": ["goodsReceiptDetailId", "minimumLifeDays", "remainingLifeDays"]
};
const UNKNOWN = new Set(["TRANSACTION_OUTCOME_UNKNOWN", "DATABASE_TRANSACTION_INDETERMINATE", "DATABASE_OPERATION_ABORTED"]);
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const AMOUNT = /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,4})?$/u; // DECIMAL(25,4)
const CURRENCY_CODE = /^[A-Z]{3}$/u;

function positive(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError("Invalid Purchasing audit identifier");
  return value;
}
function bounded(value, maximum, { ascii = false, empty = false } = {}) {
  if (typeof value !== "string" || !empty && !value || [...value].length > maximum ||
      (ascii ? /[^\x20-\x7e]/u.test(value) : [...value].some(character => character.codePointAt(0) < 32 || character.codePointAt(0) === 127))) throw new TypeError("Invalid Purchasing audit label");
  return value;
}
const EXPORT_SORTS = new Set(["updatedAt", "number", "supplierName", "orderDate", "expectedDeliveryDate", "status", "totalAmount"]);
const EXPORT_FILTERS = {
  q: (word) => typeof word === "string" && word.length > 0 && [...word].length <= 190 && !/\p{Cc}/u.test(word),
  status: (status) => {
    const statuses = [status].flat();
    return statuses.length > 0 && statuses.length <= 7 && statuses.every(value => STATUSES.has(value) && !["PARTIALLY_REVERSED", "REVERSED"].includes(value));
  },
  supplierId: (id) => Number.isSafeInteger(id) && id > 0,
  buyerId: (id) => Number.isSafeInteger(id) && id > 0,
  skuId: (id) => Number.isSafeInteger(id) && id > 0,
  currencyCode: (code) => typeof code === "string" && CURRENCY_CODE.test(code),
  hasOutstanding: (value) => typeof value === "boolean",
  orderDateFrom: isDate,
  orderDateTo: isDate,
  expectedDeliveryDateFrom: isDate,
  expectedDeliveryDateTo: isDate,
  sortBy: (sort) => EXPORT_SORTS.has(sort),
  descending: (value) => typeof value === "boolean"
};

function isDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}

export function exportAuditFilters(query, input) {
  const filters = {};
  for (const field of Object.keys(EXPORT_FILTERS)) {
    if (field === "q" ? query.q : Object.hasOwn(input, field)) filters[field] = query[field];
  }
  return filters;
}

const receiptCode = limit => value => typeof value === "string" && value.length > 0 && [...value].length <= limit && !/\p{Cc}/u.test(value);
const documentNumber = value => typeof value === "string" && /^[\x20-\x7e]{1,20}$/u.test(value);
const RECEIPT_FILTERS = {
  status: value => {
    const statuses = [value].flat();
    return statuses.length > 0 && new Set(statuses).size === statuses.length &&
      statuses.every(status => ["DRAFT", "CONFIRMED", "PARTIALLY_REVERSED", "REVERSED", "CANCELLED"].includes(status));
  },
  purchaseOrderId: EXPORT_FILTERS.supplierId,
  supplierId: EXPORT_FILTERS.supplierId,
  grNumber: documentNumber,
  purchaseOrderNumber: documentNumber,
  supplierCode: receiptCode(64),
  skuCode: receiptCode(190),
  warehouseCode: receiptCode(50),
  businessReceiptDateFrom: isDate,
  businessReceiptDateTo: isDate,
  hasOverReceipt: value => typeof value === "boolean",
  hasExpiryOverride: value => typeof value === "boolean"
};

function validateExportFilters(filters, targetLabel) {
  const allowed = targetLabel === "goods-receipts" ? RECEIPT_FILTERS : EXPORT_FILTERS;
  if (!filters || Object.getPrototypeOf(filters) !== Object.prototype ||
      Object.entries(filters).some(([key, value]) => !Object.hasOwn(allowed, key) || !allowed[key](value))) {
    throw new TypeError("Invalid Purchasing export audit filters");
  }
}

function detailFor(fields, detail, targetLabel) {
  if (!detail || Object.keys(detail).sort().join(",") !== [...fields].sort().join(",")) throw new TypeError("Invalid Purchasing audit detail");
  for (const [key, value] of Object.entries(detail)) {
    if (key === "totalAmount") { if (typeof value !== "string" || !AMOUNT.test(value)) throw new TypeError("Invalid Purchasing audit amount"); }
    else if (key === "currencyCode") { if (typeof value !== "string" || !CURRENCY_CODE.test(value)) throw new TypeError("Invalid Purchasing audit currency"); }
    else if (key === "requirePoApproval") { if (typeof value !== "boolean") throw new TypeError("Invalid Purchasing audit flag"); }
    else if (key === "lineCount") { if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new TypeError("Invalid Purchasing audit count"); }
    else if (key === "rowCount") { if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid Purchasing export row count"); }
    else if (key === "filters") validateExportFilters(value, targetLabel);
    else positive(value);
  }
  return Object.fromEntries(fields.map(field => [field, detail[field]]));
}

function summaryValue(key, value) {
  if (key === "status") return STATUSES.has(value);
  if (key === "change") return ["ADDED", "UPDATED", "REMOVED"].includes(value);
  if (key === "supplierStatus") return ["active", "suspended", "archived", "blocked"].includes(value);
  if (key === "requirePoApproval") return typeof value === "boolean";
  if (key === "totalAmount") return typeof value === "string" && AMOUNT.test(value);
  if (key === "currencyCode") return typeof value === "string" && CURRENCY_CODE.test(value);
  if (["receivedBaseQuantity", "reversedBaseQuantity"].includes(key) && typeof value === "string") return /^(0|[1-9][0-9]*)$/u.test(value);
  if (IDS.has(key)) return Number.isSafeInteger(value) && value > 0;
  return COUNTS.has(key) && Number.isSafeInteger(value) && value >= 0;
}

function snapshot(value) {
  if (value === null) return null;
  if (!value || Object.keys(value).length === 0 || Object.entries(value).some(([key, entry]) => !SNAPSHOT_FIELDS.has(key) || !summaryValue(key, entry))) {
    throw new TypeError("Invalid Purchasing audit snapshot");
  }
  return value;
}

function evidenceSummary(action, evidence) {
  const keys = EVIDENCE_FIELDS[action];
  if (!keys || !Array.isArray(evidence) || evidence.length > 200) throw new TypeError("Invalid Purchasing audit evidence");
  const facts = evidence.map(item => {
    if (!item || Object.keys(item).length !== keys.length || keys.some(key => !summaryValue(key, item[key]))) throw new TypeError("Invalid Purchasing audit evidence");
    return Object.fromEntries(keys.map(key => [key, item[key]]));
  });
  return { count: facts.length, sample: facts.slice(0, 8), digest: createHash("sha256").update(JSON.stringify(facts)).digest("hex") };
}

/** Only a positively acknowledged rollback may create a FAILED audit entry. */
export function purchasingAuditOutcome(error, executor) {
  const state = getTransactionOutcome(executor)?.state;
  if (state === "INDETERMINATE" || UNKNOWN.has(error?.code) || UNKNOWN.has(error?.cause?.code)) return null;
  if (error instanceof ApplicationError && error.statusCode >= 400 && error.statusCode < 500) return "REJECTED";
  return state === "ROLLED_BACK" ? "FAILED" : null;
}

export async function recordPurchasingFailure({ database, audit, logger, time }, { error, executor, action, targetId, claims, context }) {
  const outcome = purchasingAuditOutcome(error, executor);
  if (!outcome) return;
  const code = error instanceof ApplicationError && ERROR_CODE.test(error.code ?? "") ? error.code : "INTERNAL_SERVER_ERROR";
  const entry = { actorId: Number(claims?.sub), action, targetId: Number.isSafeInteger(targetId) && targetId > 0 ? targetId : null,
    code, nowMs: time.nowMs(), requestId: context.requestId, correlationId: context.correlationId, ip: context.ip };
  try {
    await database.withTransaction(tx => outcome === "REJECTED" ? audit.recordRejected(tx, entry) : audit.recordFailed(tx, entry));
  } catch (auditError) {
    try {
      await logger.error(outcome === "REJECTED" ? "purchasing.audit.rejected_not_persisted" : "purchasing.audit.failed_not_persisted",
        "Purchasing command outcome could not be audited", {
          action, code, auditErrorCode: auditError?.code ?? auditError?.name ?? null,
          requestId: context.requestId ?? null, correlationId: context.correlationId ?? null
        });
    } catch {
      // Logging cannot replace the original command error.
    }
  }
}

/**
 * 成功命令嘅必要 Audit（設計 §2.5 第 7 步、§4.15）：同業務寫入同一個 transaction，INSERT 失敗就成單 rollback。
 * Detail 只有 allowlist 欄位，唔存 request body；大小上限跟 `purchasing.auditDetailMaxBytes`。
 */
export class PurchasingAuditService {
  constructor({ auditDetailMaxBytes }) { this.auditDetailMaxBytes = positive(auditDetailMaxBytes); }

  async record(connection, { actor, action, targetId, targetLabel, detail, before, after, evidence, nowMs,
    reason = "", requestId = "", correlationId = "", ip = "" }) {
    if (!Object.hasOwn(ACTIONS, action)) throw new TypeError("Unsupported Purchasing audit action");
    const { target, fields } = ACTIONS[action], projection = detailFor(fields, detail, targetLabel);
    if (before !== undefined || after !== undefined) Object.assign(projection, { before: snapshot(before), after: snapshot(after), source: SOURCES[target] });
    if (evidence !== undefined) projection.evidence = evidenceSummary(action, evidence);
    const json = JSON.stringify(projection);
    const id = target === "EXPORT" ? null : positive(targetId);
    if (Buffer.byteLength(json, "utf8") > this.auditDetailMaxBytes) throw new TypeError("Purchasing audit detail too large");
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("Invalid Purchasing audit timestamp");
    await connection.execute(`INSERT INTO purchasing_audit_logs
      (occurred_at, actor_user_id, actor_label, action, outcome, target_type, target_id, purchase_order_id, goods_receipt_id, target_label, reason, detail,
        request_id, correlation_id, ip) VALUES (?, ?, ?, ?, 'SUCCEEDED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [nowMs, positive(actor?.id), bounded(actor.username, 190), action, target, id, target === "PO" ? id : null, target === "GR" ? id : null,
      bounded(targetLabel, 190, { ascii: true }), reason === "" ? "" : validReason(reason), json,
      bounded(requestId, 64, { ascii: true, empty: true }), bounded(correlationId, 64, { ascii: true, empty: true }), bounded(ip, 45, { ascii: true, empty: true })]);
  }

  /**
   * 拒絕結果用 caller 開嘅獨立短 transaction 寫（§4.15），因為業務 transaction 已經 rollback。Actor label 喺 DB 讀，
   * 因為 PERMISSION_STALE 嗰陣未必攞到 fresh actor；user 唔存在就寫唔到，caller 要記 security log，唔可以當已持久化。
   */
  recordRejected(connection, entry) { return this.#recordFailure(connection, entry, "REJECTED"); }

  recordFailed(connection, entry) { return this.#recordFailure(connection, entry, "FAILED"); }

  async #recordFailure(connection, { actorId, action, targetId = null, code, nowMs, requestId = "", correlationId = "", ip = "" }, outcome) {
    if (!Object.hasOwn(ACTIONS, action)) throw new TypeError("Unsupported Purchasing failure audit");
    const safeCode = typeof code === "string" && ERROR_CODE.test(code) ? code : "INTERNAL_SERVER_ERROR";
    const event = safeCode === "PURCHASING_EVENT_CONFLICT" ? "purchasing.operation_conflict" : action;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("Invalid Purchasing audit timestamp");
    const target = targetId === null ? null : positive(targetId), targetType = ACTIONS[action].target;
    const [row] = await connection.execute(`INSERT INTO purchasing_audit_logs
      (occurred_at, actor_user_id, actor_label, action, outcome, target_type, target_id, purchase_order_id, goods_receipt_id, detail, request_id, correlation_id, ip)
      SELECT ?, id, username, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM users WHERE id = ?`,
    [nowMs, event, outcome, targetType, target, targetType === "PO" ? target : null, targetType === "GR" ? target : null,
      JSON.stringify(outcome === "FAILED" ? { code: safeCode } : { code: safeCode, source: SOURCES[targetType] }),
      bounded(requestId, 64, { ascii: true, empty: true }), bounded(correlationId, 64, { ascii: true, empty: true }),
      bounded(ip, 45, { ascii: true, empty: true }), positive(actorId)]);
    if (Number(row.affectedRows) !== 1) throw new TypeError("Purchasing audit actor not found");
  }
}
