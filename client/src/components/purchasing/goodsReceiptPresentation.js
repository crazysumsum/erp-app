// 收貨單狀態文字及顏色（徽章一律連文字，§1.2）。
export const receiptStatusLabels = Object.freeze({ DRAFT: "草稿", CONFIRMED: "已確認", PARTIALLY_REVERSED: "部分沖銷", REVERSED: "已沖銷", CANCELLED: "已取消" });
export const receiptStatusColors = Object.freeze({ DRAFT: "grey", CONFIRMED: "positive", PARTIALLY_REVERSED: "warning", REVERSED: "negative", CANCELLED: "negative" });

export function duplicateDeliveryNoteWarning(warnings = []) {
  const duplicate = warnings.find((warning) => warning.code === "DUPLICATE_DELIVERY_NOTE");
  if (!duplicate) return null;
  const count = duplicate.count >= 5 ? "5 張或以上" : `${duplicate.count} 張`;
  return `同一供應商近 90 天已有 ${count}收貨單使用相同送貨單號。`;
}

export function expiryLifeRule(receipt, purchaseOrderLineId, businessReceiptDate = receipt.businessReceiptDate) {
  const preview = receipt.expiryPreview;
  const line = preview?.lines.find((candidate) => candidate.purchaseOrderLineId === purchaseOrderLineId);
  return line ? { minimumDays: line.minimumLifeDays, date: preview.date, businessReceiptDate } : null;
}

export function expiryLifeText(minimumDays, remainingDays, qualified = remainingDays >= minimumDays) {
  if (minimumDays == null) return "";
  const remaining = remainingDays == null ? "未確定" : `${remainingDays} 天`;
  const result = remainingDays == null ? "未能判定" : qualified ? "合格" : "不合格";
  return `最低收貨效期：${minimumDays} 天・實際剩餘：${remaining}・${result}`;
}

export function expiryLifePreviewText(rule, expiryDate) {
  if (!rule) return "";
  const remaining = (Date.parse(`${expiryDate}T00:00:00.000Z`) - Date.parse(`${rule.date}T00:00:00.000Z`)) / 86_400_000;
  if (!Number.isFinite(remaining)) return expiryLifeText(rule.minimumDays, null);
  const qualified = expiryDate >= rule.date && expiryDate >= rule.businessReceiptDate && remaining >= rule.minimumDays;
  return expiryLifeText(rule.minimumDays, remaining, qualified);
}
