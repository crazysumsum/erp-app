export const validTracking = (value) => typeof value === "string" && /^[!-~]{1,32}$/.test(value) && !value.includes(",");

export async function lookupTrackingNumber(tx, salesOrderId) {
  const [rows] = await tx.query("SELECT tracking_id FROM hktvmall_orders WHERE sales_order_id=? LIMIT 2", [salesOrderId]);
  return rows.length === 1 && validTracking(rows[0].tracking_id) ? rows[0].tracking_id : null;
}
