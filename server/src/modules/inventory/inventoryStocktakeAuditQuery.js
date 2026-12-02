export async function readStocktakePostingAudit(tx, stocktakeId, { page = 1, pageSize = 20 } = {}) {
  const [rows] = await tx.query(`
    WITH target AS (
      SELECT s.id, s.stocktake_number, s.status, o.id AS operation_id,
             CASE WHEN JSON_TYPE(JSON_EXTRACT(o.result_summary, '$.rowCount')) = 'INTEGER'
                  THEN JSON_UNQUOTE(JSON_EXTRACT(o.result_summary, '$.rowCount')) END AS expected_rows,
             CASE WHEN JSON_TYPE(JSON_EXTRACT(o.result_summary, '$.movementGroupId')) = 'STRING'
                  THEN JSON_UNQUOTE(JSON_EXTRACT(o.result_summary, '$.movementGroupId')) END AS expected_group
        FROM inventory_stocktakes s
        LEFT JOIN inventory_operation_requests o ON o.id = s.post_operation_id AND s.status = 'POSTED'
         AND o.command_type = 'STOCKTAKE_POST' AND o.result_type = 'STOCKTAKE'
         AND o.result_id = CAST(s.id AS CHAR) AND o.completed_at IS NOT NULL
       WHERE s.id = ?
    ), evidence AS (
      SELECT a.id, a.occurred_at, a.actor_user_id, a.actor_label, a.request_id, a.target_label,
             m.id AS movement_id, m.movement_group_id,
             COALESCE(JSON_UNQUOTE(JSON_EXTRACT(a.after_summary, '$.status')) = 'POSTED'
              AND JSON_CONTAINS_PATH(a.after_summary, 'one', '$.movementId') = 0
              AND JSON_UNQUOTE(JSON_EXTRACT(a.after_summary, '$.rowCount')) = t.expected_rows
              AND JSON_UNQUOTE(JSON_EXTRACT(a.after_summary, '$.stocktakeId')) = CAST(t.id AS CHAR), FALSE) AS is_header
        FROM target t
        JOIN inventory_audit_logs a ON a.operation_request_id = t.operation_id
         AND a.target_type = 'stocktake' AND a.target_id = t.id AND a.target_label = t.stocktake_number
         AND a.action = 'stocktake.post' AND a.outcome = 'SUCCEEDED'
        LEFT JOIN inventory_movements m ON m.id =
           CASE WHEN JSON_TYPE(JSON_EXTRACT(a.after_summary, '$.movementId')) = 'INTEGER'
                THEN CAST(JSON_UNQUOTE(JSON_EXTRACT(a.after_summary, '$.movementId')) AS UNSIGNED) END
         AND m.stocktake_id = t.id AND m.operation_request_id = t.operation_id
         AND m.movement_type = 'STOCKTAKE_VARIANCE' AND m.movement_group_id = t.expected_group
         AND CAST(m.stocktake_line_id AS CHAR) = JSON_UNQUOTE(JSON_EXTRACT(a.after_summary, '$.id'))
         AND JSON_UNQUOTE(JSON_EXTRACT(a.after_summary, '$.stocktakeId')) = CAST(t.id AS CHAR)
         AND EXISTS (
           SELECT 1 FROM inventory_stocktake_lines l
            WHERE l.id = m.stocktake_line_id AND l.stocktake_id = t.id AND l.movement_id = m.id
         )
    ), totals AS (
      SELECT COUNT(*) AS audit_count, COALESCE(SUM(is_header), 0) AS header_count,
             COUNT(DISTINCT movement_id) AS linked_count FROM evidence
    ), movements AS (
      SELECT COUNT(*) AS movement_count
        FROM target t JOIN inventory_movements m ON m.operation_request_id = t.operation_id
       WHERE m.stocktake_id = t.id AND m.movement_type = 'STOCKTAKE_VARIANCE'
    ), page_rows AS (
      SELECT * FROM evidence ORDER BY id LIMIT ? OFFSET ?
    )
    SELECT t.stocktake_number, t.status, CAST(t.operation_id AS CHAR) AS operation_id, t.expected_rows,
           t.expected_group, totals.*, movements.movement_count, CAST(p.id AS CHAR) AS audit_id,
           p.occurred_at, CAST(p.actor_user_id AS CHAR) AS actor_id, p.actor_label, p.request_id,
           p.target_label, CAST(p.movement_id AS CHAR) AS movement_id, p.movement_group_id, p.is_header
      FROM target t CROSS JOIN totals CROSS JOIN movements LEFT JOIN page_rows p ON TRUE
     ORDER BY p.id`, [stocktakeId, pageSize, (page - 1) * pageSize]);

  const [summary] = rows;
  if (!summary) return null;
  const total = Number(summary.audit_count);
  const expected = summary.expected_rows === null ? null : Number(summary.expected_rows);
  const complete = expected !== null && Number.isSafeInteger(expected) && expected >= 0 &&
    (expected === 0 ? summary.expected_group === null : Boolean(summary.expected_group)) &&
    Number(summary.header_count) === 1 && total === expected + 1 &&
    Number(summary.linked_count) === expected && Number(summary.movement_count) === expected;
  return {
    stocktakeNumber: summary.stocktake_number,
    operationId: summary.operation_id,
    status: summary.status !== "POSTED" ? "NOT_POSTED" : complete ? "COMPLETE" : "INCOMPLETE",
    total,
    items: rows.filter(row => row.audit_id !== null).map(row => ({
      id: row.audit_id,
      kind: Number(row.is_header) === 1 ? "POSTING" : row.movement_id === null ? "UNLINKED" : "MOVEMENT",
      occurredAt: Number(row.occurred_at),
      actorId: row.actor_id,
      actorLabel: row.actor_label,
      requestId: row.request_id,
      target: row.target_label,
      movementId: row.movement_id,
      movementGroupId: row.movement_group_id
    }))
  };
}
