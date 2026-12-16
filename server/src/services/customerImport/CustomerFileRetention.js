// Metadata only. Reaching a retention deadline does not authorize deletion (HD-002).
export async function previewCustomerFileRetention({ database, nowMs, resultRetentionDays }) {
  const retentionMs = resultRetentionDays * 86_400_000;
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
     SELECT CAST(id AS CHAR), expires_at, 0, 0, 1
       FROM customer_export_jobs
      WHERE status = 'completed' AND result_storage_status = 'active' AND result_sha256 IS NOT NULL
        AND expires_at > 0 AND expires_at <= ?
      ORDER BY expiresAt, isExport, jobId`,
    [retentionMs, nowMs - retentionMs, nowMs]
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
