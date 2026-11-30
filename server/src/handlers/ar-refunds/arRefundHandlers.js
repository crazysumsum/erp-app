import { customerRefundService } from "../../modules/refunds/refundServices.js";
import { AR_VIEW_POLICY } from "../ar/arSchemas.js";
import { readHandler, writeHandler } from "../refunds/_refundHandlerSupport.js";

const CUSTOMER = {
  kind: "customer", base: "/api/v1/ar-refunds", party: "customerId", read: AR_VIEW_POLICY,
  write: { name: "hasPermission", options: { permissions: ["ar.refund.mgmt"] } }, service: customerRefundService
};
export const ListArRefundsHandler = readHandler("listArRefunds", CUSTOMER, true);
export const GetArRefundHandler = readHandler("getArRefund", CUSTOMER);
export const CreateArRefundHandler = writeHandler("createArRefund", CUSTOMER, "create");
export const ConfirmArRefundHandler = writeHandler("confirmArRefund", CUSTOMER, "confirm");
export const CancelArRefundHandler = writeHandler("cancelArRefund", CUSTOMER, "cancel");
export const VoidArRefundHandler = writeHandler("voidArRefund", CUSTOMER, "void");
