const labels = {
  customerId: "客戶", currencyCode: "貨幣", paymentTermId: "付款條款",
  quotationDate: "報價日期", validUntil: "有效至", externalReference: "參考編號",
  fulfillmentWarehouseId: "履約倉庫", orderDate: "訂單日期", requestedDeliveryDate: "要求送貨日期",
  customerPoReference: "客戶 PO", notes: "備註", lines: "明細",
  skuId: "SKU", skuUomId: "銷售單位", quantity: "數量", unitSellingPrice: "售價", lineNote: "明細備註"
};

export function salesFormErrorDetails(details, message) {
  if (Array.isArray(details)) return details;
  if (!details?.field) return undefined;
  const path = details.field.replace(/^order\./u, "").replace(/\[(\d+)\]/gu, ".$1").replaceAll(".", "/");
  return [{ location: "body", path: `/${path}`, message }];
}

export function formatSalesFieldError(field, message) {
  const row = /^lines\.(\d+)(?:\.(\w+))?$/u.exec(field);
  if (row) {
    const name = labels[row[2]] ?? "明細";
    return `第 ${Number(row[1]) + 1} 行${name}：${message}`;
  }
  return `${Object.hasOwn(labels, field) ? labels[field] : "表單資料"}：${message}`;
}
