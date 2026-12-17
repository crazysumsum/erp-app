const OPEN = { quotation: new Set(["DRAFT", "ISSUED"]), order: new Set(["DRAFT", "CONFIRMING", "CONFIRMED", "PARTIALLY_FULFILLED"]) };
const HISTORICAL = { quotation: new Set(["EXPIRED", "CONVERTED", "CANCELLED"]), order: new Set(["COMPLETED", "CLOSED", "CANCELLED"]) };

export function isOpenSalesDocument(kind, status) {
  if (OPEN[kind]?.has(status)) return true;
  if (HISTORICAL[kind]?.has(status)) return false;
  throw new Error("Unclassified Sales impact status");
}
