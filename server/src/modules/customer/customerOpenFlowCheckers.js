import { salesCustomerOpenFlowChecker } from "../sales/SalesCustomerOpenFlowChecker.js";
import { fulfillmentCustomerOpenFlowChecker } from "../fulfillment/FulfillmentCustomerOpenFlowChecker.js";
import { returnsCustomerOpenFlowChecker } from "../returns/ReturnsCustomerOpenFlowChecker.js";
import { arCustomerOpenFlowChecker } from "../ar/ArCustomerOpenFlowChecker.js";
import { CUSTOMER_APPROVAL_REQUEST_STATUSES } from "./CustomerApprovalService.js";
import { customerLifecycleConflict } from "./customerErrors.js";

const contract = "customer-open-flow-checker/v2";
// Module order and document order are also the transaction's lock order.
const required = [
  ["customer", ["activation_request"]],
  ["sales", ["quotation", "sales_order"]],
  ["fulfillment", ["fulfillment", "shipment"]],
  ["returns", ["customer_return"]],
  ["ar", ["credit_note", "invoice", "receipt", "refund"]]
];

const activationRequests = Object.freeze({
  contract, module: "customer", documentTypes: Object.freeze(["activation_request"]),
  async countOpenFlows(connection, customerId) {
    if (!Number.isSafeInteger(customerId) || customerId < 1) throw new TypeError("Invalid customer ID");
    const [rows] = await connection.query(
      "SELECT status, COUNT(*) AS total FROM customer_activation_requests WHERE customer_id = ? GROUP BY status FOR SHARE",
      [customerId]
    );
    let openCount = 0;
    for (const row of rows) {
      const total = typeof row.total === "string" && /^[1-9]\d*$/u.test(row.total) ? Number(row.total) : row.total;
      if (!CUSTOMER_APPROVAL_REQUEST_STATUSES.includes(row.status) || !Number.isSafeInteger(total) || total < 1) {
        throw new Error("Unknown Customer activation request state");
      }
      if (row.status === "pending") openCount += total;
    }
    return [{ documentType: "activation_request", openCount }];
  }
});

export function createCustomerOpenFlowCheckers() {
  return Object.freeze([
    activationRequests, salesCustomerOpenFlowChecker, fulfillmentCustomerOpenFlowChecker,
    returnsCustomerOpenFlowChecker, arCustomerOpenFlowChecker
  ]);
}

function matches(checker, module, types) {
  return checker?.contract === contract && checker.module === module && Object.isFrozen(checker) &&
    typeof checker.countOpenFlows === "function" && Array.isArray(checker.documentTypes) &&
    checker.documentTypes.length === types.length && types.every((type, i) => checker.documentTypes[i] === type);
}

export function inspectOpenFlowReadiness(checkers) {
  const providers = required.map(([id, types], i) => ({
    id, contract, status: matches(checkers?.[i], id, types) ? "READY" : "NOT_READY"
  }));
  const ready = Array.isArray(checkers) && checkers.length === required.length && providers.every(p => p.status === "READY");
  return { contract, status: ready ? "READY" : "NOT_READY", providers };
}

export function isCustomerLockConflict(error) {
  const cause = error?.code === "DATABASE_OPERATION_FAILED" ? error.cause : error;
  return cause?.errno === 1213 || cause?.errno === 1205 ||
    cause?.code === "ER_LOCK_DEADLOCK" || cause?.code === "ER_LOCK_WAIT_TIMEOUT";
}

export async function assertNoCustomerOpenFlows(connection, customerId, checkers) {
  const blockers = [];
  try {
    if (inspectOpenFlowReadiness(checkers).status !== "READY") throw new Error("Incomplete Customer checker set");
    for (const [i, [module, types]] of required.entries()) {
      const rows = await checkers[i].countOpenFlows(connection, customerId);
      if (!Array.isArray(rows) || rows.length !== types.length) throw new Error("Incomplete Customer flow counts");
      for (const documentType of types) {
        const row = rows.find(item => item.documentType === documentType);
        if (!Number.isSafeInteger(row?.openCount) || row.openCount < 0) throw new Error("Invalid Customer flow count");
        if (row.openCount > 0) blockers.push({ module, documentType });
      }
    }
  } catch (error) {
    if (isCustomerLockConflict(error)) throw error;
    throw customerLifecycleConflict("CUSTOMER_REFERENCE_CHECK_UNAVAILABLE", "客戶未結業務檢查暫時不可用，不能封存");
  }
  if (blockers.length) {
    throw customerLifecycleConflict("CUSTOMER_OPEN_FLOWS", "客戶仍有未結業務，不能封存", { blockers });
  }
}
