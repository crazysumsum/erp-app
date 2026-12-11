import { supplierRefundService } from "../../modules/refunds/refundServices.js";
import { ApWriteHandler } from "../accounts-payable/_apWriteHandler.js";
import { AP_VIEW_POLICY } from "../accounts-payable/apSchemas.js";
import { readHandler, writeHandler } from "../refunds/_refundHandlerSupport.js";

const SUPPLIER = {
  kind: "supplier", base: "/api/v1/ap-supplier-refunds", party: "supplierId", read: AP_VIEW_POLICY,
  write: { name: "hasPermission", options: { permissions: ["ap.refund.mgmt"] } }, service: supplierRefundService
};

function supplierWriteHandler(name, action, rejectedAction) {
  return writeHandler(name, SUPPLIER, action, class extends ApWriteHandler {
    static rejectedAction = rejectedAction;
    static auditTargetType = "REFUND";
  });
}

export const ListApSupplierRefundsHandler = readHandler("listApSupplierRefunds", SUPPLIER, true);
export const GetApSupplierRefundHandler = readHandler("getApSupplierRefund", SUPPLIER);
export const CreateApSupplierRefundHandler = supplierWriteHandler("createApSupplierRefund", "create", "refund.created");
export const ConfirmApSupplierRefundHandler = supplierWriteHandler("confirmApSupplierRefund", "confirm", "refund.confirmed");
export const CancelApSupplierRefundHandler = supplierWriteHandler("cancelApSupplierRefund", "cancel", "refund.cancelled");
export const VoidApSupplierRefundHandler = supplierWriteHandler("voidApSupplierRefund", "void", "refund.voided");
