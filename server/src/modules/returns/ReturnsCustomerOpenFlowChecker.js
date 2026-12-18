export const returnsCustomerOpenFlowChecker = Object.freeze({
  contract: "customer-open-flow-checker/v2",
  module: "returns",
  documentTypes: Object.freeze(["customer_return"]),

  async countOpenFlows(connection, customerId) {
    if (!Number.isSafeInteger(customerId) || customerId < 1) throw new TypeError("Invalid customer ID");
    const [rows] = await connection.query(
      `SELECT status, COUNT(*) AS total FROM customer_returns
        WHERE customer_id = ?
        GROUP BY status FOR SHARE`,
      [customerId]
    );
    let openCount = 0;
    for (const { status, total } of rows) {
      const count = typeof total === "string" && /^[1-9]\d*$/u.test(total) ? Number(total) : total;
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid customer return count");
      if (status === "DRAFT") openCount = count;
      else if (status !== "POSTED" && status !== "CANCELLED") throw new Error("Unexpected customer return status");
    }
    return [{ documentType: "customer_return", openCount }];
  }
});
