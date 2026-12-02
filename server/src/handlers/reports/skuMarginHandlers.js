import { stringify } from "csv-stringify/sync";
import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { readSkuMargin } from "../../modules/reports/skuMargin.js";
import { safeSalesCsvCell } from "../../modules/sales/salesCsv.js";

const path = "/api/v1/reports/sku-margin";
const empty = { type: "object", additionalProperties: false, properties: {} };
const text = { type: "string" };
const optional = { type: ["string", "null"] };
const date = { type: "string", format: "date" };
const columns = ["kind", "sku", "currency", "quantity", "revenue", "cost", "profit", "margin"];
const row = {
  type: "object",
  additionalProperties: false,
  required: columns,
  properties: {
    kind: text, sku: optional, currency: text, quantity: optional,
    revenue: text, cost: optional, profit: optional, margin: optional
  }
};
const api = {
  method: "GET", path, description: "依 SKU 查詢毛利",
  authorizationPolicies: [{ name: "hasPermission", options: { permissions: ["ar.view", "inventory.view"], match: "all" } }],
  requestSchema: {
    params: empty,
    query: {
      type: "object", required: ["dateFrom", "dateTo"], additionalProperties: false,
      properties: { dateFrom: date, dateTo: date, skuCode: { type: "string", maxLength: 190 } }
    }
  },
  responseSchema: {
    200: {
      type: "object", required: ["costStartDate", "rows"], additionalProperties: false,
      properties: { costStartDate: optional, rows: { type: "array", items: row } }
    }
  }
};

class MarginHandler extends BaseRequestHandler {
  constructor(services) {
    super(services);
    this.database = services.require("mysqldatabase");
  }

  report(req, exporting = false) {
    return readSkuMargin(this.database, req.input.query, { exporting, signal: req.requestTimeout?.signal });
  }
}
export class GetSkuMarginHandler extends MarginHandler {
  static handlerName = "getSkuMargin";
  static api = api;
  async execute(req) { return this.response(await this.report(req)); }
}
const labels = { sku: "已計毛利", unknown: "成本未知", foreign: "未計毛利", skuTotal: "SKU 合計毛利", companyTotal: "公司合計毛利" };
export class ExportSkuMarginHandler extends MarginHandler {
  static handlerName = "exportSkuMargin";
  static api = {
    ...api, path: path + "/export", description: "匯出 SKU 毛利", download: { enabled: true },
    responseSchema: { 200: { type: "object", additionalProperties: true } }
  };

  async execute(req) {
    const { costStartDate, rows } = await this.report(req, true);
    const csv = stringify([
      ["成本記錄起日（首筆成本流水，香港日期）", costStartDate ?? "尚未有成本流水"],
      ...(rows.some(row => row.kind === "unknown") ? [["成本未知", "啟用前已過帳的出貨沒有出庫成本。"]] : []),
      ["分類","SKU","幣別","開票數量","淨收入","成本","毛利","毛利率（%）"],
      ...rows.map(r => [labels[r.kind] ?? (r.currency === "HKD" ? "未分配貸項" : "未計毛利（未分配貸項）"),
        safeSalesCsvCell(r.sku), safeSalesCsvCell(r.currency), r.quantity, r.revenue, r.cost, r.profit, r.margin ?? "—"])
    ], { bom: true, record_delimiter: "windows" });
    return this.file({ buffer: Buffer.from(csv), contentType: "text/csv; charset=utf-8", fileName: "sku-margin.csv" });
  }
}
