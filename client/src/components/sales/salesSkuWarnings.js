// Only persisted lines have a master snapshot. Newly picked SKUs come from the saleable lookup.
export function salesSkuWarnings(document, lines = document?.lines ?? [], lifecycleOptions = []) {
  const skus = new Map((document?.currentMaster?.skus ?? []).map(sku => [sku?.skuId, sku]));
  const warnings = new Map();
  for (const line of lines) {
    if (line.id == null) continue;
    const sku = skus.get(line.skuId);
    if (sku?.skuStatus === "active" && sku.itemStatus === "active") continue;
    const reason = sku?.skuStatus && sku.itemStatus ? "此 SKU 已停用" : "此 SKU 資料不可用";
    let guidance = "";
    if (document.status === "DRAFT") guidance = "：請移除此行，或取消整張單據。";
    if (document.status === "ISSUED") guidance = "：請在轉單時移除此行，或取消報價。";
    if (["CONFIRMED", "PARTIALLY_FULFILLED"].includes(document.status)) {
      guidance = "，系統不會為此行出貨或收貨";
      if (lifecycleOptions.length) guidance += "：請聯絡貨品主管重新啟用，或" + lifecycleOptions.join("，或");
      guidance += "。";
    }
    warnings.set(line.id, reason + guidance);
  }
  return warnings;
}
