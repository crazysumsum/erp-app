export const statusLabels = Object.freeze({ DRAFT: "草稿", PENDING_APPROVAL: "待審批", CONFIRMED: "已確認", PARTIALLY_RECEIVED: "部分收貨", FULLY_RECEIVED: "已全數收貨", CLOSED: "已結清", CANCELLED: "已取消" });
export const statusColors = Object.freeze({ DRAFT: "grey", PENDING_APPROVAL: "warning", CONFIRMED: "primary", PARTIALLY_RECEIVED: "primary", FULLY_RECEIVED: "positive", CLOSED: "positive", CANCELLED: "negative" });
export const riskLabels = Object.freeze({
  OVERDUE: { icon: "schedule", label: "逾期" }, OVER_RECEIVED: { icon: "warning", label: "超收" },
  ZERO_PRICE: { icon: "money_off", label: "零價" }, INACTIVE_MASTER: { icon: "report", label: "主檔未啟用" }
});
const masterStatusLabels = new Map([["active", "啟用中"], ["inactive", "已停用"], ["suspended", "已暫停"], ["archived", "已封存"], ["blocked", "已封鎖"]]);
const copyFieldLabels = Object.freeze({ paymentTermId: "付款條款", defaultReceivingWarehouseId: "預設收貨倉", orderingAddressId: "訂購地址", expectedDeliveryDate: "預計交貨日", buyerId: "採購員" });

/** §7.8：正式版本只限呢幾個狀態；Draft 只可以印水印版；其他唔准印。 */
export function printKind(status) {
  if (status === "DRAFT") return "draft";
  return ["CONFIRMED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"].includes(status) ? "formal" : null;
}
export function addressText(address) {
  return address ? [address.addressLine1, address.addressLine2, address.addressLine3, address.city, address.stateRegion, address.postalCode, address.countryCode].filter(Boolean).join(", ") : "未設定";
}
export function masterStatusLabel(status) {
  return masterStatusLabels.get(status) ?? status;
}
// 差異清單也包括只改了名稱或編碼的貨品。以 PO 行 ID 比對，讓同一 SKU 的多行可分別移除或結清。
export function skuWarnings(order, actions = [], lines = order?.lines) {
  const warnings = new Map();
  const receiving = ["CONFIRMED", "PARTIALLY_RECEIVED"].includes(order?.status);
  if (!receiving && !["DRAFT", "PENDING_APPROVAL"].includes(order?.status)) return warnings;

  let advice = "請移除此行，或取消整張單據";
  if (receiving) {
    advice = "如仍要收貨，須填寫貨品例外原因";
    const alternatives = [];
    if (actions.includes("withdrawConfirmation")) alternatives.push("撤回確認");
    if (actions.includes("cancel")) alternatives.push("取消採購單");
    if (actions.includes("closeRemaining")) alternatives.push("按「結清餘量」");
    if (alternatives.length) advice += `；不再收貨請${alternatives.join("或")}`;
  }
  const openIds = new Set(lines.filter((line) => !receiving || line.outstandingBaseQuantity !== "0").map((line) => line.id));
  for (const { lineId, skuStatus, itemStatus } of order.currentMasterDifferences?.lines ?? []) {
    if (!openIds.has(lineId) || (skuStatus === "active" && itemStatus === "active")) continue;
    const problem = skuStatus && itemStatus ? "此 SKU 已停用" : "此 SKU 資料不可用";
    warnings.set(lineId, `${problem}：${advice}。`);
  }
  return warnings;
}
export function warningText({ code, field, lineNumber }) {
  if (code === "SUPPLIER_NOT_PURCHASABLE") return "供應商目前不可採購；提交前請更換或恢復供應商。";
  if (code === "SKU_NOT_PURCHASABLE") return `第 ${lineNumber} 行的貨品目前不可採購；提交前請修正。`;
  if (code === "COPY_LINE_DROPPED") return `來源第 ${lineNumber} 行已不可採購，未有複製。`;
  return `${lineNumber ? `第 ${lineNumber} 行` : ""}${copyFieldLabels[field] ?? field}已不適用，已清除或改用目前值。`;
}
export function timestamp(value) {
  return new Intl.DateTimeFormat("zh-HK", { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "short" }).format(new Date(value));
}
