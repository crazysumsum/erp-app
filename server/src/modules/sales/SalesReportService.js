import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { SalesAuditService } from "./SalesAuditService.js";
import { requireSalesActor } from "./salesAuthorization.js";
import { salesError } from "./salesErrors.js";
import { salesDate } from "./salesValidation.js";

const exportLimit = 5000;
const orderColumns = `
  CAST(l.id AS CHAR) AS id, CAST(o.id AS CHAR) AS orderId, o.sales_order_number AS orderNumber,
  DATE_FORMAT(o.order_date, '%Y-%m-%d') AS orderDate, o.status,
  o.customer_code_snapshot AS customerCode, o.customer_name_snapshot AS customerName,
  o.warehouse_code_snapshot AS warehouseCode, o.currency_code AS currencyCode,
  l.sku_code_snapshot AS skuCode, l.sku_name_snapshot AS skuName, l.uom_code_snapshot AS salesUomCode,
  CAST(l.ordered_quantity AS CHAR) AS quantity, CAST(l.unit_selling_price AS CHAR) AS unitSellingPrice,
  CAST(l.line_amount AS CHAR) AS lineAmount,
  CAST(l.fulfilled_base_quantity AS CHAR) AS fulfilledBaseQuantity,
  CAST(l.cancelled_base_quantity AS CHAR) AS cancelledBaseQuantity`;

function reportSelection({ dateFrom, dateTo, customerCode, skuCode }) {
  salesDate(dateFrom, "dateFrom");
  salesDate(dateTo, "dateTo");
  if (dateTo < dateFrom) throw salesError("SALES_DATE_INVALID", { field: "dateTo" });
  const clauses = [
    "o.order_date BETWEEN ? AND ?",
    "o.status IN ('CONFIRMED', 'PARTIALLY_FULFILLED', 'COMPLETED', 'CLOSED')"
  ];
  const values = [dateFrom, dateTo];
  if (customerCode?.trim()) {
    clauses.push("o.customer_code_snapshot = ?");
    values.push(customerCode.trim());
  }
  if (skuCode?.trim()) {
    clauses.push("l.sku_code_snapshot = ?");
    values.push(skuCode.trim());
  }
  return {
    from: `FROM sales_orders o JOIN sales_order_lines l ON l.sales_order_id = o.id WHERE ${clauses.join(" AND ")}`,
    values
  };
}

export class SalesReportService {
  constructor({ database, time, logger }) {
    this.time = time;
    this.logger = logger;
    this.audit = new SalesAuditService();
    this.database = database;
  }

  list({ claims, query, signal }) {
    const { page = 1, pageSize = 20 } = query;
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) throw salesError("SALES_INPUT_INVALID", { field: "page" });
    return this.database.withTransaction(async tx => {
      await requireSalesActor(tx, claims, "sales.view");
      const { from, values } = reportSelection(query);
      const [[{ total }]] = await tx.query(`SELECT COUNT(*) AS total ${from}`, values);
      const items = await this.#rows(tx, from, values, pageSize, offset);
      return { items, total: Number(total) };
    }, { signal });
  }

  async exportCsv({ claims, query, signal, trace }, render) {
    let actor, rows, buffer;
    try {
      rows = await this.database.withTransaction(async tx => {
        const authorized = await requireSalesActor(tx, claims, "sales.view");
        const { from, values } = reportSelection(query);
        actor = authorized;
        const items = await this.#rows(tx, from, values, exportLimit + 1, 0);
        if (items.length > exportLimit) {
          throw new ApplicationError("Sales report export limit exceeded", {
            code: "SALES_REPORT_EXPORT_LIMIT_EXCEEDED",
            statusCode: 422,
            publicMessage: "匯出超過 5,000 筆明細，請縮短日期範圍或加上篩選條件。"
          });
        }
        return items;
      }, { signal });
      buffer = render(rows);
    } catch (error) {
      if (actor) {
        const resultCode = rows ? "RENDER_FAILED"
          : error.code === "SALES_REPORT_EXPORT_LIMIT_EXCEEDED" ? "REPORT_TOO_LARGE" : "QUERY_FAILED";
        await this.#auditExport({ actor, query, trace, resultCode, rowCount: null });
      }
      throw error;
    }
    // A failed or uncertain audit commit must never trigger a second, contradictory audit.
    await this.#auditExport({ actor, query, trace, resultCode: "EXPORT", rowCount: rows.length });
    return buffer;
  }

  async #auditExport(record) {
    try {
      // An omitted signal inherits HTTP cancellation. Let only DB timeouts bound this audit commit.
      await this.database.withTransaction(tx => this.audit.recordReportExport(tx, {
        ...record, nowMs: this.time.nowMs()
      }), { signal: new AbortController().signal });
    } catch (error) {
      const event = error.code === "DATABASE_TRANSACTION_INDETERMINATE"
        ? "sales.report.audit_commit_indeterminate" : "sales.report.audit_failed";
      try {
        await this.logger.error(event, "Sales report audit unavailable", { requestId: record.trace.requestId });
      } catch { /* Logging failure must not replace the report error or release a file. */ }
      if (record.resultCode === "EXPORT") {
        throw new ApplicationError("Sales report audit unavailable", {
          code: "SERVICE_UNAVAILABLE", statusCode: 503, publicMessage: "暫時無法匯出銷售報表。"
        });
      }
    }
  }

  async #rows(tx, from, values, limit, offset) {
    const [rows] = await tx.query(
      `SELECT ${orderColumns} ${from} ORDER BY o.order_date DESC, o.id DESC, l.line_no ASC LIMIT ? OFFSET ?`,
      [...values, limit, offset]
    );
    return rows;
  }
}
