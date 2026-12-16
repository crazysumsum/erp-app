// Daily check card A. Only the operations CLI uses these two scans.
const report = `SELECT /*+ MAX_EXECUTION_TIME(30000) */ check_name, sales_order_id, shipment_id,
    line_id, movement_id, expected_qty, observed_qty, COUNT(*) OVER () AS batch_total
  FROM diffs ORDER BY check_name, sales_order_id, shipment_id, line_id, movement_id LIMIT 100`;

export const shipmentScan = {
  page: `SELECT /*+ MAX_EXECUTION_TIME(30000) */ CAST(id AS CHAR) AS document_id
         FROM shipments
         WHERE status IN ('SHIPPED','REVERSING','REVERSED')
           AND last_business_updated_at >= ? AND last_business_updated_at < ?
           AND id > CAST(? AS UNSIGNED)
         ORDER BY id LIMIT ?`,
  differences: placeholders => `WITH scope AS (
  SELECT s.id,s.sales_order_id,s.warehouse_id,s.status,s.shipped_at,s.reversed_at,
         s.confirmation_event_id,s.reversal_event_id,s.line_count
  FROM shipments s WHERE s.id IN (${placeholders})
), scoped_lines AS (
  SELECT s.id AS shipment_id,l.id AS line_id,l.sku_id,
         l.shipped_base_quantity,l.reversed_base_quantity
  FROM scope s STRAIGHT_JOIN shipment_lines l FORCE INDEX (uq_shipment_line_no) ON l.shipment_id=s.id
), issues AS (
  SELECT DISTINCT l.shipment_id,l.line_id,l.sku_id,i.id AS detail_id,i.inventory_operation_id,i.inventory_movement_id,
         i.inventory_reservation_id,i.inventory_allocation_id,i.bin_id,i.lot_id,
         i.warehouse_id,i.stock_status_snapshot,i.issued_base_quantity,i.reversal_movement_id,
         a.claim_id
  FROM scoped_lines l STRAIGHT_JOIN shipment_issue_details i FORCE INDEX (idx_shipment_issue_parent)
    ON i.shipment_line_id=l.line_id
  LEFT JOIN fulfillment_allocations a ON a.id=i.fulfillment_allocation_id
), diffs AS (
  SELECT 'SHIPMENT_HEADER' AS check_name,s.sales_order_id,s.id AS shipment_id,
         NULL AS line_id,NULL AS movement_id,NULL AS expected_qty,NULL AS observed_qty
  FROM scope s LEFT JOIN shipment_reversals r FORCE INDEX (uq_shipment_reversal_event) ON r.event_id=s.reversal_event_id
  WHERE s.shipped_at IS NULL OR s.confirmation_event_id IS NULL
     OR s.line_count<>(SELECT COUNT(*) FROM scoped_lines l WHERE l.shipment_id=s.id)
     OR (s.status='REVERSED' AND (s.reversed_at IS NULL OR r.id IS NULL
                                  OR r.shipment_id<>s.id OR r.status<>'REVERSED'))
  UNION ALL
  SELECT 'ISSUE_QUANTITY',s.sales_order_id,l.shipment_id,l.line_id,NULL,l.shipped_base_quantity,
         COALESCE(SUM(i.issued_base_quantity),0)
  FROM scoped_lines l JOIN scope s ON s.id=l.shipment_id
  LEFT JOIN issues i ON i.line_id=l.line_id
  GROUP BY s.sales_order_id,l.shipment_id,l.line_id,l.shipped_base_quantity
  HAVING l.shipped_base_quantity<>COALESCE(SUM(i.issued_base_quantity),0)
  UNION ALL
  SELECT 'ISSUE_SOURCE',s.sales_order_id,s.id,i.line_id,i.inventory_movement_id,i.issued_base_quantity,m.quantity
  FROM issues i JOIN scope s ON s.id=i.shipment_id
  LEFT JOIN inventory_movements m FORCE INDEX (PRIMARY) ON m.id=i.inventory_movement_id
  LEFT JOIN inventory_operation_requests o ON o.id=m.operation_request_id
  WHERE m.id IS NULL OR o.id IS NULL OR i.claim_id IS NULL
     OR NOT (m.movement_type='ISSUE' AND m.direction='OUT' AND m.quantity=i.issued_base_quantity
         AND m.sku_id=i.sku_id AND m.warehouse_id=i.warehouse_id AND s.warehouse_id=i.warehouse_id
         AND m.bin_id=i.bin_id AND m.lot_id<=>i.lot_id AND m.stock_status=i.stock_status_snapshot
         AND m.reservation_id<=>i.inventory_reservation_id AND m.allocation_id<=>i.inventory_allocation_id
         AND o.id=i.inventory_operation_id AND o.source_module='FULFILLMENT'
         AND o.source_document_type='SHIPMENT' AND o.source_document_id=CAST(s.id AS CHAR)
         AND o.source_event_id<=>s.confirmation_event_id AND o.source_line_id<=>CAST(i.claim_id AS CHAR)
         AND o.command_type='ISSUE_POST' AND o.result_type<=>'FULFILLMENT_ISSUE_MEMBER'
         AND o.completed_at IS NOT NULL)
  UNION ALL
  SELECT 'REVERSE_QUANTITY',s.sales_order_id,s.id,l.line_id,NULL,
         IF(s.status='REVERSED',l.shipped_base_quantity,0),l.reversed_base_quantity
  FROM scoped_lines l JOIN scope s ON s.id=l.shipment_id
  WHERE l.reversed_base_quantity<>IF(s.status='REVERSED',l.shipped_base_quantity,0)
  UNION ALL
  SELECT 'REVERSE_SOURCE',s.sales_order_id,s.id,i.line_id,d.inventory_reversal_movement_id,i.issued_base_quantity,m.quantity
  FROM issues i JOIN scope s ON s.id=i.shipment_id
  LEFT JOIN shipment_reversals r FORCE INDEX (uq_shipment_reversal_event) ON r.event_id=s.reversal_event_id
  LEFT JOIN shipment_reversal_details d FORCE INDEX (uq_reversal_detail_issue) ON d.shipment_issue_detail_id=i.detail_id
  LEFT JOIN inventory_movements m FORCE INDEX (PRIMARY) ON m.id=d.inventory_reversal_movement_id
  LEFT JOIN inventory_operation_requests o ON o.id=m.operation_request_id
  WHERE (s.status<>'REVERSED' AND (d.id IS NOT NULL OR i.reversal_movement_id IS NOT NULL))
     OR (s.status='REVERSED' AND (r.id IS NULL OR d.id IS NULL OR m.id IS NULL OR o.id IS NULL OR i.claim_id IS NULL
         OR NOT (d.reversal_id=r.id AND d.shipment_id=s.id AND m.id<=>i.reversal_movement_id
             AND m.reversal_of_movement_id<=>i.inventory_movement_id AND m.quantity=i.issued_base_quantity
             AND m.quantity=d.reversed_base_quantity AND m.movement_type='REVERSAL' AND m.direction='IN'
             AND m.sku_id=i.sku_id AND m.warehouse_id=i.warehouse_id AND m.bin_id=i.bin_id
             AND m.lot_id<=>i.lot_id AND m.stock_status=i.stock_status_snapshot
             AND m.reservation_id<=>i.inventory_reservation_id AND m.allocation_id<=>i.inventory_allocation_id
             AND o.id=d.inventory_reversal_operation_id AND o.source_module='FULFILLMENT'
             AND o.source_document_type='SHIPMENT' AND o.source_document_id=CAST(s.id AS CHAR)
             AND o.source_event_id<=>s.reversal_event_id AND o.source_line_id<=>CAST(i.claim_id AS CHAR)
             AND o.command_type='FULFILLMENT_REVERSE_ISSUE' AND o.result_type<=>'FULFILLMENT_REVERSE_MEMBER'
             AND o.completed_at IS NOT NULL)))
)
${report}`
};

export const movementScan = {
  page: `SELECT /*+ MAX_EXECUTION_TIME(30000) */ CAST(m.id AS CHAR) AS document_id
         FROM inventory_movements m JOIN inventory_operation_requests o ON o.id=m.operation_request_id
         WHERE m.posted_at >= ? AND m.posted_at < ? AND m.id > CAST(? AS UNSIGNED)
           AND m.movement_type IN ('ISSUE','REVERSAL')
           AND o.source_module='FULFILLMENT' AND o.source_document_type='SHIPMENT'
         ORDER BY m.id LIMIT ?`,
  differences: placeholders => `WITH diffs AS (
  SELECT 'UNLINKED_OR_DUPLICATE_MOVEMENT' AS check_name,s.sales_order_id,s.id AS shipment_id,
         NULL AS line_id,m.id AS movement_id,NULL AS expected_qty,m.quantity AS observed_qty
  FROM inventory_movements m
  JOIN inventory_operation_requests o ON o.id=m.operation_request_id
  LEFT JOIN shipment_issue_details i ON i.inventory_movement_id=m.id AND m.movement_type='ISSUE'
  LEFT JOIN shipment_reversal_details d ON d.inventory_reversal_movement_id=m.id AND m.movement_type='REVERSAL'
  LEFT JOIN shipments s FORCE INDEX (PRIMARY) ON s.id=COALESCE(i.shipment_id,d.shipment_id)
  WHERE m.id IN (${placeholders}) AND o.source_module='FULFILLMENT' AND o.source_document_type='SHIPMENT'
    AND ((m.movement_type='ISSUE' AND (i.id IS NULL OR s.id IS NULL OR s.status NOT IN ('SHIPPED','REVERSING','REVERSED')))
      OR (m.movement_type='REVERSAL' AND (d.id IS NULL OR s.id IS NULL OR s.status<>'REVERSED')))
)
${report}`
};
