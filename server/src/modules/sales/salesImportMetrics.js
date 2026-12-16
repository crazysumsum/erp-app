const sampleMs = 60_000;
const queueLimitMs = 10 * 60_000;
const standardBatchLimitMs = 30 * 60_000;

// Only unfinished, confirmed CSV jobs count. An empty job awaiting finalization
// can still breach the batch deadline, but contributes no orders to the queue.
const snapshotSql = `SELECT COUNT(i.id) AS depth,
  MIN(CASE WHEN i.id IS NOT NULL THEN j.confirmed_at END) AS oldest,
  MIN(CASE WHEN j.source_order_count=10000 THEN j.confirmed_at END) AS standard_oldest
  FROM sales_import_jobs j
  LEFT JOIN sales_intake_orders i ON i.import_job_id=j.id AND i.status IN ('QUEUED','PROCESSING')
  WHERE j.status IN ('QUEUED','PROCESSING') AND j.confirmed_at IS NOT NULL`;

async function emit(logger, level, event, fields) {
  try {
    await logger?.[level]?.(event, "Sales CSV import", fields);
  } catch { /* Observability must not turn committed work into a retry. */ }
}

export class SalesImportMetrics {
  constructor(database, time, logger) {
    this.database = database;
    this.time = time;
    this.logger = logger;
    this.nextSample = 0;
  }

  async sample(signal) {
    const now = this.time.nowMs();
    if (signal.aborted || now < this.nextSample) return;
    this.nextSample = now + sampleMs;
    let row;
    try {
      [[row]] = await this.database.query(snapshotSql, [], { signal, timeoutMs: 1000 });
    } catch {
      if (!signal.aborted) await emit(this.logger, "error", "sales.import_metrics_unavailable", {});
      return;
    }
    if (signal.aborted) return;
    const age = start => start === null ? 0 : Math.max(0, now - Number(start));
    const queue = { depth: Number(row.depth), oldestAgeMs: age(row.oldest) };
    await emit(this.logger, "info", "sales.import_queue", queue);
    if (queue.oldestAgeMs > queueLimitMs) await emit(this.logger, "error", "sales.import_queue_overdue", queue);
    const durationMs = age(row.standard_oldest);
    if (durationMs > standardBatchLimitMs) {
      await emit(this.logger, "error", "sales.import_batch_overdue", { durationMs, phase: "active" });
    }
  }
}

export function reportPrecheck(logger, counts) {
  return emit(logger, "info", "sales.import_prechecked", {
    valid: Number(counts.valid_count), invalid: Number(counts.invalid_count), duplicate: Number(counts.duplicate_count)
  });
}

export function reportRetries(logger, rows) {
  const retries = rows.filter(row => Number(row.attempt_count) > 0).length;
  if (retries) return emit(logger, "info", "sales.import_retries", { retries });
}

export async function reportCompletion(logger, counts, durationMs) {
  await emit(logger, "info", "sales.import_completed", {
    accepted: counts.source_count, succeeded: counts.success_count, failed: counts.failed_count,
    invalid: counts.invalid_count, duplicate: counts.duplicate_count, durationMs
  });
  if (counts.source_count === 10000 && durationMs > standardBatchLimitMs) {
    await emit(logger, "error", "sales.import_batch_overdue", { durationMs, phase: "completed" });
  }
}
