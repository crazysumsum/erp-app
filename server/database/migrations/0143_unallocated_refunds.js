// Sam 2026-12-17 approved docs/ap-ar/unallocated-refunds-tables.md at 6a2d0f44.
// Each ALTER commits independently. Stop on an unfamiliar definition, including a partially applied table.
const sides = [
  { source: "ar_receipt", refund: "ar_refund", column: "receipt_id", credit: "ar_credit_notes", creditKey: "fk_ar_refund_note" },
  { source: "ap_payment", refund: "ap_supplier_refund", column: "payment_id", credit: "ap_credit_notes", creditKey: "fk_ap_supplier_refund_credit_note" }
];

const original = "(((status <> 'VOID') and (amount = (allocated_amount + available_amount))) or ((status = 'VOID') and (allocated_amount = 0) and (available_amount = 0)))";
const balance = `((allocated_amount >= 0) and (available_amount >= 0) and (refunded_amount >= 0)
  and ((status = 'CONFIRMED') or (refunded_amount = 0))
  and (((status <> 'VOID') and (amount = ((allocated_amount + refunded_amount) + available_amount)))
    or ((status = 'VOID') and (allocated_amount = 0) and (refunded_amount = 0) and (available_amount = 0))))`;

// MySQL renders identifiers quoted and string literals with a character set introducer.
const normalize = sql => sql?.replaceAll("`", "").replaceAll("\\'", "'").replace(/_utf8mb[34](?=')/gu, "").replace(/\s+/gu, "");

async function check(db, table, name) {
  const [[row]] = await db.query(`SELECT c.CHECK_CLAUSE AS clause, t.ENFORCED AS enforced
    FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME)
    WHERE t.CONSTRAINT_SCHEMA = DATABASE() AND t.TABLE_NAME = ? AND t.CONSTRAINT_NAME = ?`, [table, name]);
  if (row && row.enforced !== "YES") throw new Error("Disabled constraint: " + name);
  return normalize(row?.clause);
}

async function columnInfo(db, table, column) {
  const [[row]] = await db.query(`SELECT COLUMN_TYPE AS kind, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS fallback, EXTRA AS extra
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, column]);
  return row;
}

async function amountState(db, { source }) {
  const table = source + "s";
  const amount = await columnInfo(db, table, "refunded_amount");
  const clause = await check(db, table, "chk_" + source + "_amounts");
  if (!amount && clause === normalize(original)) return false;
  if (amount?.kind === "decimal(19,4)" && amount.nullable === "NO" && amount.fallback === "0.0000" && !amount.extra && clause === normalize(balance)) return true;
  throw new Error("Unexpected refund balance definition: " + table);
}

const exclusive = column => `((credit_note_id is null) <> (${column} is null))`;

async function refundState(db, { source, refund, column, credit, creditKey }) {
  const table = refund + "s";
  const old = await columnInfo(db, table, "credit_note_id");
  const added = await columnInfo(db, table, column);
  const clause = await check(db, table, "chk_" + refund + "_source");
  const [keys] = await db.query(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS parent,
      k.REFERENCED_COLUMN_NAME AS target, r.DELETE_RULE AS onDelete, r.UPDATE_RULE AS onUpdate
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, TABLE_NAME)
    WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? AND k.COLUMN_NAME IN ('credit_note_id', ?)`, [table, column]);
  const [indexes] = await db.query(`SELECT COLUMN_NAME AS col, NON_UNIQUE AS nonUnique FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`, [table, "idx_" + refund + "_" + column.slice(0, -3)]);
  const validId = field => field?.kind === "bigint unsigned" && field.fallback === null && !field.extra;
  const hasKey = (name, col, parent, update) => keys.some(k => k.name === name && k.col === col && k.parent === parent &&
    k.target === "id" && k.onDelete === "RESTRICT" && k.onUpdate === update);
  if (!validId(old) || !hasKey(creditKey, "credit_note_id", credit, "NO ACTION")) throw new Error("Unexpected credit reference: " + table);
  if (old.nullable === "NO" && !added && !clause && !indexes.length && keys.length === 1) return false;
  if (old.nullable === "YES" && validId(added) && added.nullable === "YES" && clause === normalize(exclusive(column)) &&
      keys.length === 2 && hasKey("fk_" + refund + "_" + column.slice(0, -3), column, source + "s", "RESTRICT") &&
      indexes.every(i => Number(i.nonUnique) === 1) && indexes.map(i => i.col).join(",") === column + ",status,id") return true;
  throw new Error("Unexpected refund source definition: " + table);
}

export async function up(db) {
  const [[{ previous }]] = await db.query("SELECT @@SESSION.lock_wait_timeout AS previous");
  await db.query("SET SESSION lock_wait_timeout=10");
  try {
    await apply(db);
  } finally {
    await db.query("SET SESSION lock_wait_timeout = ?", [Number(previous)]);
  }
}

async function apply(db) {
  for (const side of sides) {
    if (await amountState(db, side)) continue;
    const name = "chk_" + side.source + "_amounts";
    await db.query(`ALTER TABLE ${side.source}s
      ADD COLUMN refunded_amount DECIMAL(19,4) NOT NULL DEFAULT 0,
      DROP CHECK ${name}, ADD CONSTRAINT ${name} CHECK ${balance}`);
    if (!await amountState(db, side)) throw new Error("Missing refund balance: " + side.source);
  }
  for (const side of sides) {
    if (await refundState(db, side)) continue;
    const { source, refund, column } = side, key = refund + "_" + column.slice(0, -3);
    await db.query(`ALTER TABLE ${refund}s
      MODIFY COLUMN credit_note_id BIGINT UNSIGNED NULL DEFAULT NULL,
      ADD COLUMN ${column} BIGINT UNSIGNED NULL DEFAULT NULL,
      ADD INDEX idx_${key} (${column}, status, id),
      ADD CONSTRAINT fk_${key} FOREIGN KEY (${column}) REFERENCES ${source}s(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
      ADD CONSTRAINT chk_${refund}_source CHECK ${exclusive(column)}`);
    if (!await refundState(db, side)) throw new Error("Missing refund source: " + refund);
  }
}
