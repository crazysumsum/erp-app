import { createSalesTable, inspectSalesTable } from "./0070_create_sales_quotations.js";
import { inspectSalesChecks } from "./0083_create_sales_import_jobs.js";

const CONTRACT = {
  table: "sales_export_jobs",
  columns: {
    id: ["bigint unsigned", false, null, null, "auto_increment"],
    scope: ["varchar(20)", false, null, "ascii_bin"],
    filters: ["json"],
    filters_hash: ["char(64)", false, null, "ascii_bin"],
    status: ["varchar(20)", false, null, "ascii_bin"],
    row_count: ["bigint unsigned", false, "0"],
    file_path: ["varchar(500)", false, ""],
    error_code: ["varchar(80)", false, "", "ascii_bin"],
    lease_owner: ["char(36)", true, null, "ascii_bin"],
    lease_until: ["bigint unsigned", true],
    created_by: ["bigint unsigned", true],
    created_at: ["bigint unsigned"],
    started_at: ["bigint unsigned", true],
    completed_at: ["bigint unsigned", true],
    expires_at: ["bigint unsigned", true],
  },
  indexes: {
    PRIMARY: [0, "id"],
    idx_sales_export_status: [1, "status,created_at,id"],
    idx_sales_export_actor: [1, "created_by,created_at,id"],
  },
  foreignKeys: { created_by: ["users", "id", "SET NULL"] },
  checks: {
    chk_sales_export_scope: "(scope = 'ACTIVE')",
    chk_sales_export_status: "(status IN ('QUEUED','PROCESSING','COMPLETED','FAILED','EXPIRED'))",
    chk_sales_export_filters:
      "((JSON_TYPE(filters) = 'OBJECT') AND (LENGTH(CAST(filters AS CHAR CHARSET utf8mb4)) <= 16384))",
    chk_sales_export_lease:
      "(((status <> 'PROCESSING') AND (lease_owner IS NULL) AND (lease_until IS NULL)) OR ((status = 'PROCESSING') AND (lease_owner IS NOT NULL) AND (lease_until IS NOT NULL)))",
  },
};
export async function inspectSalesExportJobSchema(connection) {
  if (!(await inspectSalesTable(connection, CONTRACT))) return false;
  await inspectSalesChecks(connection, CONTRACT.table, Object.values(CONTRACT.checks));
  const [keys] = await connection.query(
    `SELECT DISTINCT index_name AS name, index_type AS kind, is_visible AS visible, collation AS direction
    FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=?`,
    [CONTRACT.table]
  );
  const [constraints] = await connection.query(
    `SELECT constraint_name AS name FROM information_schema.table_constraints
    WHERE table_schema=DATABASE() AND table_name=? AND constraint_type IN ('CHECK','FOREIGN KEY')`,
    [CONTRACT.table]
  );
  const names = new Set([...Object.keys(CONTRACT.checks), "fk_sales_export_jobs_created_by"]);
  if (
    keys.length !== 3 ||
    keys.some((key) => key.kind !== "BTREE" || key.visible !== "YES" || key.direction !== "A") ||
    constraints.length !== names.size ||
    constraints.some((row) => !names.has(row.name))
  ) {
    throw new Error("Incompatible existing Sales schema: sales_export_jobs keys");
  }
  return true;
}

export async function up(connection) {
  const [[{ previous }]] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS previous");
  await connection.query("SET SESSION lock_wait_timeout=10");
  try {
    if (!(await inspectSalesExportJobSchema(connection))) {
      await createSalesTable(connection, CONTRACT);
      await inspectSalesExportJobSchema(connection);
    }
  } finally {
    await connection.query("SET SESSION lock_wait_timeout=?", [previous]);
  }
}
