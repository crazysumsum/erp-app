import { getActiveTransactionIsolation } from "../../services/mysqldatabase/MySqlDatabaseService.js";
import { reportInternalFailure } from "../../framework/diagnostics/reportInternalFailure.js";
import { INVENTORY_AUDIT_ACTIONS } from "./inventoryConstants.js";
import {
  inventoryStringHasInvalidCharacters,
  serializeInventorySummary
} from "./inventorySafeJson.js";

const AUDIT_INSERT = `INSERT INTO inventory_audit_logs
         (occurred_at, actor_user_id, actor_label, action, target_type, target_id,
          target_label, outcome, reason_category, reason_text, before_summary,
          after_summary, operation_request_id, request_id, correlation_id, ip)`;

const ACTIONS = new Set(INVENTORY_AUDIT_ACTIONS);
const SUMMARY_FIELDS = new Set([
  "id", "code", "name", "status", "version", "quantity", "warehouseId", "binId",
  "skuId", "lotId", "stockStatus", "movementGroupId", "reservationId", "allocationId",
  "transferId", "stocktakeId", "openingJobId", "rowCount", "bucketCount", "locked",
  "fromStatus", "toStatus", "movementId", "operationId", "balanceId", "balanceVersion",
  "inputQuantity", "inputUomId", "baseQuantity", "baseUomId", "onHandQuantity",
  "allocatedQuantity", "balanceAllocated", "reservedQuantity", "outstandingQuantity",
  "consumedQuantity", "releasedQuantity", "lotNumber", "expiryDate", "minimumLifeDaysApplied",
  "actualRemainingLifeDays", "overrideActorId", "receiptId", "requestId",
  "selectionStrategy", "isSequenceOverride", "recommendedBalanceId", "selectedBalanceId",
  "recommendedExpiryDate", "selectedExpiryDate", "deviceId", "signedRequestAt"
]);

const REPORT_FIELDS = new Set([
  "postedFromMs", "postedToMs", "hasWarehouseFilter", "hasBinFilter", "hasSkuFilter", "hasLotFilter",
  "hasSearchFilter", "hasExpiryFilter", "hasStatusFilter", "hasAvailabilityFilter", "hasActorFilter",
  "hasMovementTypeFilter", "hasSourceModuleFilter", "hasSourceDocumentTypeFilter", "hasSourceDocumentIdFilter",
  "hasCreatedFilter", "hasUncoveredFilter", "hasSourceWarehouseFilter", "hasDestinationWarehouseFilter",
  "rowCount", "resultCode"
]);

function reportSummary(report, query, rowCount, resultCode) {
  if (report === "INVENTORY_VALUATION_CSV") {
    return {
      hasWarehouseFilter: !!query.warehouseCode, hasSkuFilter: !!query.skuCode, hasLotFilter: !!query.lotNumber,
      rowCount, resultCode
    };
  }
  const common = {
    hasWarehouseFilter: !!query.warehouseId, hasBinFilter: !!query.binId, hasSkuFilter: !!query.skuId,
    rowCount, resultCode
  };
  if (report === "INVENTORY_STOCKS_CSV") {
    return {
      ...common, hasLotFilter: !!query.lot, hasSearchFilter: !!query.q,
      hasExpiryFilter: !!(query.expiryFrom || query.expiryTo || (query.expiryState && query.expiryState !== "ALL")),
      hasStatusFilter: (query.status ?? "ALL") !== "ALL", hasAvailabilityFilter: (query.availability ?? "ALL") !== "ALL"
    };
  }
  if (report === "INVENTORY_EXPIRY_CSV") {
    return { ...common, hasLotFilter: !!query.lot, hasExpiryFilter: true, hasStatusFilter: (query.status ?? "ALL") !== "ALL" };
  }
  if (report === "INVENTORY_RESERVATIONS_CSV") {
    return {
      ...common, hasCreatedFilter: query.createdFrom != null || query.createdTo != null,
      hasSearchFilter: !!query.q, hasStatusFilter: query.status !== "ALL", hasUncoveredFilter: query.uncovered != null,
      hasSourceModuleFilter: !!query.sourceModule, hasSourceDocumentTypeFilter: !!query.sourceDocumentType,
      hasSourceDocumentIdFilter: !!query.sourceDocumentId
    };
  }
  if (report === "INVENTORY_TRANSFERS_CSV") {
    return {
      rowCount, resultCode, hasCreatedFilter: query.createdFrom != null || query.createdTo != null,
      hasSearchFilter: !!query.number, hasStatusFilter: (query.status ?? "ALL") !== "ALL",
      hasSourceWarehouseFilter: !!query.sourceWarehouseId, hasDestinationWarehouseFilter: !!query.destinationWarehouseId
    };
  }
  if (report === "INVENTORY_MOVEMENTS_CSV") {
    const { postedFrom, postedTo } = query;
    for (const value of [postedFrom, postedTo]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new TypeError("Invalid report timestamp");
    }
    return {
      ...common, postedFromMs: postedFrom ?? null, postedToMs: postedTo ?? null,
      hasLotFilter: !!query.lotId, hasActorFilter: !!query.actorId, hasMovementTypeFilter: !!query.movementType,
      hasSourceModuleFilter: !!query.sourceModule, hasSourceDocumentTypeFilter: !!query.sourceDocumentType,
      hasSourceDocumentIdFilter: !!query.sourceDocumentId
    };
  }
  throw new TypeError("Unsupported Inventory report");
}

function boundedString(value, field, max, { empty = false, ascii = false } = {}) {
  if (typeof value !== "string" || (!empty && value.length === 0) ||
      Buffer.byteLength(value, "utf8") > max || inventoryStringHasInvalidCharacters(value, ascii)) {
    throw new TypeError(`Invalid Inventory audit ${field}`);
  }
  return value;
}

function boundedReason(value) {
  if(typeof value!=="string"||[...value].length>500||inventoryStringHasInvalidCharacters(value))throw new TypeError("Invalid Inventory audit reason text");
  return value;
}

function positiveId(value, field, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if ((typeof value === "number" && Number.isSafeInteger(value) && value > 0) ||
      (typeof value === "string" && /^[1-9][0-9]*$/u.test(value))) return value;
  throw new TypeError(`Invalid Inventory audit ${field}`);
}

function safeCode(value, fallback) {
  return typeof value === "string" && /^[A-Z0-9_]{1,80}$/u.test(value) ? value : fallback;
}

export class InventoryAuditService {
  constructor({ database, logger, time } = {}) {
    if (!database || typeof database.withTransaction !== "function" ||
        !logger || typeof logger.error !== "function" || !time || typeof time.nowMs !== "function") {
      throw new TypeError("InventoryAuditService requires database, logger and time");
    }
    this.database = database;
    this.logger = logger;
    this.time = time;
  }

  async recordReportExport({ actor, report, query, rowCount, resultCode, requestId, correlationId, ip }) {
    const success = resultCode === "EXPORT";
    if (success ? !Number.isSafeInteger(rowCount) || rowCount < 0 :
      rowCount !== null || !["REPORT_TOO_LARGE", "QUERY_FAILED", "RENDER_FAILED"].includes(resultCode)) {
      throw new TypeError("Invalid Inventory report outcome");
    }
    const values = this.#values({
      actorUserId: positiveId(actor.id, "actor user id"), actorLabel: actor.username,
      action: "inventory.export", targetType: "REPORT_EXPORT", targetId: null, targetLabel: report,
      reasonCategory: resultCode, beforeSummary: reportSummary(report, query, rowCount, resultCode),
      requestId, correlationId, ip
    }, success ? "SUCCEEDED" : "FAILED", REPORT_FIELDS);
    // Without an explicit signal MySQL inherits the client disconnect. Audit uses the DB timeouts independently.
    await this.database.withTransaction(async tx => {
      const [result] = await tx.execute(AUDIT_INSERT + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", values);
      if (result?.affectedRows !== 1) throw new Error("Inventory report audit was not persisted");
    }, { signal: new AbortController().signal });
  }

  recordSucceeded(connection, input) {
    return this.#record(connection, input, "SUCCEEDED");
  }

  async recordSucceededBatch(connection, inputs) {
    if (!connection || typeof connection.execute !== "function") {
      throw new TypeError("Inventory audit requires a caller-owned transaction connection");
    }
    if (!Array.isArray(inputs) || inputs.length > 100) {
      throw new TypeError("Inventory audit batch requires at most 100 inputs");
    }
    const rows = [];
    for (let index = 0; index < inputs.length; index++) {
      rows.push(this.#values(inputs[index], "SUCCEEDED"));
    }
    const rowBytes = rows.map((row) => row.reduce((bytes, value) =>
      bytes + (typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0), 0));
    if (rowBytes.some((bytes) => bytes > 1_048_576)) {
      throw new TypeError("Inventory audit row exceeds the string parameter budget");
    }
    for (let offset = 0; offset < rows.length;) {
      let end = offset;
      let bytes = 0;
      while (end < rows.length && end - offset < 100 &&
          (end - offset + 1) * 16 <= 3200 && bytes + rowBytes[end] <= 1_048_576) {
        bytes += rowBytes[end++];
      }
      const batch = rows.slice(offset, end);
      const [result] = await connection.execute(
        `INSERT INTO inventory_audit_logs
         (occurred_at, actor_user_id, actor_label, action, target_type, target_id,
          target_label, outcome, reason_category, reason_text, before_summary,
          after_summary, operation_request_id, request_id, correlation_id, ip)
       VALUES ${batch.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
        batch.flat()
      );
      if (result?.affectedRows !== batch.length) {
        throw new Error("Inventory audit batch did not persist every row");
      }
      offset = end;
    }
  }

  recordRejected(input) {
    return this.#recordIndependent(input, "REJECTED");
  }

  recordFailed(input) {
    return this.#recordIndependent(input, "FAILED");
  }

  async #record(connection, input, outcome) {
    if (!connection || typeof connection.execute !== "function") {
      throw new TypeError("Inventory audit requires a caller-owned transaction connection");
    }
    await connection.execute(
      AUDIT_INSERT + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      this.#values(input, outcome)
    );
  }

  #values(input, outcome, beforeFields = SUMMARY_FIELDS) {
    if (!ACTIONS.has(input.action)) throw new TypeError(`Unsupported Inventory audit action ${input.action}`);
    const succeeded = outcome === "SUCCEEDED";
    return [
        this.time.nowMs(),
        positiveId(input.actorUserId, "actor user id", { nullable: true }),
        boundedString(input.actorLabel, "actor label", 190),
        input.action,
        boundedString(input.targetType, "target type", 40, { ascii: true }),
        positiveId(input.targetId, "target id", { nullable: true }),
        boundedString(input.targetLabel, "target label", 190),
        outcome,
        boundedString(input.reasonCategory ?? "", "reason category", 40, { empty: true, ascii: true }),
        boundedReason(input.reasonText ?? ""),
        serializeInventorySummary(input.beforeSummary, beforeFields, "Inventory audit summary"),
        succeeded
          ? serializeInventorySummary(input.afterSummary, SUMMARY_FIELDS, "Inventory audit summary")
          : null,
        succeeded ? positiveId(input.operationRequestId, "operation request id", { nullable: true }) : null,
        boundedString(input.requestId ?? "", "request id", 64, { empty: true, ascii: true }),
        boundedString(input.correlationId ?? "", "correlation id", 64, { empty: true, ascii: true }),
        boundedString(input.ip ?? "", "ip", 45, { empty: true, ascii: true })
      ];
  }

  // Bound to one caller-owned command; capture validated event values before mutable stock advances.
  createSucceededBatch(connection) {
    const active = () => {
      if (getActiveTransactionIsolation(connection) === null) throw new TypeError("Inventory audit batch requires an actual active transaction");
    };
    active();
    let pending = [], failed = false, flushing = false;
    const ready = () => {
      active();
      if (flushing) { failed = true; throw new TypeError("Inventory audit batch is already flushing"); }
      if (failed) throw new TypeError("Inventory audit batch has failed");
    };
    const flush = async () => {
      ready();
      if (!pending.length) return;
      flushing = true;
      try {
        await connection.execute(AUDIT_INSERT + " VALUES " + pending.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", "), pending.flat());
        pending = [];
      } catch (error) { failed = true; throw error; }
      finally { flushing = false; }
    };
    return Object.freeze({
      record: async input => {
        ready();
        try { pending.push(this.#values(input, "SUCCEEDED")); }
        catch (error) { failed = true; throw error; }
        if (pending.length === 100) await flush();
      },
      flush
    });
  }

  async #recordIndependent(input, outcome) {
    try {
      await this.database.withTransaction((connection) => this.#record(connection, input, outcome));
      return true;
    } catch (error) {
      const context = {
        action: ACTIONS.has(input.action) ? input.action : "unknown",
        targetType: typeof input.targetType === "string" && /^[\x20-\x7e]{1,40}$/u.test(input.targetType)
          ? input.targetType
          : "unknown",
        targetId: (Number.isSafeInteger(input.targetId) && input.targetId > 0) ? input.targetId : null,
        actorUserId: (Number.isSafeInteger(input.actorUserId) && input.actorUserId > 0) ? input.actorUserId : null,
        requestId: typeof input.requestId === "string" && /^[\x20-\x7e]{0,64}$/u.test(input.requestId)
          ? input.requestId
          : "",
        correlationId: typeof input.correlationId === "string" && /^[\x20-\x7e]{0,64}$/u.test(input.correlationId)
          ? input.correlationId
          : "",
        outcome,
        errorCode: safeCode(input.errorCode, "INVENTORY_AUDIT_WRITE_FAILED"),
        databaseErrorCode: safeCode(error?.cause?.code ?? error?.code, "UNKNOWN")
      };
      try {
        await this.logger.error(
          "inventory.audit.write_failed",
          "Inventory rejection or failure audit could not be persisted",
          context
        );
      } catch (loggingError) {
        reportInternalFailure("inventory.audit.fallback_failed", loggingError, context);
      }
      return false;
    }
  }
}
