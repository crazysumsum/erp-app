import { apError } from "./accounts-payable/apErrors.js";
import { arError } from "./ar/arErrors.js";
import { amountUnits as apUnits } from "./accounts-payable/apCommand.js";
import { amountUnits as arUnits } from "./ar/arCommand.js";

// The refund command owns the transaction. Always lock the source before the refund.
export async function lockArReceipt(tx, id) {
  const [[row]] = await tx.query(`SELECT id, receipt_number, status, customer_id, currency_code, currency_decimal_places,
      DATE_FORMAT(receipt_date, '%Y-%m-%d') AS receipt_date, amount, allocated_amount, available_amount, refunded_amount, version
    FROM ar_receipts WHERE id = ? FOR UPDATE`, [id]);
  return row ?? null;
}

export async function lockApPayment(tx, id) {
  const [[row]] = await tx.query(`SELECT id, payment_number, status, supplier_id, currency_code, currency_decimal_places,
      DATE_FORMAT(payment_date, '%Y-%m-%d') AS payment_date, amount, allocated_amount, available_amount, refunded_amount, version
    FROM ap_payments WHERE id = ? FOR UPDATE`, [id]);
  return row ?? null;
}

export function updateArReceipt(tx, receipt, changes, nowMs) {
  return updateFunds(tx, receipt, changes, nowMs, "ar_receipts", arUnits, arError, "AR_STATE_CONFLICT");
}

export function updateApPayment(tx, payment, changes, nowMs) {
  return updateFunds(tx, payment, changes, nowMs, "ap_payments", apUnits, apError, "AP_STATE_CONFLICT");
}

async function updateFunds(tx, source, { available_amount: available, refunded_amount: refunded }, nowMs, table, units, error, conflict) {
  const version = Number(source.version);
  if (version >= 4294967295) throw error("VERSION_CONFLICT", { currentVersion: version });
  const decimals = Number(source.currency_decimal_places);
  if (source.status !== "CONFIRMED" || units(available, "availableAmount", decimals) + units(refunded, "refundedAmount", decimals)
      !== units(source.available_amount, "availableAmount") + units(source.refunded_amount, "refundedAmount")) throw error(conflict);
  const [result] = await tx.execute(`UPDATE ${table} SET available_amount = ?, refunded_amount = ?, version = version + 1, updated_at = ?
    WHERE id = ? AND status = 'CONFIRMED' AND version = ?`, [available, refunded, nowMs, source.id, version]);
  if (result.affectedRows !== 1) throw error("CONCURRENT_OPERATION");
  return { ...source, available_amount: available, refunded_amount: refunded, version: version + 1, updated_at: nowMs };
}
