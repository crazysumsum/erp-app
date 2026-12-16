import { customerAttachmentError, customerBankError } from "./customerErrors.js";

export const CUSTOMER_MISSING_FILTERS = Object.freeze([
  "shippingDefault", "billingDefault", "contactDefault", "paymentTerm", "credit", "bank", "generalAttachment", "bankProof"
]);

export function requiresBankView(missing) {
  return Array.isArray(missing) ? missing.some(requiresBankView) : missing === "bank" || missing === "bankProof";
}

export function assertMissingFilterAccess(actor, missing) {
  const permissions = actor?.permissions ?? [];
  if (requiresBankView(missing) && !(permissions.includes("customer.view") && permissions.includes("customer.bank.view"))) {
    throw customerBankError("BANK_PERMISSION_LOST", 403, "你目前沒有查看銀行資料的權限");
  }
  const general = Array.isArray(missing) ? missing.includes("generalAttachment") : missing === "generalAttachment";
  if (general && !permissions.includes("customer.view")) {
    throw customerAttachmentError("CUSTOMER_ATTACHMENT_PERMISSION_LOST", 403, "你目前沒有查看附件的權限");
  }
}
