// 同一套分類供主檔影響評估和客戶封存使用。退款只有草稿算進行中。
export const CREDIT_NOTE = Object.freeze(["credit_note", "ar_credit_notes", "available_amount > 0"]);
export const INVOICE = Object.freeze(["invoice", "ar_invoices", "outstanding_amount > 0"]);
export const RECEIPT = Object.freeze(["receipt", "ar_receipts", "available_amount > 0"]);
export const REFUND = Object.freeze(["refund", "ar_refunds", "0"]);

const HISTORICAL = new Set(["CONFIRMED", "VOID", "CANCELLED"]);

export function isOpenArDocument(status, unsettled) {
  if (status === "DRAFT" || (status === "CONFIRMED" && unsettled)) return true;
  if (HISTORICAL.has(status)) return false;
  throw new Error("Unclassified AR impact status");
}
