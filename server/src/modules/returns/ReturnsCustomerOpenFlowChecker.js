export const returnsCustomerOpenFlowChecker = Object.freeze({
  contract: "customer-open-flow-checker/v2",
  module: "returns",
  documentTypes: Object.freeze(["customer_return"]),

  async countOpenFlows(connection, customerId) {
    const [rows] = await connection.query(
      `SELECT status, COUNT(*) AS total FROM customer_returns
        WHERE customer_id = ?
        GROUP BY status FOR SHARE`,
      [customerId]
    );
    let openCount = 0;
    for (const { status, total } of rows) {
      if (status === "DRAFT") openCount = Number(total);
      else if (status !== "POSTED" && status !== "CANCELLED") throw new Error("Unexpected customer return status");
    }
    return [{ documentType: "customer_return", openCount }];
  }
});
