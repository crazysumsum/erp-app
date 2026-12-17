import { createHash } from "node:crypto";

const DAY_MS = 86_400_000;
const MIN_RETENTION_MS = 365 * DAY_MS;

// Metadata only. Reaching a retention deadline does not authorize deletion (HD-002).
export async function previewCustomerFileRetention({ database, nowMs, resultRetentionDays }) {
  if (!Number.isSafeInteger(resultRetentionDays) || resultRetentionDays < 1 || !Number.isSafeInteger(nowMs)) {
    throw new TypeError("Invalid Customer file retention period or clock");
  }
  const retentionMs = Math.max(MIN_RETENTION_MS, resultRetentionDays * DAY_MS);
  const [rows] = await database.query(
    `SELECT CAST(id AS CHAR) AS jobId, completed_at + ? AS expiresAt,
            source_storage_status = 'active' AS hasSource,
            result_storage_status = 'active' AND result_stored_name IS NOT NULL AND result_sha256 IS NOT NULL AS hasResult,
            0 AS isExport
       FROM customer_import_jobs
      WHERE status IN ('completed', 'completed_with_errors', 'failed', 'cancelled')
        AND completed_at > 0 AND completed_at <= ? AND files_purged_at IS NULL
        AND lease_owner = '' AND lease_until IS NULL
      UNION ALL
     SELECT CAST(id AS CHAR),
            CASE WHEN expires_at < completed_at + ? THEN completed_at + ? ELSE expires_at END,
            0, 0, 1
       FROM customer_export_jobs
      WHERE status = 'completed' AND result_storage_status = 'active' AND result_sha256 IS NOT NULL
        AND completed_at > 0 AND completed_at <= ? AND expires_at > 0 AND expires_at <= ?
      ORDER BY expiresAt, isExport, jobId`,
    [retentionMs, nowMs - retentionMs, MIN_RETENTION_MS, MIN_RETENTION_MS, nowMs - MIN_RETENTION_MS, nowMs]
  );
  const files = [];
  for (const row of rows) {
    const jobId = row.jobId;
    const expiresAt = Number(row.expiresAt);
    if (row.hasSource) files.push({ jobId, kind: "import-source", expiresAt });
    if (row.hasResult) files.push({ jobId, kind: "import-result", expiresAt });
    if (row.isExport) files.push({ jobId, kind: "export-retained", expiresAt });
  }
  return files;
}

// Bind the Hong Kong review month and ordered metadata, never a deletion grant.
export async function previewMonthlyRetentionBatch(input) {
  const files = await previewCustomerFileRetention(input);
  const reviewMonth = new Intl.DateTimeFormat("sv-SE", {
    year: "numeric", month: "2-digit", timeZone: "Asia/Hong_Kong"
  }).format(input.nowMs);
  const sha256 = createHash("sha256").update(JSON.stringify({ reviewMonth, files })).digest("hex");
  return { mode: "preview-only", reviewMonth, sha256, files };
}
