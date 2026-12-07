import { inventoryError } from "./inventoryErrors.js";

const numberPattern = /^ST-[1-9][0-9]{0,15}$/u;

export function visibleStocktakeNumber(value) {
  return typeof value === "string" && numberPattern.test(value) &&
    Number.isSafeInteger(Number(value.slice(3))) ? value : null;
}

export async function stocktakeBinLocked(tx, locked, blockers = locked.binLocks) {
  const error = inventoryError("BIN_LOCKED_BY_STOCKTAKE");
  // The locking read already orders by Bin ID. Report the first affected Bin.
  const first = blockers[0];
  const stocktakeId = Number(first.stocktake_id), binId = Number(first.bin_id);
  const count = new Set(blockers.map(row => Number(row.bin_id))).size;
  const binCode = locked.bins?.find(bin => Number(bin.id) === binId)?.bin_code ?? null;
  let stocktakeNumber = null;
  if (Number.isSafeInteger(stocktakeId) && stocktakeId > 0) {
    try {
      const [[owner]] = await tx.query("SELECT stocktake_number FROM inventory_stocktakes WHERE id = ?", [stocktakeId]);
      stocktakeNumber = visibleStocktakeNumber(owner?.stocktake_number);
    } catch {
      // A failed diagnostic read must still reject the original write.
    }
  }
  error.details = { stocktakeLock: { stocktakeId, stocktakeNumber, binId, binCode, count } };
  return error;
}
