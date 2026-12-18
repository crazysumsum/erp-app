export const migrationUser = "erp_migrate";

export function deleteStatement(table) {
  return `BEGIN
  IF CAST(SUBSTRING_INDEX(USER(), '@', 1) AS BINARY) <> '${migrationUser}' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} rows cannot be deleted';
  END IF;
END`;
}

export async function protectDeletes(connection, table) {
  const name = `trg_${table}_delete`;
  const statement = deleteStatement(table);
  const [[existing]] = await connection.query(
    `SELECT trigger_name AS name, event_object_table AS target, event_manipulation AS event,
            action_timing AS timing, action_orientation AS orientation, action_statement AS statement
       FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name = ?`,
    [name]
  );
  if (!existing) {
    await connection.query(`CREATE TRIGGER ${name} BEFORE DELETE ON ${table} FOR EACH ROW ${statement}`);
    return;
  }
  if (existing.name !== name || existing.target !== table || existing.event !== "DELETE" ||
      existing.timing !== "BEFORE" || existing.orientation !== "ROW" || existing.statement !== statement) {
    throw new Error(`Incompatible existing trigger: ${name}`);
  }
}

export async function up(connection) {
  const [[{ previous }]] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS previous");
  await connection.query("SET SESSION lock_wait_timeout=10");
  try {
    await protectDeletes(connection, "currencies");
    await protectDeletes(connection, "payment_terms");
  } finally {
    await connection.query("SET SESSION lock_wait_timeout = ?", [Number(previous)]);
  }
}
