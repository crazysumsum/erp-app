import { ApplicationError } from "../../framework/errors/ApplicationError.js";

const exportLimit = 5000;
const dayMs = 86400000;
const hongKongDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit"
});

// Keep document and ledger events separate so multiple credits and movements never multiply each other.
function reportSql(filterSku, exporting) {
  return `WITH period AS (
    SELECT CAST(? AS DATE) AS first_day, CAST(? AS DATE) AS last_day, ? AS start_ms, ? AS end_ms
  ), invoice_items AS (
    SELECT l.id, l.invoice_id, l.shipment_line_id, l.sku_code_snapshot AS sku, l.quantity, l.line_amount,
      i.currency_code, i.invoice_date
    FROM ar_invoices i JOIN ar_invoice_lines l ON l.invoice_id = i.id
    WHERE i.status = 'CONFIRMED' ${filterSku ? "AND l.sku_code_snapshot = ?" : ""}
  ), credits AS (
    SELECT n.invoice_id, cl.invoice_line_id, i.currency_code, cl.amount
    FROM ar_credit_notes n JOIN ar_invoices i ON i.id = n.invoice_id AND i.status = 'CONFIRMED'
    JOIN ar_credit_note_lines cl ON cl.credit_note_id = n.id CROSS JOIN period p
    WHERE n.status = 'CONFIRMED' AND n.credit_date BETWEEN p.first_day AND p.last_day
  ), issues AS (
    SELECT l.id AS line_id, l.invoice_date, d.id AS detail_id, e.posted_at, e.value_delta_hkd
    FROM invoice_items l JOIN shipment_issue_details d ON d.shipment_line_id = l.shipment_line_id
    LEFT JOIN inventory_cost_entries e ON e.movement_id = d.inventory_movement_id AND e.entry_kind = 'ISSUE'
    WHERE l.currency_code = 'HKD'
  ), movements AS (
    SELECT line_id, invoice_date, posted_at, value_delta_hkd FROM issues
    UNION ALL
    SELECT d.line_id, d.invoice_date, e.posted_at, e.value_delta_hkd
    FROM issues d JOIN customer_return_lines rl ON rl.shipment_issue_detail_id = d.detail_id
    JOIN customer_returns r ON r.id = rl.return_id AND r.status = 'POSTED'
    JOIN inventory_cost_entries e ON e.movement_id = rl.inventory_movement_id AND e.entry_kind = 'CUSTOMER_RETURN'
    UNION ALL
    SELECT d.line_id, d.invoice_date, e.posted_at, e.value_delta_hkd
    FROM issues d JOIN shipment_reversal_details rd ON rd.shipment_issue_detail_id = d.detail_id
    JOIN shipment_reversals r ON r.id = rd.reversal_id AND r.status = 'REVERSED'
    JOIN inventory_cost_entries e ON e.movement_id = rd.inventory_reversal_movement_id AND e.entry_kind = 'ISSUE_REVERSAL'
  ), events AS (
    SELECT l.id AS line_id, l.quantity, l.line_amount AS revenue, NULL AS cost
    FROM invoice_items l CROSS JOIN period p WHERE l.invoice_date BETWEEN p.first_day AND p.last_day
    UNION ALL
    SELECT l.id, 0, -c.amount, NULL FROM credits c JOIN invoice_items l ON l.id = c.invoice_line_id AND l.invoice_id = c.invoice_id
    UNION ALL
    SELECT m.line_id, 0, 0, -m.value_delta_hkd FROM movements m CROSS JOIN period p
    -- Recognize at the later of invoice date and Hong Kong posting date.
    WHERE m.invoice_date <= p.last_day AND m.posted_at < p.end_ms
      AND (m.invoice_date >= p.first_day OR m.posted_at >= p.start_ms)
  ), known_lines AS (
    SELECT d.line_id FROM (SELECT DISTINCT line_id FROM events) active
    JOIN issues d ON d.line_id = active.line_id
    GROUP BY d.line_id HAVING COUNT(d.value_delta_hkd) = COUNT(*)
  ), amounts AS (
    SELECT l.sku, l.currency_code, e.quantity, e.revenue, CASE WHEN k.line_id IS NOT NULL THEN COALESCE(e.cost,0) END AS cost,
      CASE WHEN l.currency_code <> 'HKD' THEN 'foreign' WHEN k.line_id IS NULL THEN 'unknown' ELSE 'sku' END AS kind
    FROM events e JOIN invoice_items l ON l.id = e.line_id LEFT JOIN known_lines k ON k.line_id = l.id
    WHERE e.cost IS NULL OR k.line_id IS NOT NULL
  ), detail AS (
    SELECT kind, sku, currency_code, SUM(quantity) AS quantity, SUM(revenue) AS revenue, SUM(cost) AS cost
    FROM amounts GROUP BY kind, sku, currency_code
    ${filterSku ? "" : `UNION ALL
      SELECT 'unallocated', NULL, currency_code, NULL, -SUM(amount), NULL
      FROM credits WHERE invoice_line_id IS NULL GROUP BY currency_code`}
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
    CASE WHEN revenue > 0 THEN CAST(CAST(100*(revenue-cost) AS DECIMAL(65,26)) / revenue AS DECIMAL(55,2)) END AS margin
  FROM combined ORDER BY FIELD(kind,'sku','unknown','foreign','unallocated','skuTotal','companyTotal'), currency_code, sku
  ${exporting ? "LIMIT ?" : ""}`;
}

export async function readSkuMargin(database, { dateFrom, dateTo, skuCode }, { exporting = false, signal } = {}) {
  const span = (Date.parse(dateTo) - Date.parse(dateFrom)) / dayMs;
  if (!Number.isInteger(span) || span < 0 || span >= 366) {
    throw new ApplicationError("期間須為 1 至 366 天", { code: "REPORT_DATE_RANGE_INVALID", statusCode: 400 });
  }
  const sku = skuCode?.trim();
  const params = [dateFrom, dateTo, Date.parse(dateFrom + "T00:00:00+08:00"), Date.parse(dateTo + "T00:00:00+08:00") + dayMs];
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
