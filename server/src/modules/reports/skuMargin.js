import { ApplicationError } from "../../framework/errors/ApplicationError.js";

const exportLimit = 5000;
const dayMs = 86400000;
const hongKongDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit"
});

// Aggregate credits independently from issue details: both can have several rows per invoice line.
function reportSql(filterSku, exporting) {
  return `WITH invoices AS (
    SELECT id, currency_code FROM ar_invoices
    WHERE status = 'CONFIRMED' AND invoice_date BETWEEN ? AND ?
  ), invoice_items AS (
    SELECT l.id, l.shipment_line_id, l.sku_code_snapshot AS sku, l.quantity, l.line_amount, i.currency_code
    FROM invoices i JOIN ar_invoice_lines l ON l.invoice_id = i.id
    ${filterSku ? "WHERE l.sku_code_snapshot = ?" : ""}
  ), credits AS (
    SELECT cl.invoice_line_id, i.currency_code, SUM(cl.amount) AS amount
    FROM invoices i JOIN ar_credit_notes n ON n.invoice_id = i.id AND n.status = 'CONFIRMED'
    JOIN ar_credit_note_lines cl ON cl.credit_note_id = n.id
    GROUP BY cl.invoice_line_id, i.currency_code
  ), issues AS (
    SELECT l.id AS line_id, d.id, e.value_delta_hkd,
      (SELECT SUM(c.value_delta_hkd) FROM shipment_reversal_details rd
       JOIN shipment_reversals r ON r.id = rd.reversal_id AND r.status = 'REVERSED'
       JOIN inventory_cost_entries c ON c.movement_id = rd.inventory_reversal_movement_id AND c.entry_kind = 'ISSUE_REVERSAL'
       WHERE rd.shipment_issue_detail_id = d.id) AS reversal_value,
      (SELECT SUM(c.value_delta_hkd) FROM customer_return_lines rl
       JOIN customer_returns r ON r.id = rl.return_id AND r.status = 'POSTED'
       JOIN inventory_cost_entries c ON c.movement_id = rl.inventory_movement_id AND c.entry_kind = 'CUSTOMER_RETURN'
       WHERE rl.shipment_issue_detail_id = d.id) AS return_value
    FROM invoice_items l JOIN shipment_issue_details d ON d.shipment_line_id = l.shipment_line_id
    LEFT JOIN inventory_cost_entries e ON e.movement_id = d.inventory_movement_id AND e.entry_kind = 'ISSUE'
  ), costs AS (
    SELECT line_id, CASE WHEN COUNT(value_delta_hkd) = COUNT(*)
      THEN SUM(-value_delta_hkd - COALESCE(reversal_value,0) - COALESCE(return_value,0)) END AS cost
    FROM issues GROUP BY line_id
  ), amounts AS (
    SELECT l.sku, l.currency_code, l.quantity, l.line_amount - COALESCE(c.amount,0) AS revenue,
      CASE WHEN l.currency_code = 'HKD' THEN k.cost END AS cost,
      CASE WHEN l.currency_code <> 'HKD' THEN 'foreign' WHEN k.cost IS NULL THEN 'unknown' ELSE 'sku' END AS kind
    FROM invoice_items l LEFT JOIN costs k ON k.line_id = l.id
    LEFT JOIN credits c ON c.invoice_line_id = l.id AND c.currency_code = l.currency_code
  ), detail AS (
    SELECT kind, sku, currency_code, SUM(quantity) AS quantity, SUM(revenue) AS revenue, SUM(cost) AS cost
    FROM amounts GROUP BY kind, sku, currency_code
    ${filterSku ? "" : `UNION ALL
      SELECT 'unallocated', NULL, currency_code, NULL, -amount, NULL FROM credits WHERE invoice_line_id IS NULL`}
  ), sku_total AS (
    SELECT 'skuTotal' AS kind, NULL AS sku, 'HKD' AS currency_code, COALESCE(SUM(quantity),0) AS quantity,
      COALESCE(SUM(revenue),0) AS revenue, COALESCE(SUM(cost),0) AS cost FROM detail WHERE kind = 'sku'
  ), combined AS (
    SELECT * FROM detail UNION ALL SELECT * FROM sku_total
    ${filterSku ? "" : `UNION ALL SELECT 'companyTotal', NULL, 'HKD', quantity,
      revenue + COALESCE((SELECT SUM(revenue) FROM detail WHERE kind = 'unallocated' AND currency_code = 'HKD'),0),
      cost FROM sku_total`}
  )
  SELECT kind, sku, currency_code AS currency, CAST(quantity AS CHAR) AS quantity,
    CAST(revenue AS DECIMAL(50,4)) AS revenue, CAST(cost AS DECIMAL(50,4)) AS cost,
    CAST(revenue-cost AS DECIMAL(50,4)) AS profit,
    CAST(CAST(100*(revenue-cost) AS DECIMAL(65,26)) / NULLIF(revenue,0) AS DECIMAL(55,2)) AS margin
  FROM combined ORDER BY FIELD(kind,'sku','unknown','foreign','unallocated','skuTotal','companyTotal'), currency_code, sku
  ${exporting ? "LIMIT ?" : ""}`;
}

export async function readSkuMargin(database, { dateFrom, dateTo, skuCode }, { exporting = false, signal } = {}) {
  const span = (Date.parse(dateTo) - Date.parse(dateFrom)) / dayMs;
  if (!Number.isInteger(span) || span < 0 || span >= 366) {
    throw new ApplicationError("發票期間須為 1 至 366 天", { code: "REPORT_DATE_RANGE_INVALID", statusCode: 400 });
  }
  const sku = skuCode?.trim();
  const params = [dateFrom, dateTo];
  if (sku) params.push(sku);
  // The limit applies to detail records. Each report also returns its summary rows.
  const maximumRows = exportLimit + (sku ? 1 : 2);
  if (exporting) params.push(maximumRows + 1);
  return database.withTransaction(async tx => {
    const [[{ firstPosting }]] = await tx.query("SELECT MIN(posted_at) AS firstPosting FROM inventory_cost_entries");
    const [rows] = await tx.query(reportSql(Boolean(sku), exporting), params);
    if (exporting && rows.length > maximumRows) {
      throw new ApplicationError("匯出超過 5,000 列，請縮短期間或指定 SKU。", { code: "REPORT_EXPORT_LIMIT", statusCode: 422 });
    }
    return { costStartDate: firstPosting === null ? null : hongKongDate.format(Number(firstPosting)), rows };
  }, { signal });
}
