import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/framework/http/HttpClient.js", () => ({
  httpClient: { get: vi.fn(), post: vi.fn() }
}));

import { httpClient } from "@/framework/http/HttpClient.js";
import { ERROR_CODE_MESSAGES } from "@/framework/http/errorMessages.js";
import inventoryService, { service } from "@/services/inventory.js";

describe("inventory service", () => {
  beforeEach(() => vi.resetAllMocks());

  it("posts the complete Bin Move with its key, unsigned JWT and unchanged line versions", async () => {
    const signal = new AbortController().signal;
    const source = { module: "INVENTORY", documentType: "BIN_MOVE", documentId: "doc", lineId: "", eventId: "event" };
    const lines = [
      { sourceBalanceId: 7, destinationBinId: 2, quantity: 2, expectedSourceVersion: 3, expectedDestinationVersion: null },
      { sourceBalanceId: 7, destinationBinId: 3, quantity: 1, expectedSourceVersion: 3, expectedDestinationVersion: 4 }
    ];
    const receipt = { status: "POSTED", operationId: 10, movementGroupId: "3039d782-64b6-4bae-89f8-cdc69f54c8ec", lineCount: 2 };
    httpClient.post.mockResolvedValueOnce(receipt);
    await expect(inventoryService.postBinMove({ source, warehouseId: 1, lines, idempotencyKey: "one-key" }, { signal })).resolves.toEqual(receipt);
    expect(httpClient.post.mock.calls).toEqual([["/api/v1/inventory/bin-moves", {
      idempotent: true, idempotencyKey: "one-key", signal, body: { source, warehouseId: 1, lines }
    }]]);
  });

  it("UI033-SIGNED-INTENT signs all three high-risk routes with explicit keys and strict business bodies", async () => {
    const source = { module: "INVENTORY", documentType: "ADJUSTMENT", documentId: "doc", lineId: "", eventId: "event" };
    const payload = { source, quantity: 3, reasonText: "盤點差異", password: "one-use", idempotencyKey: "fixed-key" };
    await inventoryService.postAdjustment(payload);
    await inventoryService.postStatusTransfer(payload);
    await inventoryService.reverseMovement(7, payload);
    expect(httpClient.post.mock.calls).toEqual([
      ["/api/v1/inventory/adjustments", { idempotent: true, idempotencyKey: "fixed-key", signed: true, body: { source, quantity: 3, reasonText: "盤點差異", password: "one-use" } }],
      ["/api/v1/inventory/status-transfers", { idempotent: true, idempotencyKey: "fixed-key", signed: true, body: { source, quantity: 3, reasonText: "盤點差異", password: "one-use" } }],
      ["/api/v1/inventory/movements/7/reverse", { idempotent: true, idempotencyKey: "fixed-key", signed: true, body: { source, quantity: 3, reasonText: "盤點差異", password: "one-use" } }]
    ]);
    expect(payload.idempotencyKey).toBe("fixed-key");
  });

  it("UI033-UNKNOWN-QUERY reads the full exact source and preserves null as unresolved", async () => {
    const source = { module: "INVENTORY", documentType: "REVERSAL", documentId: "doc", lineId: "", eventId: "event" };
    httpClient.get.mockResolvedValue(null);
    await expect(inventoryService.findOperationBySource(source, { signal: "query-signal" })).resolves.toBeNull();
    expect(httpClient.get).toHaveBeenCalledWith("/api/v1/inventory/operations/by-source", {
      params: { sourceModule: source.module, sourceDocumentType: source.documentType,
        sourceDocumentId: source.documentId, sourceLineId: source.lineId, sourceEventId: source.eventId }, signal: "query-signal"
    });
    expect(httpClient.post).not.toHaveBeenCalled();
  });

  it("UI033-AUTH forwards cancellation for all high-risk attempts without changing signed bodies", async () => {
    const signal = new AbortController().signal;
    const payload = { quantity: 1, password: "transient", idempotencyKey: "original" };
    await inventoryService.postAdjustment(payload, { signal });
    await inventoryService.postStatusTransfer(payload, { signal });
    await inventoryService.reverseMovement(7, payload, { signal });
    for (const [, options] of httpClient.post.mock.calls) {
      expect(options.signal).toBe(signal);
      expect(options.signed).toBe(true);
      expect(options.idempotencyKey).toBe("original");
      expect(options.body).toEqual({ quantity: 1, password: "transient" });
    }
  });

  it("UI033-RETRY only sends caller-explicit attempts without changing original guards, source or key", async () => {
    const conflict = Object.assign(new Error("stale"), { code: "VERSION_CONFLICT" });
    const source = { module: "INVENTORY", documentType: "REVERSAL", documentId: "doc", lineId: "", eventId: "event" };
    const payload = { source, expectedBalances: [{ balanceId: 2, expectedVersion: 4 }], reasonText: "錯誤沖銷", idempotencyKey: "fixed" };
    httpClient.post.mockRejectedValueOnce(conflict).mockResolvedValueOnce({ operationId: 10 });
    await expect(inventoryService.reverseMovement(7, { ...payload, password: "first-entry" })).rejects.toBe(conflict);
    expect(httpClient.post).toHaveBeenCalledTimes(1);
    await inventoryService.reverseMovement(7, { ...payload, password: "fresh-entry" });
    expect(httpClient.post.mock.calls.map(([, options]) => options.idempotencyKey)).toEqual(["fixed", "fixed"]);
    expect(httpClient.post.mock.calls.map(([, options]) => options.body.expectedBalances)).toEqual([payload.expectedBalances, payload.expectedBalances]);
    expect(payload).not.toHaveProperty("password");
  });

  it("UI033-RECONCILE returns original flattened operation results without guessing POST result shape", async () => {
    const original = { operationId: 10, resultType: "MOVEMENT_GROUP", resultId: "group-21", resultSummary: { quantity: 3, baseUomId: 1, lineCount: 2 }, completedAt: 10 };
    httpClient.get.mockResolvedValue(original);
    await expect(inventoryService.findOperationBySource({ module: "INVENTORY", documentType: "STATUS_TRANSFER", documentId: "doc", lineId: "", eventId: "event" })).resolves.toBe(original);
    expect(httpClient.post).not.toHaveBeenCalled();
  });

  it("reads exact Code and Transfer filters without sending an unsupported q parameter", async () => {
    httpClient.get.mockResolvedValueOnce({ skuId: 12 }).mockResolvedValueOnce({ items: [{ id: 7 }], total: 1 }).mockResolvedValueOnce({ id: 7 });
    await inventoryService.lookupSku(" SKU-%_ ", { signal: "lookup-signal" });
    await expect(inventoryService.listTransfers({ page: 2, rowsPerPage: 20, filter: "TR-7", status: "DRAFT", signal: "list-signal" })).resolves.toEqual({ rows: [{ id: 7 }], rowsNumber: 1 });
    await inventoryService.getTransfer(7, { signal: "detail-signal" });
    expect(httpClient.get.mock.calls).toEqual([
      ["/api/v1/inventory/sku-lookup", { params: { code: " SKU-%_ " }, signal: "lookup-signal" }],
      ["/api/v1/inventory/transfers", { params: { page: 2, pageSize: 20, number: "TR-7", status: "DRAFT" }, signal: "list-signal" }],
      ["/api/v1/inventory/transfers/7", { signal: "detail-signal" }]
    ]);
  });
  it("forwards all five Transfer writes with strict bodies, versions and intent keys", async () => {
    const body = { source: { eventId: "event" }, version: 2, lines: [{ id: 4, quantity: 3, destinationBinId: 9 }], idempotencyKey: "intent" };
    for (const action of ["create", "update", "cancel", "dispatch", "receive"]) {
      if (action === "create") await inventoryService.createTransfer(body);
      else await inventoryService[`${action}Transfer`](7, body);
      expect(httpClient.post.mock.calls.at(-1)).toEqual([`/api/v1/inventory/transfers/${action === "create" ? "create" : `7/${action}`}`, {
        idempotent: true, idempotencyKey: "intent", body: { source: body.source, version: 2, lines: body.lines }
      }]);
    }
  });

  it("declares its registry name and maps master lists to DataTable shape", async () => {
    expect(service.name).toBe("inventory");
    httpClient.get.mockResolvedValue({ items: [{ id: 3 }], total: 1 });

    await expect(inventoryService.listWarehouses({
      page: 2, rowsPerPage: 50, filter: "MAIN", status: "ACTIVE",
      sortBy: "name", descending: true, signal: "signal"
    })).resolves.toEqual({ rows: [{ id: 3 }], rowsNumber: 1 });
    expect(httpClient.get).toHaveBeenCalledWith("/api/v1/inventory/warehouses", {
      params: { page: 2, pageSize: 50, q: "MAIN", status: "ACTIVE", sortBy: "name", descending: true },
      signal: "signal"
    });
  });

  it("passes Warehouse ownership, lock filters and cancellation on Bin reads", async () => {
    httpClient.get.mockResolvedValue({ items: [], total: 0 });
    await inventoryService.listBins(4, {
      page: 1, rowsPerPage: 20, filter: "A", status: "INACTIVE",
      lockStatus: "LOCKED", sortBy: "code", descending: false, signal: "signal"
    });
    await inventoryService.getBin(4, 9, { signal: "detail-signal" });

    expect(httpClient.get.mock.calls).toEqual([
      ["/api/v1/inventory/warehouses/4/bins", {
        params: { page: 1, pageSize: 20, q: "A", status: "INACTIVE", lockStatus: "LOCKED", sortBy: "code", descending: false },
        signal: "signal"
      }],
      ["/api/v1/inventory/warehouses/4/bins/9", { signal: "detail-signal" }]
    ]);
  });

  it("passes inquiry filters and cancellation without leaking empty query values", async () => {
    httpClient.get.mockResolvedValue({ items: [{ sku: { skuId: 3 } }], total: 1 });

    await expect(inventoryService.listStockAggregates({
      page: 2, rowsPerPage: 50, filter: "SKU-3", warehouseId: "1", binId: "",
      status: "AVAILABLE", availability: "ZERO_ATP", expiryState: "WITHIN_DAYS",
      withinDays: 30, sortBy: "skuCode", descending: false, signal: "aggregate-signal"
    })).resolves.toEqual({ rows: [{ sku: { skuId: 3 } }], rowsNumber: 1 });

    expect(httpClient.get).toHaveBeenCalledWith("/api/v1/inventory/stocks/aggregates", {
      params: {
        page: 2, pageSize: 50, q: "SKU-3", warehouseId: "1", status: "AVAILABLE",
        availability: "ZERO_ATP", expiryState: "WITHIN_DAYS", withinDays: 30,
        sortBy: "skuCode", descending: false
      },
      signal: "aggregate-signal"
    });
  });

  it("makes every write idempotent, strips a caller key from strict bodies and signs deletes only", async () => {
    await inventoryService.createWarehouse({ warehouseCode: "MAIN", warehouseName: "Main", idempotencyKey: "create-main" });
    await inventoryService.deactivateWarehouse(3, { version: 2, reason: "Close location", password: "pw" });
    await inventoryService.deleteBin(3, 9, { version: 4, reason: "Remove unused bin", password: "pw", idempotencyKey: "delete-bin" });

    expect(httpClient.post.mock.calls).toEqual([
      ["/api/v1/inventory/warehouses/create", {
        idempotent: true, idempotencyKey: "create-main", body: { warehouseCode: "MAIN", warehouseName: "Main" }
      }],
      ["/api/v1/inventory/warehouses/3/deactivate", {
        idempotent: true, body: { version: 2, reason: "Close location", password: "pw" }
      }],
      ["/api/v1/inventory/warehouses/3/bins/9/delete", {
        idempotent: true, idempotencyKey: "delete-bin", signed: true,
        body: { version: 4, reason: "Remove unused bin", password: "pw" }
      }]
    ]);
  });

  it("sends Reservation create with the same intent key and without client-side ATP calculation", async () => {
    const payload = {
      source: { module: "SALES", documentType: "SALES_ORDER", documentId: "SO-1", eventId: "reserve-1" },
      skuId: 4, warehouseId: 2, quantity: 7, purpose: "SALE", minimumRemainingDays: 10,
      idempotencyKey: "reservation-intent-1"
    };
    await inventoryService.createReservation(payload);
    expect(httpClient.post).toHaveBeenCalledWith("/api/v1/inventory/reservations/create", {
      idempotent: true, idempotencyKey: "reservation-intent-1",
      body: { source: payload.source, skuId: 4, warehouseId: 2, quantity: 7, purpose: "SALE", minimumRemainingDays: 10 }
    });
  });

  it("sends Reservation release and cancel with path ownership and an intent key", async () => {
    const source = { module: "SALES", documentType: "SALES_ORDER", documentId: "SO-1", eventId: "change-1" };
    await inventoryService.releaseReservation(7, { source, version: 2, quantity: 3, idempotencyKey: "release-1" });
    await inventoryService.cancelReservation(7, { source, version: 3, idempotencyKey: "cancel-1" });
    expect(httpClient.post.mock.calls).toEqual([
      ["/api/v1/inventory/reservations/7/release", {
        idempotent: true, idempotencyKey: "release-1", body: { source, version: 2, quantity: 3 }
      }],
      ["/api/v1/inventory/reservations/7/cancel", {
        idempotent: true, idempotencyKey: "cancel-1", body: { source, version: 3 }
      }]
    ]);
  });

  it("forwards allocation candidate quantity and cancellation without calculating a rank", async () => {
    httpClient.get.mockResolvedValue({ reservationId: 7, items: [{ rank: 1, balanceId: 3 }] });
    await expect(inventoryService.listAllocationCandidates(7, {
      requestedQuantity: 3, page: 2, signal: "candidate-signal"
    })).resolves.toEqual({ reservationId: 7, items: [{ rank: 1, balanceId: 3 }] });
    expect(httpClient.get).toHaveBeenCalledWith("/api/v1/inventory/reservations/7/allocation-candidates", {
      params: { requestedQuantity: 3, page: 2 }, signal: "candidate-signal"
    });
  });

  it("forwards Allocation create, release and reallocate intents without changing selected buckets", async () => {
    const source = { module: "FULFILLMENT", documentType: "SHIPMENT", documentId: "S-1", eventId: "change-1" };
    const allocations = [{ balanceId: 4, expectedVersion: 2, quantity: 3 }];
    const releases = [{ allocationId: 8, expectedVersion: 1, quantity: 3 }];
    await inventoryService.createAllocation(7, { source, version: 5, allocations, idempotencyKey: "allocate-1" });
    await inventoryService.releaseAllocation(7, { source, version: 6, releases, idempotencyKey: "release-1" });
    await inventoryService.reallocateAllocation(7, {
      source, version: 7, releases, allocations, overrideReason: "FIFO choice", idempotencyKey: "reallocate-1"
    });
    expect(httpClient.post.mock.calls).toEqual([
      ["/api/v1/inventory/reservations/7/allocations/create", {
        idempotent: true, idempotencyKey: "allocate-1", body: { source, version: 5, allocations }
      }],
      ["/api/v1/inventory/reservations/7/allocations/release", {
        idempotent: true, idempotencyKey: "release-1", body: { source, version: 6, releases }
      }],
      ["/api/v1/inventory/reservations/7/allocations/reallocate", {
        idempotent: true, idempotencyKey: "reallocate-1",
        body: { source, version: 7, releases, allocations, overrideReason: "FIFO choice" }
      }]
    ]);
  });

  it("maps Reservation list filters and reads detail without changing server quantities", async () => {
    httpClient.get.mockResolvedValueOnce({ items: [{ id: 7, outstandingQuantity: 3 }], total: 1 })
      .mockResolvedValueOnce({ id: 7, outstandingQuantity: 3 });
    await expect(inventoryService.listReservations({
      page: 2, rowsPerPage: 20, filter: "SO-1", warehouseId: 2, uncovered: true, signal: "list-signal"
    })).resolves.toEqual({ rows: [{ id: 7, outstandingQuantity: 3 }], rowsNumber: 1 });
    await expect(inventoryService.getReservation(7, { signal: "detail-signal" }))
      .resolves.toEqual({ id: 7, outstandingQuantity: 3 });
    expect(httpClient.get.mock.calls).toEqual([
      ["/api/v1/inventory/reservations", {
        params: { page: 2, pageSize: 20, q: "SO-1", warehouseId: 2, uncovered: true }, signal: "list-signal"
      }],
      ["/api/v1/inventory/reservations/7", { signal: "detail-signal" }]
    ]);
  });

  it("sends direct Inventory Issue with its source event and exact Allocation versions", async () => {
    const source = { module: "FULFILLMENT", documentType: "SHIPMENT", documentId: "S-1", eventId: "post-1" };
    const lines = [{ allocationId: 8, expectedVersion: 2, balanceId: 4, expectedBalanceVersion: 3, quantity: 1 }];
    await inventoryService.postIssue({ source, reservationId: 7, version: 5, lines, idempotencyKey: "issue-1" });
    expect(httpClient.post).toHaveBeenCalledWith("/api/v1/inventory/issues", {
      idempotent: true, idempotencyKey: "issue-1", body: { source, reservationId: 7, version: 5, lines }
    });
  });

  it("does not retry a version conflict", async () => {
    const conflict = Object.assign(new Error("stale"), { code: "VERSION_CONFLICT" });
    httpClient.post.mockRejectedValue(conflict);
    await expect(inventoryService.updateWarehouse(3, { version: 1 })).rejects.toBe(conflict);
    expect(httpClient.post).toHaveBeenCalledTimes(1);
  });

  it("has Traditional Chinese messages for every Warehouse and Bin public error", () => {
    for (const code of [
      "INVENTORY_INPUT_INVALID", "WAREHOUSE_INVALID", "BIN_INVALID", "WAREHOUSE_CODE_TAKEN",
      "BIN_CODE_TAKEN", "WAREHOUSE_IN_USE", "BIN_IN_USE", "VERSION_CONFLICT",
      "PERMISSION_STALE", "INVENTORY_RESOURCE_NOT_FOUND"
    ]) {
      expect(ERROR_CODE_MESSAGES[code]).toMatch(/[\u3400-\u9fff]/u);
    }
  });
});
