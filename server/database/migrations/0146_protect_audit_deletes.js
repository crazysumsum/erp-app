import { up as protectSalesHistory } from "./0075_create_sales_order_status_history.js";
import { up as protectSalesAudit } from "./0076_create_sales_audit_logs.js";
import { protectDeletes } from "./0145_protect_business_master_deletes.js";

export async function up(connection) {
  const [[{ previous }]] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS previous");
  await connection.query("SET SESSION lock_wait_timeout=10");
  try {
    for (const table of ["user_audit_logs", "item_audit_logs", "business_master_audit_logs", "supplier_audit_logs", "customer_audit_logs"]) {
      await protectDeletes(connection, table);
    }
    await protectSalesHistory(connection);
    await protectSalesAudit(connection);
  } finally {
    await connection.query("SET SESSION lock_wait_timeout = ?", [Number(previous)]);
  }
}
