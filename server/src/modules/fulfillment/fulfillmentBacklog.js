// One statement gives both states the same snapshot and database clock.
export async function readFulfillmentBacklog(db, timeout = 10000) {
  const [rows] = await db.query({
    sql: `SELECT /*+ MAX_EXECUTION_TIME(10000) */ status, COUNT(*) AS pending_count,
                 MIN(last_business_updated_at) AS oldest_ms,
                 TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(3)) DIV 1000 AS now_ms
          FROM shipments
          WHERE status IN ('SHIPPING', 'REVERSING')
          GROUP BY status`,
    timeout
  });
  const summary = {
    SHIPPING: { count: 0, oldestWaitMs: null },
    REVERSING: { count: 0, oldestWaitMs: null }
  };
  for (const row of rows) {
    const count = Number(row.pending_count);
    const oldestWaitMs = Number(row.now_ms) - Number(row.oldest_ms);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(oldestWaitMs) || oldestWaitMs < 0) {
      throw new Error("Invalid backlog aggregate");
    }
    summary[row.status] = { count, oldestWaitMs };
  }
  return summary;
}
