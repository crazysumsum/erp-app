const projectedLocks = new WeakMap();

export function stocktakeBinLockMessage(error, projectedError) {
  if (error?.status !== 409 || error.code !== "BIN_LOCKED_BY_STOCKTAKE") return null;
  let lock = projectedLocks.get(error);
  if (!lock) {
    const details = error.details, reference = details?.stocktakeLock;
    if (!reference || Object.keys(details).length !== 1 || Object.keys(reference).length !== 3 ||
        !["stocktakeNumber", "binCode", "count"].every(key => Object.hasOwn(reference, key))) return null;
    const { stocktakeNumber, binCode, count } = reference;
    if (typeof stocktakeNumber !== "string" || !/^ST-[1-9][0-9]{0,15}$/u.test(stocktakeNumber) ||
        !Number.isSafeInteger(Number(stocktakeNumber.slice(3))) ||
        typeof binCode !== "string" || binCode.length === 0 || [...binCode].length > 50 || /\p{Cc}/u.test(binCode) ||
        !Number.isSafeInteger(count) || count < 1) return null;
    lock = { stocktakeNumber, binCode, count };
  }
  projectedLocks.set(projectedError, lock);
  const extraBins = lock.count > 1 ? `本次有 ${lock.count} 個庫位因盤點鎖定。` : "";
  return `庫位 ${lock.binCode} 正在盤點 ${lock.stocktakeNumber}，暫時不能異動。${extraBins}請到盤點管理查詢，待盤點過帳或取消後再試`;
}
