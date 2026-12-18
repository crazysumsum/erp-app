import { CREDIT_NOTE, INVOICE, RECEIPT, REFUND, isOpenArDocument } from "./arDocumentFlows.js";

// 對齊寫入交易的鎖序，逐表鎖定讀取。
const SOURCES = [CREDIT_NOTE, INVOICE, RECEIPT, REFUND];

export const arCustomerOpenFlowChecker = Object.freeze({
  contract: "customer-open-flow-checker/v2",
  module: "ar",
  documentTypes: Object.freeze(SOURCES.map(([type]) => type)),

  async countOpenFlows(connection, customerId) {
    const result = [];
    for (const [documentType, table, predicate] of SOURCES) {
      const [rows] = await connection.query(
        `SELECT status, (${predicate}) AS unsettled, COUNT(*) AS reference_count
           FROM ${table} WHERE customer_id = ? GROUP BY status, unsettled FOR SHARE`, [customerId]);
      let openCount = 0;
      for (const { status, unsettled, reference_count: rawCount } of rows) {
        const count = typeof rawCount === "string" && /^[1-9]\d*$/u.test(rawCount) ? Number(rawCount) : rawCount;
        if (![0, 1, "0", "1"].includes(unsettled) || !Number.isSafeInteger(count) || count < 1) {
          throw new Error("Invalid AR flow group");
        }
        if (isOpenArDocument(status, Number(unsettled) === 1)) openCount += count;
      }
      if (!Number.isSafeInteger(openCount)) throw new Error("AR flow count overflow");
      result.push({ documentType, openCount });
    }
    return result;
  }
});
