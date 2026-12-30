import { httpClient } from "@/framework/http/HttpClient.js";
import { stocktakeBinLockMessage } from "@/components/inventory/stocktakeBinLockMessage.js";

export const service = { name: "inventory" };

async function write(path, { idempotencyKey, ...body } = {}, options = {}) {
  try {
    return await httpClient.post(path, { idempotent: true, idempotencyKey, body, ...options });
  } catch (error) {
    withStocktakeLockMessage(error);
  }
}

function withStocktakeLockMessage(error) {
  const message = stocktakeBinLockMessage(error, error);
  if (message) error.message = message;
  throw error;
}

function list(path, { page, rowsPerPage, filter, status, lockStatus, sortBy, descending, signal, ...filters } = {}) {
  const params = Object.fromEntries(Object.entries({
    page, pageSize: rowsPerPage, q: filter || undefined, status: status || undefined,
    ...(lockStatus ? { lockStatus } : {}), sortBy: sortBy || undefined, descending, ...filters
  }).filter(([, value]) => value !== undefined && value !== null && value !== ""));
  return httpClient.get(path, {
    params,
    signal
  }).then(({ items, total }) => ({ rows: items, rowsNumber: total }));
}

function report(path, { signal, ...filters } = {}) {
  const query = new URLSearchParams(Object.entries(filters)
    .filter(([, value]) => value !== undefined && value !== null && value !== ""));
  return httpClient.getBlob(`${path}?${query}`, { signal });
}

async function operationalReport(path, options) {
  try {
    return await report(path, options);
  } catch (error) {
    if (error.code === "INVENTORY_REPORT_TOO_LARGE") {
      throw new Error("匯出上限為 5,000 筆，請縮短日期範圍或選擇倉庫後再試。", { cause: error });
    }
    throw error;
  }
}

function stocktakeList(path, { page, rowsPerPage, signal, ...filters } = {}) {
  const params = Object.fromEntries(Object.entries({ page, pageSize: rowsPerPage, ...filters })
    .filter(([, value]) => value !== undefined && value !== null && value !== ""));
  return httpClient.get(path, { params, signal }).then(({ items, total, ...metadata }) =>
    ({ rows: items, rowsNumber: total, ...metadata }));
}

export default {
  downloadOpeningTemplate({ signal } = {}) { return httpClient.getBlob("/api/v1/inventory/opening/template", { signal }); },
  uploadOpening(file, { signal } = {}) {
    const body = new FormData();
    body.set("file", new File([file], file.name, { type: "text/csv" }));
    return httpClient.post("/api/v1/inventory/opening/upload", { body, signal });
  },
  listOpeningJobs({ page, rowsPerPage, signal } = {}) {
    return list("/api/v1/inventory/opening/jobs", { page, rowsPerPage, signal });
  },
  getOpening(id, { signal } = {}) { return httpClient.get(`/api/v1/inventory/opening/jobs/${id}`, { signal }); },
  getOpeningControl({ signal } = {}) { return httpClient.get("/api/v1/inventory/opening/control", { signal }); },
  async confirmOpening(id, body, { signal } = {}) {
    try {
      return await httpClient.post(`/api/v1/inventory/opening/jobs/${id}/confirm`, { body, signed: true, signal });
    } catch (error) {
      withStocktakeLockMessage(error);
    }
  },
  goLive(body, { signal } = {}) { return httpClient.post("/api/v1/inventory/go-live", { body, signed: true, signal }); },
  listStocktakes(options) { return stocktakeList("/api/v1/inventory/stocktakes", options); },
  getStocktake(id, { signal, scopePage, scopePageSize } = {}) {
    return httpClient.get(`/api/v1/inventory/stocktakes/${id}`, { params: { scopePage, scopePageSize }, signal });
  },
  listStocktakeLines(id, options) { return stocktakeList(`/api/v1/inventory/stocktakes/${id}/lines`, options); },
  listStocktakeAudit(id, options) { return stocktakeList(`/api/v1/inventory/stocktakes/${id}/audit`, options); },
  createStocktake(payload, { signal } = {}) { return write("/api/v1/inventory/stocktakes/create", payload, { signal }); },
  updateStocktake(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/update`, payload, { signal }); },
  startStocktake(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/start`, payload, { signal }); },
  saveStocktakeCounts(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/counts/save`, payload, { signal }); },
  addStocktakeLine(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/lines/add`, payload, { signal }); },
  readyStocktake(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/ready`, payload, { signal }); },
  postStocktake(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/post`, payload, { signed: true, signal }); },
  cancelStocktake(id, payload, { signal } = {}) { return write(`/api/v1/inventory/stocktakes/${id}/cancel`, payload, { signal }); },
  exportStocktake(id, { signal, ...filters } = {}) {
    const params = new URLSearchParams();
    for (const key of ["binId", "skuId", "lotId", "stockStatus", "progress", "variance", "q"]) {
      const value = filters[key];
      if (value !== undefined && value !== null && value !== "") params.set(key, value);
    }
    const query = params.toString();
    return httpClient.getBlob(`/api/v1/inventory/stocktakes/${id}/export${query ? `?${query}` : ""}`, { signal });
  },
  lookupSku(code, { signal } = {}) { return httpClient.get("/api/v1/inventory/sku-lookup", { params: { code }, signal }); },
  lookupSkuByBarcode(barcode, { signal } = {}) { return httpClient.get("/api/v1/inventory/sku-lookup", { params: { barcode }, signal }); },
  listTransfers({ filter, ...options } = {}) { return list("/api/v1/inventory/transfers", { ...options, number: filter || undefined }); },
  getTransfer(id, { signal } = {}) { return httpClient.get(`/api/v1/inventory/transfers/${id}`, { signal }); },
  createTransfer(payload) { return write("/api/v1/inventory/transfers/create", payload); },
  updateTransfer(id, payload) { return write(`/api/v1/inventory/transfers/${id}/update`, payload); },
  cancelTransfer(id, payload) { return write(`/api/v1/inventory/transfers/${id}/cancel`, payload); },
  dispatchTransfer(id, payload) { return write(`/api/v1/inventory/transfers/${id}/dispatch`, payload); },
  receiveTransfer(id, payload) { return write(`/api/v1/inventory/transfers/${id}/receive`, payload); },
  listWarehouses(options) { return list("/api/v1/inventory/warehouses", options); },
  getWarehouse(id, { signal } = {}) { return httpClient.get(`/api/v1/inventory/warehouses/${id}`, { signal }); },
  createWarehouse(payload) { return write("/api/v1/inventory/warehouses/create", payload); },
  updateWarehouse(id, payload) { return write(`/api/v1/inventory/warehouses/${id}/update`, payload); },
  deactivateWarehouse(id, payload) { return write(`/api/v1/inventory/warehouses/${id}/deactivate`, payload); },
  reactivateWarehouse(id, payload) { return write(`/api/v1/inventory/warehouses/${id}/reactivate`, payload); },
  deleteWarehouse(id, payload) { return write(`/api/v1/inventory/warehouses/${id}/delete`, payload, { signed: true }); },
  listBins(warehouseId, options) { return list(`/api/v1/inventory/warehouses/${warehouseId}/bins`, options); },
  getBin(warehouseId, binId, { signal } = {}) { return httpClient.get(`/api/v1/inventory/warehouses/${warehouseId}/bins/${binId}`, { signal }); },
  createBin(warehouseId, payload) { return write(`/api/v1/inventory/warehouses/${warehouseId}/bins/create`, payload); },
  updateBin(warehouseId, binId, payload) { return write(`/api/v1/inventory/warehouses/${warehouseId}/bins/${binId}/update`, payload); },
  deactivateBin(warehouseId, binId, payload) { return write(`/api/v1/inventory/warehouses/${warehouseId}/bins/${binId}/deactivate`, payload); },
  reactivateBin(warehouseId, binId, payload) { return write(`/api/v1/inventory/warehouses/${warehouseId}/bins/${binId}/reactivate`, payload); },
  deleteBin(warehouseId, binId, payload) { return write(`/api/v1/inventory/warehouses/${warehouseId}/bins/${binId}/delete`, payload, { signed: true }); },
  listStockAggregates(options) { return list("/api/v1/inventory/stocks/aggregates", options); },
  listStocks(options) { return list("/api/v1/inventory/stocks", options); },
  getStock(balanceId, { signal } = {}) { return httpClient.get(`/api/v1/inventory/stocks/${balanceId}`, { signal }); },
  getStockSummary(params, { signal } = {}) { return httpClient.get("/api/v1/inventory/stocks/summary", { params, signal }); },
  listLots(options) { return list("/api/v1/inventory/lots", options); },
  listExpiry(options) { return list("/api/v1/inventory/expiry", options); },
  listMovements(options) { return list("/api/v1/inventory/movements", options); },
  listValuation(options) { return stocktakeList("/api/v1/inventory/valuation", options); },
  exportValuation(options) { return report("/api/v1/inventory/valuation/export", options); },
  exportReservations(options) { return operationalReport("/api/v1/inventory/exports/reservations", options); },
  exportTransfers(options) { return operationalReport("/api/v1/inventory/exports/transfers", options); },
  exportExpiry(options) { return report("/api/v1/inventory/exports/expiry", options); },
  exportStocks(options) { return report("/api/v1/inventory/reports/stocks", options); },
  exportMovements(options) { return report("/api/v1/inventory/reports/movements", options); },
  getMovement(id, { signal } = {}) { return httpClient.get(`/api/v1/inventory/movements/${id}`, { signal }); },
  findOperationBySource(source, { signal } = {}) {
    return httpClient.get("/api/v1/inventory/operations/by-source", {
      params: { sourceModule: source.module, sourceDocumentType: source.documentType,
        sourceDocumentId: source.documentId, sourceLineId: source.lineId, sourceEventId: source.eventId }, signal
    });
  },
  postAdjustment(payload, { signal } = {}) { return write("/api/v1/inventory/adjustments", payload, { signed: true, ...(signal ? { signal } : {}) }); },
  postStatusTransfer(payload, { signal } = {}) { return write("/api/v1/inventory/status-transfers", payload, { signed: true, ...(signal ? { signal } : {}) }); },
  reverseMovement(id, payload, { signal } = {}) { return write(`/api/v1/inventory/movements/${id}/reverse`, payload, { signed: true, ...(signal ? { signal } : {}) }); },
  postBinMove(payload, { signal } = {}) { return write("/api/v1/inventory/bin-moves", payload, { signal }); },
  postIssue(payload) { return write("/api/v1/inventory/issues", payload); },
  listReservations(options) { return list("/api/v1/inventory/reservations", options); },
  getReservation(id, { signal } = {}) { return httpClient.get(`/api/v1/inventory/reservations/${id}`, { signal }); },
  createReservation(payload) { return write("/api/v1/inventory/reservations/create", payload); },
  releaseReservation(id, payload) { return write(`/api/v1/inventory/reservations/${id}/release`, payload); },
  cancelReservation(id, payload) { return write(`/api/v1/inventory/reservations/${id}/cancel`, payload); },
  listAllocationCandidates(id, { requestedQuantity, page, signal } = {}) {
    return httpClient.get(`/api/v1/inventory/reservations/${id}/allocation-candidates`, {
      params: { requestedQuantity, page }, signal
    });
  },
  createAllocation(id, payload) { return write(`/api/v1/inventory/reservations/${id}/allocations/create`, payload); },
  releaseAllocation(id, payload) { return write(`/api/v1/inventory/reservations/${id}/allocations/release`, payload); },
  reallocateAllocation(id, payload) { return write(`/api/v1/inventory/reservations/${id}/allocations/reallocate`, payload); }
};
