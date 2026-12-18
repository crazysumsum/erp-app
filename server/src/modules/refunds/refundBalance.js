import { formatUnits, storedUnits } from "../ar/arCommand.js";
import { refundError } from "./refundErrors.js";

function refundUnits(amount) {
  const units = storedUnits(amount);
  if (units <= 0n) throw refundError("REFUND_INPUT_INVALID", { field: "amount" });
  return units;
}

export function confirmedRefundBalance(source, amount, direct = false) {
  const units = refundUnits(amount);
  const available = storedUnits(source.available_amount);
  if (units > available) throw refundError(direct ? "REFUND_EXCEEDS_AVAILABLE" : "REFUND_EXCEEDS_CREDIT", { field: "amount" });
  return {
    availableAmount: formatUnits(available - units),
    refundedAmount: formatUnits(storedUnits(source.refunded_amount) + units)
  };
}

export function voidedRefundBalance(source, amount) {
  const units = refundUnits(amount);
  const refunded = storedUnits(source.refunded_amount);
  if (units > refunded) throw refundError("REFUND_BALANCE_CONFLICT");
  return {
    availableAmount: formatUnits(storedUnits(source.available_amount) + units),
    refundedAmount: formatUnits(refunded - units)
  };
}
