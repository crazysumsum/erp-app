import { inventoryError } from "./inventoryErrors.js";
import { lockInventoryCostPools, readInventoryCostInstallation, readLatestInventoryCosts } from "./inventoryCostLedger.js";
import { averageCost, formatInventoryCost, inboundCost, outboundCost, parseInventoryCost, receiptCost } from "./inventoryCostMath.js";

export const INVENTORY_UNIT_COST_PATTERN = "^\\d{1,15}(?:\\.\\d{1,4})?$";

const unitCostPattern = new RegExp(INVENTORY_UNIT_COST_PATTERN, "u");

export function normalizeInventoryUnitCost(value) {
  if (typeof value !== "string" || !unitCostPattern.test(value)) {
    throw inventoryError("INVENTORY_INPUT_INVALID", { field: "unitCostHkd" });
  }
  return formatInventoryCost(parseInventoryCost(value));
}

export function normalizeStocktakeCostInputs(value) {
  if (!Array.isArray(value) || value.length === 0) throw inventoryError("INVENTORY_INPUT_INVALID", { field: "unitCosts" });
  const seen = new Set();
  return value.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 2 || !Object.hasOwn(row, "unitCostHkd") ||
        !Object.hasOwn(row, "lineId") || !Number.isSafeInteger(row.lineId) || row.lineId <= 0 || seen.has(row.lineId)) {
      throw inventoryError("INVENTORY_INPUT_INVALID", { field: "unitCosts" });
    }
    seen.add(row.lineId);
    return { lineId: row.lineId, unitCostHkd: normalizeInventoryUnitCost(row.unitCostHkd) };
  }).sort((a, b) => a.lineId - b.lineId);
}

export function missingInventoryCost({ skuId, skuCode }) {
  return inventoryError("INVENTORY_COST_SOURCE_MISSING", { skuId: Number(skuId),
    ...(skuCode ? { skuCode } : {}) });
}

// Price each movement before any stock update. In a Stocktake with repeated
// SKUs, the immutable ledger follows the same line order as the movements.
export async function prepareInventoryVarianceCosts(tx, legs, at) {
  if (legs.length === 0 || !await readInventoryCostInstallation(tx)) return null;
  const pools = await lockInventoryCostPools(tx, legs.map(leg => leg.skuId), at);
  const candidates = legs.filter(leg => leg.delta > 0 && pools.get(String(leg.skuId)).quantity === 0n);
  const latest = await readLatestInventoryCosts(tx, pools, candidates.map(leg => String(leg.skuId)));
  const working = new Map();
  const entries = legs.map(leg => {
    const skuId = String(leg.skuId);
    const pool = working.get(skuId) ?? pools.get(skuId);
    const quantity = BigInt(Math.abs(leg.delta));
    let cost, source = "POOL", kind = "ADJUSTMENT_OUT";
    if (leg.delta < 0) {
      if (quantity > pool.quantity) throw missingInventoryCost({ skuId, skuCode: leg.skuCode });
      cost = outboundCost(pool, quantity);
    } else {
      kind = "ADJUSTMENT_IN";
      let value;
      if (pool.quantity > 0n) value = averageCost(pool.value, pool.quantity, quantity);
      else if (latest.has(skuId)) {
        source = "LAST_KNOWN";
        const last = latest.get(skuId);
        value = averageCost(last.value, last.quantity, quantity);
      } else {
        source = "ENTERED";
        const details = { field: "unitCostHkd", skuId: Number(skuId), skuCode: leg.skuCode,
          ...(leg.lineId === undefined ? {} : { lineId: leg.lineId }) };
        if (leg.unitCostHkd === undefined) throw inventoryError("INVENTORY_INPUT_INVALID", details);
        try {
          value = receiptCost(quantity, parseInventoryCost(leg.unitCostHkd), 1n);
        } catch (error) {
          if (error instanceof RangeError) throw inventoryError("INVENTORY_INPUT_INVALID", details);
          throw error;
        }
      }
      cost = inboundCost(pool, quantity, value);
    }
    latest.set(skuId, { quantity, value: cost.valueDelta < 0n ? -cost.valueDelta : cost.valueDelta });
    working.set(skuId, cost);
    return { ...cost, skuId, kind, source };
  });
  return { pools, entries };
}
