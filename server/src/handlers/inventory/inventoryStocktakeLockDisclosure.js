import { assertActorFresh } from "../../modules/authorization/directoryLookups.js";
import { visibleStocktakeNumber } from "../../modules/inventory/inventoryStocktakeBinLock.js";

export async function discloseInventoryStocktakeLock(error, req, database) {
  const lock = error?.details?.stocktakeLock;
  if (error?.code !== "BIN_LOCKED_BY_STOCKTAKE" || !lock) return error;
  const claims = req.auth?.claims, actorId = Number(claims?.sub), signal = req.requestTimeout?.signal;
  if (!Number.isSafeInteger(actorId) || actorId <= 0) return error;
  try {
    signal?.throwIfAborted();
    const current = await database.withTransaction(tx => assertActorFresh(tx, {
      actorId, claimedRoles: claims.roles, claimedPermissions: claims.permissions
    }), { signal });
    signal?.throwIfAborted();
    const stocktakeNumber = visibleStocktakeNumber(lock.stocktakeNumber);
    if (current.username && current.permissions.includes("inventory.view") && stocktakeNumber) {
      error.publicDetails = { stocktakeLock: { stocktakeNumber, binCode: lock.binCode, count: lock.count } };
    }
  } catch {
    // Do not disclose an optional reference when current permission cannot be proved.
  }
  return error;
}

export function withInventoryStocktakeLockDisclosure(work, req, database) {
  return work.catch(async error => { throw await discloseInventoryStocktakeLock(error, req, database); });
}
