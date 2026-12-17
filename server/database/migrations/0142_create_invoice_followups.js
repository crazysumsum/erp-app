// Sam 2026-12-17 approved docs/ap-ar/invoice-followups-tables.md at 5335283c.
export async function up(connection) {
  await connection.query("SET SESSION lock_wait_timeout=10");
  for (const side of ["ap", "ar"]) {
    await connection.query(`CREATE TABLE IF NOT EXISTS ${side}_invoice_followups (
      invoice_id BIGINT UNSIGNED NOT NULL,
      notes VARCHAR(2000) NOT NULL DEFAULT '',
      version INT UNSIGNED NOT NULL DEFAULT 1,
      updated_at BIGINT UNSIGNED NOT NULL,
      updated_by BIGINT UNSIGNED NULL DEFAULT NULL,
      updated_by_label VARCHAR(190) NOT NULL,
      PRIMARY KEY (invoice_id),
      CONSTRAINT fk_${side}_followup_invoice FOREIGN KEY (invoice_id) REFERENCES ${side}_invoices(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
      CONSTRAINT fk_${side}_followup_user FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL ON UPDATE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  }
}
