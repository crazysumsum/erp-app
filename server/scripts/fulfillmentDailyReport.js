import { businessDate, dayStartMs, BUSINESS_TIME_ZONE } from "../../client/src/framework/time/businessDay.js";
import { dayBounds, reconcile } from "./reconcileFulfillment.js";
import { readRecoveryMismatches } from "./fulfillmentRecoveryAlerts.js";

const recoveryCodes = new Set([
  "MISSING_EVENT", "EVENT_STATE_MISMATCH", "EVENT_LINK_MISMATCH",
  "OPERATION_DOCUMENT_MISMATCH", "REVERSAL_LINK_MISMATCH", "REVERSAL_DOCUMENT_MISMATCH"
]);

// Reconciliation covers the previous complete business day. Operation links
// describe the current state after that snapshot, not the historical day.
export async function dailyReport(db, config, startedAt = Date.now()) {
  const day = businessDate(dayStartMs(businessDate(startedAt)) - 1);
  const bounds = dayBounds(day, BUSINESS_TIME_ZONE);
  const { shipments, movements, differences } = await reconcile(db, bounds, config);
  const timeout = Math.min(config.queryTimeoutMs, config.transactionTimeoutMs, 20000);
  const recovery = await readRecoveryMismatches(db, timeout);
  if (![shipments, movements, differences].every(n => Number.isSafeInteger(n) && n >= 0) ||
      Object.entries(recovery).some(([code, n]) => !recoveryCodes.has(code) || !Number.isSafeInteger(n) || n < 1)) {
    throw new Error("Invalid reconciliation summary");
  }
  const status = differences || Object.keys(recovery).length ? "DIFFERENCES" : "CLEAR";
  return { version: 1, day, startedAt, status, shipments, movements, differences, recovery };
}
