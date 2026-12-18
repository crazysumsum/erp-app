// Sam 2026-12-17 approved docs/ap-ar/invoice-followups-tables.md at 5335283c.
export async function up(connection) {
  const [[{ previous }]] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS previous");
  await connection.query("SET SESSION lock_wait_timeout=10");
  try {
    await apply(connection);
  } finally {
    await connection.query("SET SESSION lock_wait_timeout = ?", [Number(previous)]);
  }
}

async function apply(connection) {
  // Keep parent names literal so Supplier upgrade checks can identify dependent migrations.
  for (const [side, table, invoices] of [
    ["ap", "ap_invoice_followups", "ap_invoices"],
    ["ar", "ar_invoice_followups", "ar_invoices"]
  ]) {
    await connection.query(`CREATE TABLE IF NOT EXISTS ${table} (
      invoice_id BIGINT UNSIGNED NOT NULL,
      notes VARCHAR(2000) NOT NULL DEFAULT '',
      version INT UNSIGNED NOT NULL DEFAULT 1,
      updated_at BIGINT UNSIGNED NOT NULL,
      updated_by BIGINT UNSIGNED NULL DEFAULT NULL,
      updated_by_label VARCHAR(190) NOT NULL,
      PRIMARY KEY (invoice_id),
      CONSTRAINT fk_${side}_followup_invoice FOREIGN KEY (invoice_id) REFERENCES ${invoices}(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
      CONSTRAINT fk_${side}_followup_user FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL ON UPDATE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await verify(connection, side);
  }
}

// IF NOT EXISTS also succeeds on a conflicting pre-existing table. Never record it as applied.
async function verify(db, side) {
  const table = side + "_invoice_followups";
  const [columns] = await db.query(`SELECT c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT,
      IF(c.COLLATION_NAME IS NULL OR c.COLLATION_NAME = t.TABLE_COLLATION, c.EXTRA, NULL) AS attributes
    FROM information_schema.COLUMNS c JOIN information_schema.TABLES t USING (TABLE_SCHEMA, TABLE_NAME)
    WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = ? AND t.ENGINE = 'InnoDB' AND t.TABLE_COLLATION = 'utf8mb4_unicode_ci'
    ORDER BY c.ORDINAL_POSITION`, [table]);
  const [indexes] = await db.query(`SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY NON_UNIQUE, SEQ_IN_INDEX`, [table]);
  const [keys] = await db.query(`SELECT k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, TABLE_NAME)
    WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? ORDER BY k.COLUMN_NAME`, [table]);
  const [[extra]] = await db.query(`SELECT
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_TYPE = 'CHECK') +
    (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ?) AS total`, [table, table]);
  const same = (rows, expected) => JSON.stringify(rows.map(row => Object.values(row))) === JSON.stringify(expected);
  if (Number(extra.total) || !same(columns, [
    ["invoice_id", "bigint unsigned", "NO", null, ""], ["notes", "varchar(2000)", "NO", "", ""],
    ["version", "int unsigned", "NO", "1", ""], ["updated_at", "bigint unsigned", "NO", null, ""],
    ["updated_by", "bigint unsigned", "YES", null, ""], ["updated_by_label", "varchar(190)", "NO", null, ""]
  ]) || !same(indexes, [["PRIMARY", "invoice_id", 0], ["fk_" + side + "_followup_user", "updated_by", 1]]) ||
    !same(keys, [["invoice_id", side + "_invoices", "id", "RESTRICT", "RESTRICT"], ["updated_by", "users", "id", "SET NULL", "RESTRICT"]])) {
    throw new Error("Unexpected invoice follow-up definition: " + table);
  }
}
