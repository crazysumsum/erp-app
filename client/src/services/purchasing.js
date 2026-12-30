import { httpClient } from "@/framework/http/HttpClient.js";

export const service = { name: "purchasing" };
const write = (path, body, options = {}) => httpClient.post(path, { idempotent: true, idempotencyKey: body.eventId, body, ...options });
const receiving = (path, params, signal) => httpClient.get(`/api/v1/receiving-lookups/${path}`, { params, signal }).then(({ items }) => items);
const lookup = (kind, { signal, ...params } = {}) => httpClient.get(`/api/v1/purchasing-lookups/${kind}`, { params, signal }).then(({ items }) => items);

function exportCsv(path, { signal, ...query }) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const item of [value].flat()) {
      if (item !== undefined && item !== null && item !== "") params.append(key, item);
    }
  }
  return httpClient.getBlob(`/api/v1/${path}/export?${params}`, { signal });
}

export default {
  async lookupSuppliers({ skuId, q, signal } = {}) {
    if (skuId) {
      try {
        const { items } = await httpClient.get(`/api/v1/supplier-lookups/for-sku/${skuId}`, { params: { q, pageSize: 100 }, signal });
        return items;
      } catch (error) {
        // A saved draft can still reference a SKU that has since become unavailable for purchase.
        if (!["SKU_NOT_FOUND", "SKU_NOT_USABLE"].includes(error.code)) throw error;
      }
    }
    return lookup("suppliers", { q, signal });
  },
  getSupplierDefaults(id, { signal } = {}) { return httpClient.get(`/api/v1/purchasing-lookups/suppliers/${id}/defaults`, { signal }); },
  getSupplierSuggestion(id, skuId, { signal } = {}) {
    return httpClient.get(`/api/v1/purchasing-lookups/suppliers/${id}/suggestion`, { params: { skuId }, signal }).then(({ suggestion }) => suggestion);
  },
  listOrderingAddresses(id, { signal, ...params } = {}) {
    return httpClient.get(`/api/v1/purchasing-lookups/suppliers/${id}/ordering-addresses`, { params, signal });
  },
  lookupSkus(query) { return lookup("skus", query); },
  lookupCurrencies(query) { return lookup("currencies", query); },
  lookupPaymentTerms(query) { return lookup("payment-terms", query); },
  lookupWarehouses(query) { return lookup("warehouses", query); },
  lookupBuyers(query) { return lookup("buyers", query); },
  listPurchaseOrders({ rowsPerPage, filter, signal, outstandingOnly = false, ...query } = {}) {
    const params = Object.fromEntries(Object.entries({ ...query, pageSize: rowsPerPage ?? query.pageSize, q: filter ?? query.q })
      .filter(([, value]) => value !== undefined && value !== null && value !== ""));
    const path = outstandingOnly ? "/api/v1/purchase-orders/outstanding" : "/api/v1/purchase-orders";
    return httpClient.get(path, { params, signal }).then(({ items, total }) => ({ rows: items, rowsNumber: total }));
  },
  exportPurchaseOrders(query = {}) { return exportCsv("purchase-orders", query); },
  exportGoodsReceipts(query = {}) { return exportCsv("goods-receipts", query); },
  getPurchaseOrder(id, { signal } = {}) { return httpClient.get(`/api/v1/purchase-orders/${id}`, { signal }); },
  listPurchaseOrderAudit(id, { page } = {}) {
    return httpClient.get(`/api/v1/purchase-orders/${id}/audit-logs`, { params: { page } });
  },
  createPurchaseOrder(payload) { return write("/api/v1/purchase-orders/create", payload); },
  updatePurchaseOrder(id, payload) { return write(`/api/v1/purchase-orders/${id}/update`, payload); },
  submitPurchaseOrder(id, payload) { return write(`/api/v1/purchase-orders/${id}/submit`, payload); },
  copyPurchaseOrder(id, payload) { return write(`/api/v1/purchase-orders/${id}/copy`, payload); },
  withdrawPurchaseOrderConfirmation(id, payload) { return write(`/api/v1/purchase-orders/${id}/confirmation/withdraw`, payload); },
  cancelPurchaseOrder(id, payload) { return write(`/api/v1/purchase-orders/${id}/cancel`, payload); },
  closePurchaseOrderRemaining(id, payload) { return write(`/api/v1/purchase-orders/${id}/close-remaining`, payload); },
  // 回 { requireApproval, items }：提交對話框要知審批開唔開（HD-022 a）。
  lookupApprovers({ signal, ...params } = {}) { return httpClient.get("/api/v1/purchasing-lookups/approvers", { params, signal }); },
  listMyApprovals({ rowsPerPage, filter, signal, page, supplierId } = {}) {
    const params = Object.fromEntries(Object.entries({ page, pageSize: rowsPerPage, q: filter, supplierId }).filter(([, value]) => value !== undefined && value !== null && value !== ""));
    return httpClient.get("/api/v1/purchase-order-approvals/mine", { params, signal }).then(({ items, total }) => ({ rows: items, rowsNumber: total }));
  },
  approvePurchaseOrder(id, payload) { return write(`/api/v1/purchase-orders/${id}/approval/approve`, payload); },
  rejectPurchaseOrder(id, payload) { return write(`/api/v1/purchase-orders/${id}/approval/reject`, payload); },
  withdrawPurchaseOrderApproval(id, payload) { return write(`/api/v1/purchase-orders/${id}/approval/withdraw`, payload); },
  getSettings({ signal } = {}) { return httpClient.get("/api/v1/purchasing-settings", { signal }); },
  // jwt-device-password：要裝置簽章（§6.2）。
  updateSettings(payload) { return write("/api/v1/purchasing-settings/update", payload, { signed: true }); },
  // 收貨（TASK-029／032／033）：寫入用 eventId 做 Idempotency-Key；結果不明時用 getOperationByEvent 查，唔好換 eventId。
  listGoodsReceipts({ rowsPerPage, signal, ...query } = {}) {
    const params = Object.fromEntries(Object.entries({ ...query, pageSize: rowsPerPage ?? query.pageSize })
      .filter(([, value]) => value !== undefined && value !== null && value !== ""));
    return httpClient.get("/api/v1/goods-receipts", { params, signal }).then(({ items, total }) => ({ rows: items, rowsNumber: total }));
  },
  getGoodsReceipt(id, { signal } = {}) { return httpClient.get(`/api/v1/goods-receipts/${id}`, { signal }); },
  createGoodsReceipt(payload) { return write("/api/v1/goods-receipts/create", payload); },
  updateGoodsReceipt(id, payload) { return write(`/api/v1/goods-receipts/${id}/update`, payload); },
  cancelGoodsReceipt(id, payload) { return write(`/api/v1/goods-receipts/${id}/cancel`, payload); },
  confirmGoodsReceipt(id, payload) { return write(`/api/v1/goods-receipts/${id}/confirm`, payload); },
  previewGoodsReceiptReversal(id, { signal } = {}) { return httpClient.get(`/api/v1/goods-receipts/${id}/reversals/preview`, { signal }); },
  reverseGoodsReceipt(id, payload) { return write(`/api/v1/goods-receipts/${id}/reversals/create`, payload, { signed: true }); },
  getOperationByEvent(eventId, { signal } = {}) { return httpClient.get(`/api/v1/purchasing-operations/by-event/${eventId}`, { signal }); },
  lookupReceivablePurchaseOrders({ signal, ...params } = {}) { return receiving("purchase-orders", params, signal); },
  lookupReceiptBarcode(id, barcode, { signal } = {}) { return receiving(`purchase-orders/${id}/barcode`, { barcode }, signal); },
  lookupReceivingWarehouses({ signal } = {}) { return receiving("warehouses", {}, signal); },
  lookupReceivingBins(warehouseId, { signal } = {}) { return receiving(`warehouses/${warehouseId}/bins`, {}, signal); }
};
