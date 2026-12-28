const minute = 60000;
const day = 1440 * minute;

export function pullWindow(now, through) {
  const recent = now - 180 * minute;
  const start = through == null ? recent : Math.min(recent, through - 10 * minute);
  const from = Math.max(start, now - 90 * day);
  return { from, to: Math.min(now, from + day), clipped: start < from };
}

export async function scheduleOrders(database, now, signal) {
  const [due] = await database.query(
    "SELECT id FROM hktvmall_stores WHERE is_enabled=1 AND next_order_pull_at<=? ORDER BY next_order_pull_at,id",
    [now],
    { signal }
  );
  for (const { id } of due) {
    await database.withTransaction(
      async (tx) => {
        // Also fence a second scheduler tick after the cluster lease is released.
        const [claim] = await tx.execute(
          "UPDATE hktvmall_stores SET next_order_pull_at=?+order_pull_interval_minutes*60000 WHERE id=? AND is_enabled=1 AND next_order_pull_at<=?",
          [now, id, now]
        );
        if (!claim.affectedRows) return;
        const [[store]] = await tx.query("SELECT order_synced_through FROM hktvmall_stores WHERE id=?", [id]);
        const { from, to, clipped } = pullWindow(now, store.order_synced_through);
        await tx.execute(
          `INSERT INTO hktvmall_job_runs (store_id,job_type,trigger_type,range_start,range_end,created_at,error_code,error_message)
        SELECT ?,'ORDER_PULL','AUTO',?,?,?,?,? FROM DUAL
        WHERE NOT EXISTS (SELECT 1 FROM hktvmall_job_runs WHERE store_id=? AND job_type='ORDER_PULL'
          AND trigger_type='AUTO' AND status IN ('QUEUED','RUNNING'))`,
          [id, from, to, now, clipped ? "HISTORY_LIMIT" : "", clipped ? "超過九十日的時段未能自動補取，請人手核對。" : "", id]
        );
      },
      { signal }
    );
  }
}
