import { REPORT_ROW_LIMIT } from "./InventoryInquiryService.js";
import { inventoryError } from "./inventoryErrors.js";

export async function readInventoryValuation(tx, { skuCode, warehouseCode, lotNumber, page = 1, pageSize = 20 }, exportCsv = false) {
  const companyScope = !warehouseCode && !lotNumber;
  // Keep decimal precision through division; the displayed unit cost must not drive valuation.
  // A single consistent read supplies page rows, totals and the pool quantity gap.
  const [rows] = await tx.query(`
    WITH physical AS (
      SELECT b.sku_id, b.warehouse_id, b.lot_id, SUM(b.on_hand_quantity) AS quantity
        FROM inventory_stock_balances b JOIN item_skus s ON s.id = b.sku_id
       WHERE b.on_hand_quantity > 0 AND (? IS NULL OR s.sku_code = ?)
       GROUP BY b.sku_id, b.warehouse_id, b.lot_id
      UNION ALL
      SELECT t.sku_id, NULL, NULL, SUM(t.in_transit_quantity)
        FROM inventory_transfer_lines t JOIN item_skus s ON s.id = t.sku_id
       WHERE t.in_transit_quantity > 0 AND (? IS NULL OR s.sku_code = ?)
       GROUP BY t.sku_id
    ), physical_totals AS (
      SELECT sku_id, SUM(quantity) AS quantity FROM physical GROUP BY sku_id
    ), detail AS (
      SELECT b.sku_id, s.sku_code, b.warehouse_id, w.warehouse_code, b.lot_id, l.lot_number,
             CASE WHEN b.warehouse_id IS NULL THEN 'IN_TRANSIT' ELSE 'ON_HAND' END AS row_type,
             b.quantity,
             ROUND(CAST(p.value_hkd AS DECIMAL(43,24)) / NULLIF(p.costed_quantity, 0), 4) AS unit_cost,
             ROUND(b.quantity * CAST(p.value_hkd AS DECIMAL(43,24)) / NULLIF(p.costed_quantity, 0), 4) AS value_hkd,
             COALESCE(p.costed_quantity = t.quantity, FALSE) AS balanced
        FROM physical b
        JOIN item_skus s ON s.id = b.sku_id
        JOIN physical_totals t ON t.sku_id = b.sku_id
        LEFT JOIN inventory_cost_pools p ON p.sku_id = b.sku_id
        LEFT JOIN inventory_warehouses w ON w.id = b.warehouse_id
        LEFT JOIN inventory_lots l ON l.id = b.lot_id
       WHERE (? IS NULL OR w.warehouse_code = ?) AND (? IS NULL OR l.lot_number = ?)
    ), sku_totals AS (
      SELECT d.sku_id, d.sku_code, SUM(d.quantity) AS quantity,
             p.value_hkd, p.value_hkd - SUM(d.value_hkd) AS rounding_hkd
        FROM detail d JOIN inventory_cost_pools p ON p.sku_id = d.sku_id
       WHERE ?
       GROUP BY d.sku_id, d.sku_code, p.value_hkd
    ), report_rows AS (
      SELECT sku_id, sku_code, warehouse_id, warehouse_code, lot_id, lot_number,
             row_type, quantity, unit_cost, value_hkd FROM detail
      UNION ALL
      SELECT sku_id, sku_code, NULL, NULL, NULL, NULL, 'ROUNDING', NULL, NULL, rounding_hkd
        FROM sku_totals WHERE rounding_hkd <> 0
      UNION ALL
      SELECT sku_id, sku_code, NULL, NULL, NULL, NULL, 'SKU_TOTAL', quantity, NULL, value_hkd
        FROM sku_totals
    ), totals AS (
      SELECT COUNT(*) AS row_count,
             COALESCE(SUM(CASE WHEN row_type <> 'SKU_TOTAL' THEN value_hkd ELSE 0 END), 0) AS total_value_hkd
        FROM report_rows
    ), page_rows AS (
      SELECT * FROM report_rows
       ORDER BY sku_code, sku_id, FIELD(row_type, 'ON_HAND', 'IN_TRANSIT', 'ROUNDING', 'SKU_TOTAL'),
                warehouse_code, warehouse_id, lot_number, lot_id
       LIMIT ? OFFSET ?
    )
    SELECT r.row_type, r.sku_code, r.warehouse_code, r.lot_number,
           CAST(r.quantity AS CHAR) AS quantity, CAST(r.unit_cost AS CHAR) AS unit_cost_hkd,
           CAST(r.value_hkd AS CHAR) AS value_hkd, t.row_count,
           CAST(t.total_value_hkd AS CHAR) AS total_value_hkd,
           EXISTS(SELECT 1 FROM detail WHERE NOT balanced) OR
           (? AND EXISTS(
             SELECT 1 FROM inventory_cost_pools p JOIN item_skus s ON s.id = p.sku_id
               LEFT JOIN physical_totals f ON f.sku_id = p.sku_id
              WHERE p.costed_quantity > 0 AND f.sku_id IS NULL AND (? IS NULL OR s.sku_code = ?)
           )) AS pool_gap
      FROM totals t LEFT JOIN page_rows r ON TRUE
     ORDER BY r.sku_code, r.sku_id, FIELD(r.row_type, 'ON_HAND', 'IN_TRANSIT', 'ROUNDING', 'SKU_TOTAL'),
              r.warehouse_code, r.warehouse_id, r.lot_number, r.lot_id`, [
    skuCode ?? null, skuCode ?? null, skuCode ?? null, skuCode ?? null,
    warehouseCode ?? null, warehouseCode ?? null, lotNumber ?? null, lotNumber ?? null, companyScope,
    exportCsv ? REPORT_ROW_LIMIT : pageSize, exportCsv ? 0 : (page - 1) * pageSize,
    companyScope, skuCode ?? null, skuCode ?? null
  ]);
  const [summary] = rows;
  if (Number(summary.pool_gap)) throw inventoryError("INVENTORY_VALUATION_POOL_MISMATCH");
  const total = Number(summary.row_count);
  if (exportCsv && total + 1 > REPORT_ROW_LIMIT) throw inventoryError("INVENTORY_REPORT_TOO_LARGE");
  return {
    items: rows.filter(row => row.row_type !== null).map(row => ({
      rowType: row.row_type, skuCode: row.sku_code, warehouseCode: row.warehouse_code, lotNumber: row.lot_number,
      quantity: row.quantity, unitCostHkd: row.unit_cost_hkd, valueHkd: row.value_hkd
    })),
    total,
    totalValueHkd: summary.total_value_hkd
  };
}
