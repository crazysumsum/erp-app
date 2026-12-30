import { stringify } from "csv-stringify/sync";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { reportInternalFailure } from "../../framework/diagnostics/reportInternalFailure.js";
import { InventoryAuditService } from "../../modules/inventory/InventoryAuditService.js";
import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { assertActorFresh } from "../../modules/authorization/directoryLookups.js";
import { InventoryInquiryService } from "../../modules/inventory/InventoryInquiryService.js";
import { readInventoryValuation } from "../../modules/inventory/inventoryValuation.js";
import { inventoryError } from "../../modules/inventory/inventoryErrors.js";
import { EMPTY, EXPIRY_LIST_QUERY, MOVEMENT_LIST_QUERY, STOCK_LIST_QUERY, RESERVATION_LIST_QUERY, TRANSFER_LIST_QUERY, VIEW_POLICY } from "./inventorySchemas.js";

function reportApi(path, description, schema, authorizationPolicies = VIEW_POLICY) {
  const { page: _page, pageSize: _pageSize, ...properties } = schema.properties;
  return {
    method: "GET", path, description, authType: "jwt", authorizationPolicies,
    download: { enabled: true },
    requestSchema: { params: EMPTY, query: { ...schema, properties } },
    responseSchema: { 200: { type: "object", additionalProperties: true } }
  };
}

const STOCK_COLUMNS = [
  "warehouseCode", "binCode", "skuCode", "skuName", "lotNumber", "expiryDate", "stockStatus",
  "baseUomCode", "onHand", "allocated", "bucketFree"
];
const EXPIRY_COLUMNS = [
  "skuCode", "lotNumber", "expiryDate", "baseUomCode", "totalOnHand", "availableOnHand", "quarantined", "damaged"
];
const MOVEMENT_COLUMNS = [
  "movementId", "postedAtUtc", "movementType", "locationKind", "warehouseCode", "binCode",
  "skuCode", "skuName", "lotNumber", "expiryDate", "stockStatus", "direction", "baseQuantity",
  "balanceBefore", "balanceAfter", "sourceModule", "sourceDocumentType", "sourceDocumentId", "sourceLineId"
];

function safeCell(value) {
  return typeof value === "string" && /^[\s']*[=+\-@\t\r\n＝＋－＠]/u.test(value) ? `'${value}` : value;
}

class InventoryReportHandler extends BaseRequestHandler {
  constructor(services = {}) {
    super(services);
    this.inventory = new InventoryInquiryService({ database: services.require("mysqldatabase"), time: services.require("time") });
  }

  options(req, requiredPermissions = VIEW_POLICY[0].options.permissions) {
    const { sub, roles, permissions } = req.auth.claims;
    return {
      signal: req.requestTimeout?.signal,
      authorize: async (tx) => {
        const actor = await assertActorFresh(tx, { actorId: Number(sub), claimedRoles: roles, claimedPermissions: permissions });
        if (!actor.username || !requiredPermissions.every(permission => actor.permissions.includes(permission))) throw inventoryError("PERMISSION_STALE");
        return actor;
      }
    };
  }

  report(rows, columns, fileName, textColumnCount = columns.length) {
    const csv = stringify(rows.map(row => row.map((cell, index) => index < textColumnCount ? safeCell(cell) : cell)), {
      columns, header: true, bom: true, record_delimiter: "windows"
    });
    return this.file({ buffer: Buffer.from(csv, "utf8"), fileName, contentType: "text/csv; charset=utf-8" });
  }
}

class AuditedReportHandler extends InventoryReportHandler {
  constructor(services) {
    super(services);
    this.audit = new InventoryAuditService({ database: this.mysqlDatabase, logger: this.logger, time: this.time });
  }

  async execute(req) {
    const query = req.input.query;
    const { signal, authorize } = this.options(req);
    let actor;
    const options = { signal, authorize, onValidated: verified => { actor = verified; } };
    const record = async (resultCode, rowCount) => {
      try {
        await this.audit.recordReportExport({
          actor, report: this.constructor.reportCode, query, rowCount, resultCode,
          requestId: req.requestId, correlationId: req.correlationId ?? req.requestId,
          ip: req.ip || req.socket?.remoteAddress || ""
        });
      } catch (error) {
        const event = resultCode !== "EXPORT" ? "inventory.report.failure_audit_unavailable" :
          error?.code === "DATABASE_TRANSACTION_INDETERMINATE" ? "inventory.report.audit_commit_indeterminate" : "inventory.report.audit_failed";
        const context = { requestId: req.requestId, report: this.constructor.reportCode, resultCode };
        try {
          await this.logger.error(event, "Inventory report audit could not be confirmed", context);
        } catch (error) {
          reportInternalFailure(event, error, context);
        }
        if (resultCode === "EXPORT") throw new ApplicationError("Inventory report audit unavailable", {
          code: "INVENTORY_REPORT_AUDIT_UNAVAILABLE", statusCode: 503, publicCode: "SERVICE_UNAVAILABLE", publicMessage: "Service unavailable"
        });
      }
    };

    let rows;
    try {
      rows = await this.read(query, options);
    } catch (error) {
      if (actor && error.code !== "PERMISSION_STALE") {
        await record(error.code === "INVENTORY_REPORT_TOO_LARGE" ? "REPORT_TOO_LARGE" : "QUERY_FAILED", null);
      }
      throw error;
    }
    let file;
    try {
      file = this.render(rows);
    } catch (error) {
      await record("RENDER_FAILED", null);
      throw error;
    }
    await record("EXPORT", rows.length);
    return file;
  }
}

export class ExportInventoryStocksHandler extends AuditedReportHandler {
  static reportCode = "INVENTORY_STOCKS_CSV";
  static handlerName = "exportInventoryStocks";
  static api = reportApi("/api/v1/inventory/reports/stocks", "匯出已篩選的庫存結存數量。", STOCK_LIST_QUERY);

  read(query, options) { return this.inventory.readStockReport(query, options); }

  render(rows) {
    return this.report(rows.map(row => [
      row.warehouse.code, row.bin.code, row.sku.code, row.sku.name, row.lot?.number, row.lot?.expiryDate,
      row.stockStatus, row.baseUom.uomCode, row.onHand, row.allocated, row.bucketFree
    ]), STOCK_COLUMNS, "inventory-stocks.csv");
  }
}

export class ExportInventoryMovementsHandler extends AuditedReportHandler {
  static reportCode = "INVENTORY_MOVEMENTS_CSV";
  static handlerName = "exportInventoryMovements";
  static api = reportApi("/api/v1/inventory/reports/movements", "匯出已篩選的庫存異動明細。", MOVEMENT_LIST_QUERY);

  read(query, options) { return this.inventory.readMovementReport(query, options); }

  render(rows) {
    return this.report(rows.map(row => [
      row.movementId, new Date(row.postedAt).toISOString(), row.movementType, row.locationKind,
      row.warehouse.code, row.bin?.code, row.sku.code, row.sku.name, row.lot?.number, row.lot?.expiryDate,
      row.stockStatus, row.direction, row.quantity, row.balanceBefore, row.balanceAfter, row.source.module,
      row.source.documentType, row.source.documentId, row.source.lineId
    ]), MOVEMENT_COLUMNS, "inventory-movements.csv");
  }
}

function baseUnit(row) {
  if (!row.base_uom_code) throw inventoryError("INVENTORY_DEPENDENCY_UNAVAILABLE");
  return row.base_uom_code;
}

export class ExportInventoryReservationsHandler extends AuditedReportHandler {
  static reportCode = "INVENTORY_RESERVATIONS_CSV";
  static handlerName = "exportInventoryReservations";
  static api = reportApi("/api/v1/inventory/exports/reservations", "匯出已篩選的預留明細。", RESERVATION_LIST_QUERY);

  read(query, options) { return this.inventory.readReservationReport(query, options); }

  render(rows) {
    return this.report(rows.map(row => [
      row.id, row.warehouse_code, row.sku_code, baseUnit(row), row.status, row.source_module,
      row.source_document_type, row.source_document_id, row.source_line_id, row.original_quantity,
      row.consumed_quantity, row.released_quantity, row.outstanding_quantity, row.uncovered_reserved,
      this.time.timestamp(Number(row.created_at)), this.time.timestamp(Number(row.updated_at))
    ]), [
      "reservationId", "warehouseCode", "skuCode", "baseUomCode", "status", "sourceModule", "sourceDocumentType",
      "sourceDocumentId", "sourceLineId", "originalQuantity", "consumedQuantity", "releasedQuantity",
      "outstandingQuantity", "warehouseSkuUncoveredReserved", "createdAt", "updatedAt"
    ], "inventory-reservations.csv");
  }
}

export class ExportInventoryTransfersHandler extends AuditedReportHandler {
  static reportCode = "INVENTORY_TRANSFERS_CSV";
  static handlerName = "exportInventoryTransfers";
  static api = reportApi("/api/v1/inventory/exports/transfers", "匯出已篩選的調撥明細。", TRANSFER_LIST_QUERY);

  read(query, options) { return this.inventory.readTransferReport(query, options); }

  render(rows) {
    const timestamp = ms => ms == null ? "" : this.time.timestamp(Number(ms));
    return this.report(rows.map(row => [
      row.transfer_number, row.status, row.source_warehouse_code, row.destination_warehouse_code,
      row.line_number, row.sku_code, row.lot_number, row.expiry_date, baseUnit(row), row.quantity,
      row.status === "IN_TRANSIT" || row.status === "RECEIVED" ? row.quantity : 0,
      row.in_transit_quantity, row.status === "RECEIVED" ? row.quantity : 0,
      timestamp(row.created_at), timestamp(row.dispatched_at), timestamp(row.received_at), timestamp(row.updated_at)
    ]), [
      "transferNumber", "status", "sourceWarehouseCode", "destinationWarehouseCode", "lineNumber", "skuCode",
      "lotNumber", "expiryDate", "baseUomCode", "quantity", "dispatchedQuantity", "inTransitQuantity",
      "receivedQuantity", "createdAt", "dispatchedAt", "receivedAt", "updatedAt"
    ], "inventory-transfers.csv");
  }
}

export class ExportInventoryExpiryHandler extends AuditedReportHandler {
  static reportCode = "INVENTORY_EXPIRY_CSV";
  static handlerName = "exportInventoryExpiry";
  static api = reportApi("/api/v1/inventory/exports/expiry", "匯出已過期或指定日數內到期的批次及數量。", EXPIRY_LIST_QUERY);

  read(query, options) { return this.inventory.readExpiryReport(query, options); }

  render(rows) {
    return this.report(rows.map(row => [
      row.sku.code, row.lotNumber, row.expiryDate, row.baseUom.uomCode,
      row.totalOnHand, row.availableOnHand, row.quarantined, row.damaged
    ]), EXPIRY_COLUMNS, "inventory-expiry.csv", 4);
  }
}

const VALUATION_PERMISSIONS = Object.freeze(["inventory.view", "inventory.cost.view"]);
const VALUATION_POLICY = Object.freeze([Object.freeze({
  name: "hasPermission",
  options: Object.freeze({ permissions: VALUATION_PERMISSIONS })
})]);
const valuationPath = "/api/v1/inventory/valuation";
const valuationFilter = maxLength => ({
  type: "string", trim: true, minLength: 1, maxLength, pattern: "^[^\\p{Cc}]+$"
});
const VALUATION_FILTERS = {
  skuCode: valuationFilter(190),
  warehouseCode: valuationFilter(50),
  lotNumber: valuationFilter(100)
};
const VALUATION_QUERY = {
  type: "object", additionalProperties: false,
  properties: {
    ...VALUATION_FILTERS,
    page: { type: "integer", minimum: 1, maximum: 2147483647, default: 1 },
    pageSize: { type: "integer", minimum: 1, maximum: 100, default: 20 }
  }
};
const NULLABLE_STRING = { type: ["string", "null"] };
const VALUATION_ROW = {
  rowType: { type: "string", enum: ["ON_HAND", "IN_TRANSIT", "ROUNDING", "SKU_TOTAL"] },
  skuCode: { type: "string" },
  warehouseCode: NULLABLE_STRING,
  lotNumber: NULLABLE_STRING,
  quantity: NULLABLE_STRING,
  unitCostHkd: NULLABLE_STRING,
  valueHkd: { type: "string" }
};

function readValuation(database, query, { signal, authorize, onValidated }, exportCsv = false) {
  return database.withTransaction(async tx => {
    const actor = await authorize(tx);
    signal?.throwIfAborted();
    onValidated?.(actor);
    const result = await readInventoryValuation(tx, query, exportCsv);
    await authorize(tx);
    signal?.throwIfAborted();
    return result;
  }, { isolationLevel: "READ COMMITTED", signal });
}

export class ListInventoryValuationHandler extends InventoryReportHandler {
  static handlerName = "listInventoryValuation";
  static api = {
    method: "GET", path: valuationPath, description: "按 SKU、倉庫及批號查詢庫存估值。",
    authType: "jwt", authorizationPolicies: VALUATION_POLICY,
    requestSchema: { params: EMPTY, query: VALUATION_QUERY },
    responseSchema: {
      200: {
        type: "object", additionalProperties: false, required: ["items", "total", "totalValueHkd"],
        properties: {
          items: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: Object.keys(VALUATION_ROW), properties: VALUATION_ROW }
          },
          total: { type: "integer", minimum: 0 },
          totalValueHkd: { type: "string" }
        }
      }
    }
  };

  async execute(req) {
    return this.response(await readValuation(this.mysqlDatabase, req.input.query, this.options(req, VALUATION_PERMISSIONS)));
  }
}

export class ExportInventoryValuationHandler extends AuditedReportHandler {
  static reportCode = "INVENTORY_VALUATION_CSV";
  static handlerName = "exportInventoryValuation";
  static api = reportApi(valuationPath + "/export", "匯出已篩選的庫存估值。", VALUATION_QUERY, VALUATION_POLICY);

  options(req) { return super.options(req, VALUATION_PERMISSIONS); }

  async read(query, options) {
    const { items, totalValueHkd } = await readValuation(this.mysqlDatabase, query, options, true);
    // TOTAL counts towards both the CSV limit and the audited row count.
    items.push({ rowType: "TOTAL", valueHkd: totalValueHkd });
    return items;
  }

  render(rows) {
    return this.report(rows.map(row => [
      row.rowType, row.skuCode, row.warehouseCode, row.lotNumber, row.quantity, row.unitCostHkd, row.valueHkd
    ]), Object.keys(VALUATION_ROW), "inventory-valuation.csv", 4);
  }
}
