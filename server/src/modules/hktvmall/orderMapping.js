import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { formatSalesDecimal, parseSalesDecimal } from "../sales/salesMoneyMath.js";
import { quantityUnits } from "../sales/salesQuantityMath.js";

export function hongKongTime(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
}

export function platformTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,9})?$/.test(value)) return null;
  const ms = Date.parse(value.replace(" ", "T") + "+08:00");
  return ms >= 0 && hongKongTime(ms) === value.slice(0, 19) ? ms : null;
}

export function invalidOrder(code) {
  return new ApplicationError(code, { code, statusCode: 422 });
}

export function mergeEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) throw invalidOrder("EMPTY_ORDER");
  const groups = new Map();
  let total = 0n;
  for (const entry of entries) {
    const sku = entry?.skuId;
    if (typeof sku !== "string" || !sku || sku.trim() !== sku || [...sku].length > 190 || /[\p{Cc}\p{Cf}]/u.test(sku))
      throw invalidOrder("SKU_CODE_INVALID");
    const key = sku.toLowerCase();
    const group = groups.get(key) ?? { entry, units: 0n, amount: 0n };
    group.units += quantityUnits(entry.quantity);
    const amount = parseSalesDecimal(entry.totalPrice, 4, 14, "SALES_PRICE_INVALID");
    group.amount += amount;
    total += amount;
    groups.set(key, group);
  }
  if (groups.size > 100) throw invalidOrder("TOO_MANY_LINES");
  if (total >= 10n ** 18n) throw invalidOrder("SALES_PRICE_INVALID");
  const lines = Array.from(groups.values(), ({ entry, units, amount }) => {
    if (units % 1000000n || units >= 10n ** 20n) throw invalidOrder("SALES_QUANTITY_INVALID");
    const count = units / 1000000n;
    return { entry, quantity: count.toString(), unitSellingPrice: formatSalesDecimal((amount + count / 2n) / count, 4) };
  });
  return { lines, total: formatSalesDecimal(total, 4) };
}

export async function salesInput({ store, order, payload, database, items, context, signal }) {
  if (!order.platform_order_at) throw invalidOrder("SALES_DATE_INVALID");
  const { lines, total } = mergeEntries(payload.consignmentEntries);
  const [[settings]] = await database.query(
    "SELECT w.warehouse_code, p.code AS term FROM hktvmall_stores s JOIN inventory_warehouses w ON w.id=s.warehouse_id JOIN customers c ON c.id=s.customer_id LEFT JOIN payment_terms p ON p.id=c.default_payment_term_id AND p.status='ACTIVE' WHERE s.id=? AND s.version=? AND s.is_enabled=1 AND w.status='ACTIVE'",
    [store.id, store.version],
    { signal }
  );
  if (!settings) throw invalidOrder("STORE_SETUP_INVALID");
  const number = order.sub_order_number;
  const mapped = [];
  for (const { entry, quantity, unitSellingPrice } of lines) {
    signal.throwIfAborted();
    const sku = await items.ensureHktvmallSku({
      skuId: entry.skuId,
      nameZh: entry.skuNameZh,
      nameEn: entry.skuNameEn,
      brandZh: entry.brand,
      brandEn: entry.brandEn,
      unitPrice: entry.unitPrice,
      storeCode: store.store_code,
      subOrderNumber: number,
      categoryId: store.auto_sku_category_id,
      uomId: store.auto_sku_uom_id
    });
    mapped.push({ skuCode: sku.skuCode, salesUomCode: sku.salesUomCode, quantity, unitSellingPrice });
  }
  const key = "hktvmall:" + number + ":" + order.attempt_no;
  const warehouse = typeof payload.deliverToWarehouse === "string" ? payload.deliverToWarehouse : "";
  return {
    total,
    input: {
      schemaVersion: "1.0",
      channelIdentity: context,
      requestId: key,
      idempotencyKey: key,
      order: {
        externalOrderId: number,
        customerId: store.customer_id,
        fulfillmentWarehouseCode: settings.warehouse_code,
        orderDate: hongKongTime(order.platform_order_at).slice(0, 10),
        currencyCode: "HKD",
        paymentTermCode: settings.term,
        customerPoReference: number,
        notes: ["運單號 " + (order.tracking_id || "未提供"), "送貨倉 " + (warehouse || "未提供")].join("\n"),
        lines: mapped
      }
    }
  };
}
