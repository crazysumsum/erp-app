import { supplierRefundService } from "../../modules/refunds/refundServices.js";
import { AP_VIEW_POLICY } from "../accounts-payable/apSchemas.js";
import { readHandler, writeHandler } from "../refunds/_refundHandlerSupport.js";

const SUPPLIER = {
  kind: "supplier", base: "/api/v1/ap-supplier-refunds", party: "supplierId", read: AP_VIEW_POLICY,
  write: { name: "hasPermission", options: { permissions: ["ap.refund.mgmt"] } }, service: supplierRefundService
};

export const ListApSupplierRefundsHandler = readHandler("listApSupplierRefunds", SUPPLIER, true);
export const GetApSupplierRefundHandler = readHandler("getApSupplierRefund", SUPPLIER);
export const CreateApSupplierRefundHandler = writeHandler("createApSupplierRefund", SUPPLIER, "create");
export const ConfirmApSupplierRefundHandler = writeHandler("confirmApSupplierRefund", SUPPLIER, "confirm");
export const CancelApSupplierRefundHandler = writeHandler("cancelApSupplierRefund", SUPPLIER, "cancel");
export const VoidApSupplierRefundHandler = writeHandler("voidApSupplierRefund", SUPPLIER, "void");
