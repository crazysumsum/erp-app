import { isOpenSalesDocument } from "./salesDocumentStatus.js";

// Intake and external keys are not documents. Intake rechecks the customer in the
// creation transaction and rejects inactive customers (SalesIntakeService.js:117–125,
// SalesOrderService.js:93, prepareSalesDocument.js:7–9).
function countOpen(kind, rows) {
  let total = 0;
  for (const { status, document_count: count } of rows) {
    const value = typeof count === "string" && /^[1-9]\d*$/u.test(count) ? Number(count) : count;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid Sales document count");
    if (isOpenSalesDocument(kind, status)) total += value;
  }
  if (!Number.isSafeInteger(total)) throw new Error("Sales open count overflow");
  return total;
}

export const salesCustomerOpenFlowChecker = Object.freeze({
  contract: "customer-open-flow-checker/v2",
  module: "sales",
  documentTypes: Object.freeze(["quotation", "sales_order"]),

  async countOpenFlows(connection, customerId) {
    if (!Number.isSafeInteger(customerId) || customerId < 1) throw new TypeError("Invalid customer ID");
    // Lock quotations before orders on the caller's archive transaction.
    const [quotations] = await connection.query(
      "SELECT status, COUNT(*) AS document_count FROM sales_quotations WHERE customer_id = ? GROUP BY status FOR SHARE",
      [customerId]
    );
    const quotationCount = countOpen("quotation", quotations);
    const [orders] = await connection.query(
      "SELECT status, COUNT(*) AS document_count FROM sales_orders WHERE customer_id = ? GROUP BY status FOR SHARE",
      [customerId]
    );
    return [
      { documentType: "quotation", openCount: quotationCount },
      { documentType: "sales_order", openCount: countOpen("order", orders) }
    ];
  }
});
