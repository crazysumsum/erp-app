import { permissionStaleError } from "../authorization/adminGuard.js";
import { assertActorFresh } from "../authorization/directoryLookups.js";
import { ItemLookupService } from "../item/ItemLookupService.js";
import { purchasingError } from "./purchasingErrors.js";
import { localDate, onlyFields, positiveId } from "./purchasingValidation.js";
import { guardSpreadsheetCell } from "../supplier/import/supplierCsvSchema.js";
import { stringify } from "csv-stringify/sync";

const STATUSES = ["DRAFT", "CONFIRMED", "PARTIALLY_REVERSED", "REVERSED", "CANCELLED"];
const date = (column) => `DATE_FORMAT(${column}, '%Y-%m-%d') AS ${column}`;
const HEADER = `gr.id, gr.gr_number, gr.status, gr.version, gr.purchase_order_id, po.po_number, gr.supplier_id, gr.supplier_code_snapshot,
  gr.supplier_name_snapshot, DATE_FORMAT(gr.business_receipt_date, '%Y-%m-%d') AS business_receipt_date, gr.supplier_delivery_note, gr.notes, gr.supplier_status_at_confirm,
  gr.supplier_exception_reason, gr.total_received_base_quantity, gr.has_over_receipt, gr.has_expiry_override, gr.has_sku_exception,
  gr.created_by_label, gr.updated_by_label, gr.created_at, gr.updated_at, gr.confirmed_at, gr.cancelled_at, gr.cancel_reason`;
const FROM = "FROM goods_receipts gr JOIN purchase_orders po ON po.id = gr.purchase_order_id";

const flag = (value) => Number(value) === 1;
const stamp = (value) => (value === null ? null : Number(value));
function header(row) {
  return { id: Number(row.id), number: row.gr_number, status: row.status, version: Number(row.version), purchaseOrderId: Number(row.purchase_order_id),
    purchaseOrderNumber: row.po_number, supplierId: Number(row.supplier_id), supplierCode: row.supplier_code_snapshot, supplierName: row.supplier_name_snapshot,
    businessReceiptDate: row.business_receipt_date, supplierDeliveryNote: row.supplier_delivery_note, totalReceivedBaseQuantity: String(row.total_received_base_quantity),
    hasOverReceipt: flag(row.has_over_receipt), hasExpiryOverride: flag(row.has_expiry_override), hasSkuException: flag(row.has_sku_exception),
    updatedAt: Number(row.updated_at), confirmedAt: stamp(row.confirmed_at) };
}

const EXPORT_COLUMNS = ["goodsReceiptNumber", "businessReceiptDate", "purchaseOrderNumber", "supplierCode", "supplierName", "status", "currencyCode",
  "hasOverReceipt", "hasExpiryOverride", "detailNumber", "skuCode", "warehouseCode", "receivedQuantity", "inputUomCode", "purchaseUomCode",
  "receivedBaseQuantity", "baseUomCode", "reversedBaseQuantity"];
const MAX_EXPORT_ROWS = 50_000;
const invalid = field => purchasingError("PURCHASING_INPUT_INVALID", { field });

function queryId(value, field) {
  if (typeof value === "string" && (field === "purchaseOrderId" || field === "supplierId")) value = value.trim();
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/u.test(value))) throw invalid(field);
  return positiveId(Number(value), field);
}

// 清單和匯出共用單頭篩選。明細條件必須落在同一筆，但匯出保留該單所有明細。
function receiptQuery(query) {
  const filters = {}, where = [], values = [], details = [], detailValues = [];
  const add = (field, sql, value) => {
    filters[field] = value;
    where.push(sql);
    values.push(value);
  };
  onlyFields(query, ["status", "purchaseOrderId", "supplierId", "grNumber", "purchaseOrderNumber", "supplierCode", "skuCode", "warehouseCode",
    "businessReceiptDateFrom", "businessReceiptDateTo", "hasOverReceipt", "hasExpiryOverride"], "query");
  if (query.status !== undefined) {
    const statuses = [query.status].flat();
    if (!statuses.length || statuses.length > STATUSES.length || new Set(statuses).size !== statuses.length ||
        statuses.some(status => !STATUSES.includes(status))) throw invalid("status");
    filters.status = query.status;
    where.push(`gr.status IN (${statuses.map(() => "?").join(", ")})`);
    values.push(...statuses);
  }
  if (query.purchaseOrderId !== undefined) add("purchaseOrderId", "gr.purchase_order_id = ?", queryId(query.purchaseOrderId, "purchaseOrderId"));
  if (query.supplierId !== undefined) add("supplierId", "gr.supplier_id = ?", queryId(query.supplierId, "supplierId"));
  for (const [key, column, limit] of [["grNumber", "gr.gr_number", 20], ["purchaseOrderNumber", "po.po_number", 20],
    ["supplierCode", "gr.supplier_code_snapshot", 64], ["skuCode", "d.sku_code_snapshot", 190], ["warehouseCode", "d.warehouse_code_snapshot", 50]]) {
    if (query[key] === undefined) continue;
    if (typeof query[key] !== "string") throw invalid(key);
    // 兩個單號欄位是 ascii_bin，須在 MySQL 轉碼前拒絕不適用的字元。
    if ((key === "grNumber" || key === "purchaseOrderNumber") && /[^\x20-\x7e]/u.test(query[key])) throw invalid(key);
    const code = query[key].trim();
    if (!code || [...code].length > limit || /\p{Cc}/u.test(code)) throw invalid(key);
    if (key === "skuCode" || key === "warehouseCode") {
      filters[key] = code;
      details.push(`${column} = ?`);
      detailValues.push(code);
    } else add(key, `${column} = ?`, code);
  }
  if (details.length) {
    where.push(`EXISTS (SELECT 1 FROM goods_receipt_details d WHERE d.goods_receipt_id = gr.id AND ${details.join(" AND ")})`);
    values.push(...detailValues);
  }
  for (const [field, operator] of [["businessReceiptDateFrom", ">="], ["businessReceiptDateTo", "<="]]) {
    if (query[field] !== undefined) add(field, `gr.business_receipt_date ${operator} ?`, localDate(query[field], field));
  }
  if (filters.businessReceiptDateFrom > filters.businessReceiptDateTo) throw invalid("businessReceiptDate");
  for (const [field, column] of [["hasOverReceipt", "has_over_receipt"], ["hasExpiryOverride", "has_expiry_override"]]) {
    const value = query[field];
    if (value === undefined) continue;
    if (!["true", "false", true, false].includes(value)) throw invalid(field);
    add(field, `gr.${column} = ?`, value === true || value === "true");
  }
  return { filters, clause: where.length ? ` WHERE ${where.join(" AND ")}` : "", values };
}

export class GoodsReceiptInquiryService {
  constructor({ database, logger, time, audit }) {
    if (!database || !logger || !time) throw new TypeError("GoodsReceiptInquiryService requires database, logger and time");
    this.database = database;
    this.logger = logger;
    this.time = time;
    this.audit = audit;
  }

  list({ claims, query = {} }) {
    const { page: pageInput = 1, pageSize: sizeInput = 20, ...input } = query;
    const page = queryId(pageInput, "page"), pageSize = queryId(sizeInput, "pageSize");
    if (pageSize > 100) throw invalid("pageSize");
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) throw invalid("page");
    const { clause, values } = receiptQuery(input);
    return this.database.withTransaction(async (tx) => {
      await this.#actor(tx, claims);
      const [[{ total }]] = await tx.query(`SELECT COUNT(*) AS total ${FROM}${clause}`, values);
      const [rows] = await tx.query(`SELECT ${HEADER}, po.currency_code ${FROM}${clause} ORDER BY gr.id DESC LIMIT ? OFFSET ?`, [...values, pageSize, offset]);
      return { items: rows.map(row => ({ ...header(row), currencyCode: row.currency_code })), total: Number(total), page, pageSize };
    });
  }

  async exportGoodsReceiptsCsv({ claims, query = {}, context = {} }) {
    const { filters, clause, values } = receiptQuery(query);
    return this.database.withTransaction(async (tx) => {
      const actor = await this.#actor(tx, claims);
      const [rows] = await tx.query(`SELECT gr.gr_number, DATE_FORMAT(gr.business_receipt_date, '%Y-%m-%d') AS receipt_date,
        po.po_number, gr.supplier_code_snapshot, gr.supplier_name_snapshot, gr.status, po.currency_code, gr.has_over_receipt, gr.has_expiry_override,
        line.detail_number, line.sku_code_snapshot, line.warehouse_code_snapshot, line.received_quantity, line.input_uom_code_snapshot,
        pol.purchase_uom_code_snapshot, line.received_base_quantity, pol.base_uom_code_snapshot, line.reversed_base_quantity
        ${FROM} LEFT JOIN goods_receipt_details line ON line.goods_receipt_id = gr.id
        LEFT JOIN purchase_order_lines pol ON pol.id = line.purchase_order_line_id${clause}
        ORDER BY gr.id DESC, line.detail_number LIMIT ?`, [...values, MAX_EXPORT_ROWS + 1]);
      if (rows.length > MAX_EXPORT_ROWS) throw purchasingError("GOODS_RECEIPT_EXPORT_TOO_LARGE");
      const records = rows.map(row => [row.gr_number, row.receipt_date, row.po_number, row.supplier_code_snapshot, row.supplier_name_snapshot,
        row.status, row.currency_code, flag(row.has_over_receipt), flag(row.has_expiry_override), row.detail_number, row.sku_code_snapshot,
        row.warehouse_code_snapshot, row.received_quantity, row.input_uom_code_snapshot, row.purchase_uom_code_snapshot, row.received_base_quantity,
        row.base_uom_code_snapshot, row.reversed_base_quantity].map(guardSpreadsheetCell));
      const csv = stringify([EXPORT_COLUMNS, ...records], { bom: true, record_delimiter: "windows" });
      await this.audit.record(tx, {
        ...context, actor, action: "purchasing.exported", targetLabel: "goods-receipts", detail: { rowCount: rows.length, filters },
        before: null, after: { rowCount: rows.length }, nowMs: this.time.nowMs()
      });
      return csv;
    });
  }

  get({ claims, id }) {
    positiveId(id, "id");
    return this.database.withTransaction(async (tx) => {
      const { permissions } = await this.#actor(tx, claims);
      const [[row]] = await tx.query(`SELECT ${HEADER}, gr.total_reversed_base_quantity,
        (SELECT a.actor_label FROM purchasing_audit_logs a
          WHERE a.goods_receipt_id = gr.id AND a.occurred_at = gr.confirmed_at AND a.action = 'goods_receipt.confirmed' AND a.outcome = 'SUCCEEDED'
          ORDER BY a.id LIMIT 1) AS confirmed_by_label
        ${FROM} WHERE gr.id = ?`, [id]);
      if (!row) throw purchasingError("GOODS_RECEIPT_NOT_FOUND");
      const [lines] = await tx.query(`SELECT id, purchase_order_line_id, line_number, sku_id, sku_code_snapshot, sku_name_snapshot, received_base_quantity,
        over_received_base_quantity, over_receipt_reason, sku_exception_reason, sku_warning_codes FROM goods_receipt_lines WHERE goods_receipt_id = ? ORDER BY line_number`, [id]);
      const [details] = await tx.query(`SELECT id, goods_receipt_line_id, detail_number, input_uom_id, input_uom_code_snapshot, received_quantity,
        received_base_quantity, warehouse_id, bin_id, warehouse_code_snapshot, bin_code_snapshot, lot_number, ${date("expiry_date")}, ${date("manufacture_date")},
        stock_status, expiry_override_reason, minimum_life_days_applied, actual_remaining_life_days, inventory_movement_id, reversed_base_quantity
        FROM goods_receipt_details WHERE goods_receipt_id = ? ORDER BY detail_number`, [id]);
      const [reversals] = await tx.query(`SELECT id, reversal_reference, reason, confirmed_at, confirmed_by_label, total_reversed_base_quantity
        FROM goods_receipt_reversals WHERE goods_receipt_id = ? ORDER BY reversal_sequence DESC`, [id]);
      const expiryPreview = row.status === "DRAFT" ? await this.#draftExpiryPreview(tx, row.purchase_order_id) : null;
      const writable = row.status === "DRAFT" && ["purchasing.view", "receiving.operation"].every((name) => permissions.includes(name));
      const reversible = ["CONFIRMED", "PARTIALLY_REVERSED"].includes(row.status) && permissions.includes("inventory.adjust");
      return { ...header(row), notes: row.notes, supplierStatusAtConfirm: row.supplier_status_at_confirm, supplierExceptionReason: row.supplier_exception_reason,
        createdByLabel: row.created_by_label, updatedByLabel: row.updated_by_label, createdAt: Number(row.created_at), cancelledAt: stamp(row.cancelled_at),
        confirmedByLabel: row.confirmed_by_label, cancelReason: row.cancel_reason, totalReversedBaseQuantity: String(row.total_reversed_base_quantity),
        expiryPreview, allowedActions: writable ? ["update", "cancel", "confirm"] : reversible ? ["reverse"] : [],
        reversals: reversals.map(reversal => ({ id: Number(reversal.id), number: reversal.reversal_reference, reason: reversal.reason,
          confirmedAt: Number(reversal.confirmed_at), confirmedByLabel: reversal.confirmed_by_label,
          totalReversedBaseQuantity: String(reversal.total_reversed_base_quantity) })),
        lines: lines.map((line) => ({ id: Number(line.id), purchaseOrderLineId: Number(line.purchase_order_line_id), lineNumber: Number(line.line_number),
          skuId: Number(line.sku_id), skuCode: line.sku_code_snapshot, skuName: line.sku_name_snapshot, receivedBaseQuantity: String(line.received_base_quantity),
          overReceivedBaseQuantity: String(line.over_received_base_quantity), overReceiptReason: line.over_receipt_reason, skuExceptionReason: line.sku_exception_reason,
          skuWarningCodes: line.sku_warning_codes === null ? [] : typeof line.sku_warning_codes === "string" ? JSON.parse(line.sku_warning_codes) : line.sku_warning_codes,
          details: details.filter((detail) => Number(detail.goods_receipt_line_id) === Number(line.id)).map((detail) => ({ id: Number(detail.id),
            detailNumber: Number(detail.detail_number), inputUomId: Number(detail.input_uom_id), inputUomCode: detail.input_uom_code_snapshot,
            receivedQuantity: detail.received_quantity, receivedBaseQuantity: String(detail.received_base_quantity), warehouseId: Number(detail.warehouse_id),
            binId: Number(detail.bin_id), warehouseCode: detail.warehouse_code_snapshot, binCode: detail.bin_code_snapshot, lotNumber: detail.lot_number,
            expiryDate: detail.expiry_date, manufactureDate: detail.manufacture_date, stockStatus: detail.stock_status,
            expiryOverrideReason: detail.expiry_override_reason, minimumLifeDaysApplied: stamp(detail.minimum_life_days_applied),
            actualRemainingLifeDays: stamp(detail.actual_remaining_life_days), inventoryMovementId: stamp(detail.inventory_movement_id),
            reversedBaseQuantity: String(detail.reversed_base_quantity) })) })) };
    });
  }

  async #draftExpiryPreview(tx, purchaseOrderId) {
    const [lines] = await tx.query(`SELECT id, sku_id, minimum_receipt_life_days_snapshot
      FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY line_number`, [purchaseOrderId]);
    const nowMs = this.time.nowMs();
    const items = new ItemLookupService({ database: tx, logger: this.logger, time: this.time });
    const skus = await items.findManyByIds(lines.map((line) => Number(line.sku_id)), { atMs: nowMs, includeInactive: true });
    return {
      date: this.time.fileDate(this.time.at(nowMs)),
      lines: lines.flatMap((line) => {
        const snapshot = stamp(line.minimum_receipt_life_days_snapshot);
        const current = skus.get(Number(line.sku_id))?.minimumReceiptLifeDays ?? null;
        if (snapshot === null && current === null) return [];
        return [{ purchaseOrderLineId: Number(line.id), minimumLifeDays: Math.max(snapshot ?? 0, current ?? 0) }];
      })
    };
  }

  async #actor(tx, claims) {
    const fresh = await assertActorFresh(tx, { actorId: Number(claims?.sub), claimedRoles: claims?.roles, claimedPermissions: claims?.permissions });
    if (!fresh.permissions.includes("purchasing.view")) throw permissionStaleError();
    return fresh;
  }
}
