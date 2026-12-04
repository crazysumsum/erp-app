import { ItemLookupService } from "../item/ItemLookupService.js";
import { SupplierRelationService } from "../supplier/SupplierRelationService.js";
import { supplierConflict, supplierImportError } from "../supplier/supplierErrors.js";

const SOURCE_TYPE = "goods_receipt";
const PAGE_SIZE = 100;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const readSource = `
  SELECT gr.id AS receipt_id, line.id AS line_id, gr.supplier_id, gr.confirmed_at,
         po_line.sku_id, po_line.purchase_sku_uom_id, po_line.supplier_item_code_snapshot
    FROM goods_receipt_lines line
    JOIN goods_receipts gr ON gr.id = line.goods_receipt_id AND gr.purchase_order_id = line.purchase_order_id
    JOIN purchase_orders po ON po.id = gr.purchase_order_id AND po.supplier_id = gr.supplier_id
    JOIN purchase_order_lines po_line ON po_line.id = line.purchase_order_line_id
      AND po_line.purchase_order_id = po.id AND po_line.sku_id = line.sku_id
   WHERE gr.status IN ('CONFIRMED', 'PARTIALLY_REVERSED', 'REVERSED')
     AND gr.confirmed_at IS NOT NULL AND gr.confirm_event_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM goods_receipt_details detail
        WHERE detail.goods_receipt_id = gr.id AND detail.goods_receipt_line_id = line.id
          AND detail.confirmed_at = gr.confirmed_at AND detail.inventory_movement_id IS NOT NULL
     )`;

function commandFrom(row) {
  const sourceId = Number(row.receipt_id), sourceLineId = Number(row.line_id);
  return {
    eventId: `goods_receipt:${sourceId}:${sourceLineId}`, sourceType: SOURCE_TYPE, sourceId, sourceLineId,
    supplierId: Number(row.supplier_id), skuId: Number(row.sku_id),
    purchaseSkuUomId: Number(row.purchase_sku_uom_id), supplierItemCode: row.supplier_item_code_snapshot,
    suppliedAt: Number(row.confirmed_at)
  };
}

async function verifySource(connection, command) {
  let row;
  try {
    [[row]] = await connection.query(`${readSource} AND gr.id = ? AND line.id = ?`, [command.sourceId, command.sourceLineId]);
  } catch {
    throw supplierImportError("SUPPLIER_SUPPLY_SOURCE_UNAVAILABLE", 503, "目前無法核實供貨來源，請稍後再試");
  }
  const expected = row && commandFrom(row);
  if (expected) expected.supplierItemCode = expected.supplierItemCode.trim();
  if (!expected || Object.entries(expected).some(([field, value]) => command[field] !== value)) {
    throw supplierConflict("SUPPLIER_SUPPLY_INVALID", "供貨記錄與已確認的收貨來源不符");
  }
}

export class PurchasingSupplyProjectionService {
  constructor({ database, logger, time }) {
    this.database = database;
    const projectionLogger = {
      async error(...args) {
        try { await logger.error(...args); } catch {
          // Supplier logging is best effort and must never reject after the receipt commits.
        }
      }
    };
    this.relations = new SupplierRelationService({ database, logger: projectionLogger, time,
      items: new ItemLookupService({ database, logger, time }), verifySource });
  }

  async projectReceipt(receiptId) {
    const [rows] = await this.database.query(`${readSource} AND gr.id = ? ORDER BY line.id`, [receiptId]);
    for (const row of rows) await this.#record(commandFrom(row));
  }

  async reconcile({ apply = false, confirmedSince = 0, onMissing = () => {} } = {}) {
    const counts = { missing: 0, applied: 0, alreadyRecorded: 0, failed: 0 };
    let cursor = 0;
    for (;;) {
      const [rows] = await this.database.query(`${readSource} AND line.id > ? AND gr.confirmed_at >= ? ORDER BY line.id LIMIT ?`,
        [cursor, confirmedSince, PAGE_SIZE]);
      if (!rows.length) return counts;
      const commands = rows.map(commandFrom);
      cursor = commands.at(-1).sourceLineId;
      const recorded = await this.relations.findRecordedSupplySources({ sourceType: SOURCE_TYPE,
        sources: commands.map(({ sourceId, sourceLineId }) => ({ sourceId, sourceLineId })) });
      const recordedKeys = new Set(recorded.map(({ sourceId, sourceLineId }) => `${sourceId}:${sourceLineId}`));
      for (const command of commands) {
        const { sourceId, sourceLineId } = command;
        if (recordedKeys.has(`${sourceId}:${sourceLineId}`)) {
          counts.alreadyRecorded += 1;
          continue;
        }
        counts.missing += 1;
        onMissing({ sourceId, sourceLineId });
        if (apply) counts[await this.#record(command)] += 1;
      }
    }
  }

  async #record(command) {
    try {
      const result = await this.relations.recordSupply(command);
      return result.replayed ? "alreadyRecorded" : "applied";
    } catch {
      // recordSupply logs the source and error code. Reconciliation can recover from the committed GR.
      return "failed";
    }
  }
}

export async function reconcileRecentPurchasingSupply({ database, logger, time }) {
  const projection = new PurchasingSupplyProjectionService({ database, time, logger: { error() {} } });
  const counts = await projection.reconcile({ apply: true, confirmedSince: Math.max(0, time.nowMs() - THIRTY_DAYS_MS) });
  if (counts.failed) {
    await logger.warn("purchasing.supply.startup_incomplete", "Some recent supply records could not be restored", counts);
  }
  return counts;
}
