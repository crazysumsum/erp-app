import { lockArReceipt, lockApPayment, updateArReceipt, updateApPayment } from "../unallocatedRefundFunds.js";

export const REFUND_KINDS = {
  customer: {
    original: { key: "receiptId", column: "receipt_id", table: "ar_receipts", number: "receipt_number", numberKey: "receiptNumber",
      lock: lockArReceipt, update: updateArReceipt },
    refund: "ar_refunds", credit: "ar_credit_notes", party: "customer_id", partyKey: "customerId", permission: "ar.refund.mgmt"
  },
  supplier: {
    original: { key: "paymentId", column: "payment_id", table: "ap_payments", number: "payment_number", numberKey: "paymentNumber",
      lock: lockApPayment, update: updateApPayment },
    refund: "ap_supplier_refunds", credit: "ap_credit_notes", party: "supplier_id", partyKey: "supplierId", permission: "ap.refund.mgmt"
  }
};

export const REFUND_STATES = ["DRAFT", "CONFIRMED", "CANCELLED", "VOID"];
