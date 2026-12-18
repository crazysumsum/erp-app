const openFulfillments = ["DRAFT", "PICKING", "PICKED"];
const openShipments = ["DRAFT", "SHIPPING", "REVERSING"];
const historical = ["SHIPPED", "CANCELLED", "REVERSED"];

// Use a locking read even if the archive transaction already has an older RR snapshot.
async function countOpen(connection, customerId, table, open) {
  const [rows] = await connection.query(
    `SELECT status, COUNT(*) AS reference_count FROM ${table} WHERE customer_id = ? GROUP BY status FOR SHARE`,
    [customerId]
  );
  let total = 0;
  for (const { status, reference_count } of rows) {
    const count = typeof reference_count === "string" && /^[1-9]\d*$/u.test(reference_count)
      ? Number(reference_count) : reference_count;
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid document count");
    if (open.includes(status)) total += count;
    else if (!historical.includes(status)) throw new Error("Unclassified document status");
  }
  if (!Number.isSafeInteger(total)) throw new Error("Invalid open document count");
  return total;
}

export const fulfillmentCustomerOpenFlowChecker = Object.freeze({
  contract: "customer-open-flow-checker/v2",
  module: "fulfillment",
  documentTypes: Object.freeze(["fulfillment", "shipment"]),
  async countOpenFlows(connection, customerId) {
    if (!Number.isSafeInteger(customerId) || customerId < 1) throw new TypeError("Invalid customerId");
    // Preserve the writer lock order. Let the caller handle lock conflicts and rollback.
    const fulfillment = await countOpen(connection, customerId, "fulfillments", openFulfillments);
    const shipment = await countOpen(connection, customerId, "shipments", openShipments);
    return [
      { documentType: "fulfillment", openCount: fulfillment },
      { documentType: "shipment", openCount: shipment }
    ];
  }
});
