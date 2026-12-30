import assert from "node:assert/strict";
import test from "node:test";

import { InventoryInquiryService } from "../src/modules/inventory/InventoryInquiryService.js";

function databaseWith(...results) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (results.length === 0) throw new Error(`Unexpected query: ${sql}`);
      return results.shift();
    }
  };
}

const time = { fileDate: () => "2026-09-28" };

function transferRow(overrides = {}) {
  return { id: "41", transfer_number: "TR-21", source_warehouse_id: "1", destination_warehouse_id: "2",
    status: "DRAFT", version: "1", reason: "", created_at: "100", updated_at: "100", created_by: "7",
    updated_by: "7", in_transit_quantity: "0", request_hash: "private", ...overrides };
}

test("TASK-027 Transfer list bounds filters/paging and excludes private columns", async () => {
  const database = databaseWith([[{ total: "1" }]], [[transferRow()]]);
  const result = await new InventoryInquiryService({ database, time }).listTransfers({
    number: "TR_21%", sourceWarehouseId: 1, destinationWarehouseId: 2, status: "DRAFT",
    createdFrom: 1790812800000, createdTo: 1790899200000, descending: true
  });
  assert.equal(result.items[0].number, "TR-21");
  assert.equal(result.items[0].version, 1);
  assert.equal(result.items[0].inTransitQuantity, 0);
  assert.equal(Object.hasOwn(result.items[0], "request_hash"), false);
  assert.ok(database.calls[0].params.includes("%TR!_21!%%"));
  assert.match(database.calls[1].sql, /ORDER BY t\.updated_at DESC, t\.id DESC/u);
  assert.deepEqual(database.calls[1].params.slice(-2), [20, 0]);
});

test("TASK-027 Transfer detail reads one transaction and scopes all children", async () => {
  const line = {
    id: "51", line_number: "1", sku_id: "12", lot_id: null, source_bin_id: "1", destination_bin_id: null,
    dispatch_stock_status: "AVAILABLE", receive_stock_status: null, quantity: "5", in_transit_quantity: "0",
    sku_code_snapshot: "SKU-12", lot_number_snapshot: "", expiry_date_snapshot: null, version: "1",
    current_sku_status: "inactive", current_item_status: "discontinued", internal_cost: "private"
  };
  const database = databaseWith([[transferRow()]], [[line,
    { ...line, id: "52", line_number: "2", sku_id: "13", sku_code_snapshot: "SKU-13", current_sku_status: null, current_item_status: null }
  ]], [[]]);
  let transactions = 0;
  database.withTransaction = async (work) => { transactions += 1; return work(database); };
  const result = await new InventoryInquiryService({ database, time }).getTransfer(41);
  assert.equal(transactions, 1);
  assert.equal(result.lines[0].quantity, 5);
  assert.equal(result.lines[0].version, 1);
  assert.equal(Object.hasOwn(result.lines[0], "internal_cost"), false);
  assert.ok(database.calls.every((call) => call.params[0] === 41));
  assert.deepEqual(result.lines.map(row => [row.skuCode, row.currentSkuStatus, row.currentItemStatus]),
    [["SKU-12", "inactive", "discontinued"], ["SKU-13", null, null]]);
  assert.match(database.calls[1].sql, /LEFT JOIN item_skus/u);
  assert.match(database.calls[1].sql, /LEFT JOIN items/u);
  assert.match(database.calls[1].sql, /WHERE l\.transfer_id = \?/u);
  assert.match(database.calls[2].sql, /m\.transfer_id = \?/u);
});

test("TASK-027 Transfer query rejects unsafe filters, IDs, date ranges and sort injection", async () => {
  const service = new InventoryInquiryService({ database: databaseWith(), time });
  for (const input of [{ pageSize: 101 }, { page: 0 }, { status: "PARTIAL" }, { number: "x\ny" },
    { sourceWarehouseId: -1 }, { createdFrom: -1 }, { createdFrom: 200, createdTo: 100 },
    { sortBy: "id;DROP TABLE users" }, { descending: "true" }]) {
    await assert.rejects(service.listTransfers(input), { code: "INVENTORY_INPUT_INVALID" });
  }
  await assert.rejects(service.getTransfer(-1), { code: "INVENTORY_INPUT_INVALID" });
});

function stockRow(overrides = {}) {
  return {
    id: "12", warehouse_id: "1", warehouse_code: "WH-A", warehouse_name: "Main",
    bin_id: "2", bin_code: "A-01", bin_name: "Primary", sku_id: "3",
    sku_code: "SKU-3", sku_name: "Widget", lot_id: "4", lot_number: "LOT-4",
    expiry_date: "2026-10-31", manufacture_date: "2026-01-01",
    stock_status: "AVAILABLE", on_hand_quantity: "10", allocated_quantity: "3",
    base_uom_id: "5", base_uom_code: "EA", version: "6", internal_cost: "99.00",
    ...overrides
  };
}

function movementRow(overrides = {}) {
  return {
    id: "21", movement_group_id: "group-1", operation_request_id: "31",
    movement_type: "RECEIPT", location_kind: "BIN", warehouse_id: "1", bin_id: "2",
    sku_id: "3", lot_id: "4", stock_status: "AVAILABLE", direction: "IN", quantity: "8",
    balance_before: "2", balance_after: "10", balance_version_after: "5",
    sku_code_snapshot: "SKU-3", sku_name_snapshot: "Widget", warehouse_code_snapshot: "WH-A",
    bin_code_snapshot: "A-01", lot_number_snapshot: "LOT-4", expiry_date_snapshot: "2026-10-31",
    posted_at: "1700000000000", posted_by: "7", posted_by_label: "Sam",
    source_module: "PURCHASING_RECEIVING", source_document_type: "GOODS_RECEIPT",
    source_document_id: "GR-42", source_line_id: "1", source_event_id: "posted-1",
    reversal_of_movement_id: null, reversed_by_movement_id: null,
    request_hash: "must not leak", ...overrides
  };
}

test("TASK-016 Stock inquiry uses bounded filters, exact search priority and explicit projections", async () => {
  const database = databaseWith(
    [[{ total: "1" }]],
    [[stockRow()]]
  );
  const service = new InventoryInquiryService({ database, time });

  const page = await service.listStocks({
    q: "SKU_3%", warehouseId: 1, status: "AVAILABLE", availability: "IN_STOCK",
    page: 2, pageSize: 20, sortBy: "skuName", descending: true
  });

  assert.deepEqual(page, {
    items: [{
      balanceId: 12,
      warehouse: { warehouseId: 1, code: "WH-A", name: "Main" },
      bin: { binId: 2, code: "A-01", name: "Primary" },
      sku: { skuId: 3, code: "SKU-3", name: "Widget" },
      lot: { lotId: 4, number: "LOT-4", expiryDate: "2026-10-31", manufactureDate: "2026-01-01" },
      stockStatus: "AVAILABLE", isExpired: false, onHand: 10, allocated: 3, bucketFree: 7,
      baseUom: { uomId: 5, uomCode: "EA" }, version: 6
    }],
    total: 1, page: 2, pageSize: 20
  });
  assert.match(database.calls[0].sql, /normalized_barcode/);
  assert.match(database.calls[0].sql, /LIKE \? ESCAPE '!'/);
  assert.match(database.calls[1].sql, /CASE WHEN/);
  assert.match(database.calls[1].sql, /ORDER BY search_rank ASC, s\.sku_name DESC, b\.id DESC/);
  assert.deepEqual(database.calls[1].params.slice(0, 2), ["SKU_3%", "SKU_3%"]);
  assert.equal(database.calls[1].params[2], 1);
  assert.equal(database.calls[1].params.at(-2), 20);
  assert.equal(database.calls[1].params.at(-1), 20);
  assert.equal(Object.hasOwn(page.items[0], "internal_cost"), false);
});

test("TASK-023 Reservation list filters uncovered scope and returns an allowlisted quantity breakdown", async () => {
  const database = databaseWith(
    [[{ total: "1" }]],
    [[{
      id: "7", warehouse_id: "1", warehouse_code: "WH-A", sku_id: "3", sku_code: "SKU-3", sku_name: "Widget",
      source_module: "SALES", source_document_type: "SALES_ORDER", source_document_id: "SO-1",
      source_line_id: "1", source_event_id: "reserve-1", purpose: "SALE", minimum_remaining_days: "7",
      original_quantity: "10", consumed_quantity: "2", released_quantity: "1", outstanding_quantity: "7",
      eligible_on_hand: "5", reserved_quantity: "7", status: "PARTIALLY_CONSUMED", version: "3",
      created_at: "100", updated_at: "200", request_hash: "secret"
    }]]
  );
  const service = new InventoryInquiryService({ database, time });
  const result = await service.listReservations({ sourceDocumentId: "SO-1", warehouseId: 1, uncovered: true });
  assert.equal(result.total, 1);
  assert.deepEqual(result.items[0].availability, {
    eligibleOnHand: 5, reserved: 7, rawAtp: -2, atp: 0, uncoveredReserved: 2
  });
  assert.deepEqual(result.items[0].source, {
    module: "SALES", documentType: "SALES_ORDER", documentId: "SO-1", lineId: "1", eventId: "reserve-1"
  });
  assert.equal(result.items[0].outstandingQuantity, 7);
  assert.equal(Object.hasOwn(result.items[0], "request_hash"), false);
  assert.match(database.calls[0].sql, /uncovered_reserved > 0/);
  assert.ok(database.calls[0].params.includes("SO-1"));
});

test("TASK-023 Reservation detail scopes Allocation children and rejects unknown IDs", async () => {
  const row = {
    id: "7", warehouse_id: "1", warehouse_code: "WH-A", sku_id: "3", sku_code: "SKU-3", sku_name: "Widget",
    source_module: "SALES", source_document_type: "SALES_ORDER", source_document_id: "SO-1",
    source_line_id: "1", source_event_id: "reserve-1", purpose: "SALE", minimum_remaining_days: "7",
    original_quantity: "10", consumed_quantity: "2", released_quantity: "1", outstanding_quantity: "7",
    eligible_on_hand: "12", reserved_quantity: "7", status: "PARTIALLY_CONSUMED", version: "3",
    created_at: "100", updated_at: "200"
  };
  const database = databaseWith([[row]], [[{
    id: "8", stock_balance_id: "12", bin_id: "2", lot_id: "4", expiry_date: "2026-10-31",
    allocated_quantity: "5", consumed_quantity: "2", released_quantity: "1", outstanding_quantity: "2",
    selection_strategy: "FEFO", is_sequence_override: 0, override_reason: "", status: "PARTIALLY_CONSUMED",
    version: "2", balance_version: "4"
  }]]);
  const result = await new InventoryInquiryService({ database, time }).getReservation(7);
  assert.equal(result.id, 7);
  assert.equal(result.allocations[0].outstandingQuantity, 2);
  assert.deepEqual(database.calls[1].params, [7]);
  await assert.rejects(new InventoryInquiryService({ database: databaseWith([[]]), time }).getReservation(999),
    (error) => error.code === "INVENTORY_RESOURCE_NOT_FOUND");
});

test("TASK-016 Stock inquiry rejects non-allowlisted sorting before querying", async () => {
  const database = databaseWith();
  const service = new InventoryInquiryService({ database, time });
  await assert.rejects(
    service.listStocks({ sortBy: "(SELECT password FROM users)" }),
    (error) => error.code === "INVENTORY_INPUT_INVALID"
  );
  assert.equal(database.calls.length, 0);
});

test("TASK-016 Stock filters bound lot, expiry and zero-ATP results without raw SQL input", async () => {
  const database = databaseWith([[{ total: "0" }]], [[]]);
  const service = new InventoryInquiryService({ database, time });
  const result = await service.listStocks({
    binId: 2, skuId: 3, lot: "LOT_%", expiryFrom: "2026-09-01", expiryTo: "2026-10-31",
    status: "QUARANTINED", expiryState: "WITHIN_DAYS", withinDays: 7, availability: "ZERO_ATP"
  });
  assert.deepEqual(result.items, []);
  assert.match(database.calls[0].sql, /l\.normalized_lot_number LIKE \? ESCAPE '!'/);
  assert.match(database.calls[0].sql, /l\.expiry_date >= \? AND l\.expiry_date <= \?/);
  assert.match(database.calls[0].sql, /reserved_quantity/);
  assert.ok(database.calls[0].params.includes("%LOT!_!%%"));
  assert.ok(database.calls[0].params.includes("2026-10-05"));
  assert.doesNotMatch(database.calls[1].sql, /search_rank/);
});

test("TASK-016 Stock expiry and no-stock states generate distinct bounded predicates", async () => {
  for (const [expiryState, availability, expected] of [
    ["EXPIRED", "NO_STOCK", /l\.expiry_date IS NOT NULL AND l\.expiry_date < \?/],
    ["UNEXPIRED", "ALL", /l\.expiry_date IS NULL OR l\.expiry_date >= \?/]
  ]) {
    const database = databaseWith([[{ total: "0" }]], [[]]);
    await new InventoryInquiryService({ database, time }).listStocks({ expiryState, availability });
    assert.match(database.calls[0].sql, expected);
    if (availability === "NO_STOCK") assert.match(database.calls[0].sql, /b\.on_hand_quantity = 0/);
  }
});

test("TASK-016 rejects malformed inquiry filters before issuing a query", async () => {
  const database = databaseWith();
  const service = new InventoryInquiryService({ database, time });
  for (const [method, input] of [
    ["listStocks", { status: "UNREVIEWED" }],
    ["listStocks", { expiryState: "SOON" }],
    ["listStocks", { availability: "NEGATIVE" }],
    ["listStocks", { expiryFrom: "2026-10-01", expiryTo: "2026-09-01" }],
    ["listStocks", { withinDays: 36_501 }],
    ["listStocks", { q: "\u0000" }],
    ["listStockAggregates", { sortBy: "raw SQL" }],
    ["listLots", { expiryState: "SOON" }],
    ["listLots", { expiryFrom: "2026-10-01", expiryTo: "2026-09-01" }],
    ["listMovements", { postedFrom: 200, postedTo: 100 }],
    ["listMovements", { pageSize: 101 }]
  ]) {
    await assert.rejects(service[method](input), (error) => error.code === "INVENTORY_INPUT_INVALID");
  }
  assert.equal(database.calls.length, 0);
});

test("TASK-016 pagination rejects an offset that cannot be represented safely", async () => {
  const database = databaseWith();
  const service = new InventoryInquiryService({ database, time });
  await assert.rejects(
    service.listStocks({ page: Number.MAX_SAFE_INTEGER, pageSize: 100 }),
    (error) => error.code === "INVENTORY_INPUT_INVALID"
  );
  assert.equal(database.calls.length, 0);
});

test("TASK-016 Stock summary keeps ATP and status quantities separate", async () => {
  const database = databaseWith([[
    {
      total_on_hand: "30", available_on_hand: "20", eligible_on_hand: "8",
      reserved_quantity: "12", quarantined_quantity: "6", damaged_quantity: "4", in_transit_quantity: "5"
    }
  ]]);
  const service = new InventoryInquiryService({ database, time });

  const summary = await service.getStockSummary({ skuId: 3, warehouseId: 1, minimumRemainingDays: 7 });
  assert.deepEqual(summary, {
    totalOnHand: 30, availableOnHand: 20, eligibleOnHand: 8, reserved: 12,
    atp: 0, uncoveredReserved: 4, quarantined: 6, damaged: 4, inTransit: 5
  });
  assert.match(database.calls[0].sql, /expiry_date >= \?/);
  assert.match(database.calls[0].sql, /tl\.sku_id = \? AND t\.destination_warehouse_id = \?/u);
  assert.deepEqual(database.calls[0].params, ["2026-10-05", 3, 1, 3, 1, 3, 1]);
});

test("TASK-017 Stock aggregate list paginates complete SKU totals before bucket drill-down", async () => {
  const database = databaseWith(
    [[{ total: "1" }]],
    [[{
      sku_id: "3", sku_code: "SKU-3", sku_name: "Widget", base_uom_id: "5", base_uom_code: "EA",
      total_on_hand: "30", available_on_hand: "20", eligible_on_hand: "8", reserved_quantity: "12",
      quarantined_quantity: "6", damaged_quantity: "4", in_transit_quantity: "5"
    }]]
  );
  const service = new InventoryInquiryService({ database, time });

  const page = await service.listStockAggregates({ q: "SKU-3", warehouseId: 1, page: 2, pageSize: 20 });

  assert.deepEqual(page, {
    items: [{
      sku: { skuId: 3, code: "SKU-3", name: "Widget" },
      baseUom: { uomId: 5, uomCode: "EA" },
      totalOnHand: 30, availableOnHand: 20, eligibleOnHand: 8, reserved: 12,
      atp: 0, uncoveredReserved: 4, quarantined: 6, damaged: 4, inTransit: 5
    }],
    total: 1, page: 2, pageSize: 20
  });
  assert.match(database.calls[0].sql, /COUNT\(DISTINCT b\.sku_id\)/);
  assert.match(database.calls[1].sql, /GROUP BY b\.sku_id/);
  assert.match(database.calls[1].sql, /SELECT t\.destination_warehouse_id, NULL, tl\.sku_id/u);
  assert.match(database.calls[1].sql, /SUM\(tl\.in_transit_quantity\)/u);
  assert.match(database.calls[1].sql, /tl\.sku_id = b\.sku_id AND t\.destination_warehouse_id = \?/u);
  assert.deepEqual(database.calls[1].params.slice(0, 3), ["2026-09-28", 1, 1]);
  assert.match(database.calls[1].sql, /ORDER BY search_rank ASC, s\.sku_code ASC, b\.sku_id ASC/);
  assert.equal(database.calls[1].params.at(-2), 20);
  assert.equal(database.calls[1].params.at(-1), 20);
});

test("TASK-016 Stock detail returns one bucket and recent source-linked movements", async () => {
  const database = databaseWith([[stockRow()]], [[movementRow()]]);
  const service = new InventoryInquiryService({ database, time });
  const detail = await service.getStock(12);

  assert.equal(detail.balanceId, 12);
  assert.deepEqual(detail.allocationSummary, { allocated: 3 });
  assert.equal(detail.recentMovements.length, 1);
  assert.deepEqual(detail.recentMovements[0].source, {
    module: "PURCHASING_RECEIVING", documentType: "GOODS_RECEIPT",
    documentId: "GR-42", lineId: "1", eventId: "posted-1"
  });
  assert.match(database.calls[1].sql, /ORDER BY m\.posted_at DESC, m\.id DESC LIMIT 20/);
});

test("TASK-016 Lot inquiry applies expiry filters and reports current Base UOM totals", async () => {
  const database = databaseWith([[{ total: "1" }]], [[{
    id: "4", sku_id: "3", sku_code: "SKU-3", sku_name: "Widget", lot_number: "LOT-4",
    expiry_date: "2026-09-27", manufacture_date: "2026-01-01", first_receipt_date: "2026-02-01",
    base_uom_id: "5", base_uom_code: "EA", total_on_hand: "10", available_on_hand: "7",
    quarantined_quantity: "2", damaged_quantity: "1"
  }]]);
  const service = new InventoryInquiryService({ database, time });

  const page = await service.listLots({ skuId: 3, warehouseId: 1, expiryState: "EXPIRED" });
  assert.equal(page.items[0].isExpired, true);
  assert.equal(page.items[0].remainingLifeDays, -1);
  assert.deepEqual(page.items[0].baseUom, { uomId: 5, uomCode: "EA" });
  assert.match(database.calls[0].sql, /l\.expiry_date < \?/);
});

test("TASK-016 Movement inquiry keeps fixed history order and source snapshots", async () => {
  const database = databaseWith([[{ total: "1" }]], [[movementRow()]]);
  const service = new InventoryInquiryService({ database, time });

  const page = await service.listMovements({
    postedFrom: 100, postedTo: 200, movementType: "RECEIPT", sourceModule: "PURCHASING_RECEIVING",
    skuId: 3, warehouseId: 1, binId: 2, lotId: 4, actorId: 7
  });
  assert.equal(page.items[0].sku.code, "SKU-3");
  assert.equal(page.items[0].source.documentId, "GR-42");
  assert.match(database.calls[0].sql, /JOIN inventory_operation_requests/u);
  assert.match(database.calls[1].sql, /ORDER BY m\.posted_at DESC, m\.id DESC/);
  assert.equal(Object.hasOwn(page.items[0], "request_hash"), false);
});

test("TASK-018 Movement count skips the operation join when no source filter needs it", async () => {
  const database = databaseWith([[{ total: "1" }]], [[movementRow()]]);
  const service = new InventoryInquiryService({ database, time });

  await service.listMovements({ warehouseId: 1, postedFrom: 100 });

  assert.doesNotMatch(database.calls[0].sql, /inventory_operation_requests/u);
  assert.match(database.calls[1].sql, /JOIN inventory_operation_requests/u);
});

test("TASK-016 Movement detail returns group legs and both reversal links", async () => {
  const database = databaseWith(
    [[movementRow({ reversal_of_movement_id: "9", reversed_by_movement_id: "25" })]],
    [[movementRow(), movementRow({ id: "22", direction: "OUT" })]]
  );
  const service = new InventoryInquiryService({ database, time });

  const detail = await service.getMovement(21);
  assert.equal(detail.movement.movementId, 21);
  assert.deepEqual(detail.reversal, { reversalOfMovementId: 9, reversedByMovementId: 25 });
  assert.deepEqual(detail.groupLegs.map((leg) => leg.movementId), [21, 22]);
  assert.deepEqual(database.calls[1].params, ["group-1"]);
});

test("TASK-016 exact operation source lookup delegates without enumeration", async () => {
  let received;
  const operationService = {
    async findBySource(executor, input) {
      received = { executor, input };
      return { operationId: 31, resultType: "RECEIPT", resultId: "21", resultSummary: {}, completedAt: 1 };
    }
  };
  const database = databaseWith();
  const service = new InventoryInquiryService({ database, time, operationService });
  const source = { module: "RETURNS", documentType: "CUSTOMER_RETURN", documentId: "R-1", lineId: "", eventId: "posted" };

  const result = await service.findOperationBySource({ source });
  assert.equal(result.operationId, 31);
  assert.equal(received.executor, database);
  assert.deepEqual(received.input, { source });
});

function reportService(...rows) {
  const database = databaseWith([rows]);
  database.withTransaction = (work) => work(database);
  return { database, service: new InventoryInquiryService({ database, time }) };
}

test("Stock report shares inquiry filters, ignores paging, and reads at most 5001 rows", async () => {
  const { database, service } = reportService(stockRow());
  let checks = 0;
  const results = await service.readStockReport({ warehouseId: 1, lot: "LOT", page: 4 }, {
    authorize: async () => { checks++; }
  });
  assert.equal(checks, 2);
  assert.equal(database.calls.length, 1);
  assert.match(database.calls[0].sql, /b\.warehouse_id = \?.*l\.normalized_lot_number LIKE \?/su);
  assert.deepEqual(database.calls[0].params, [1, "%LOT%", 5001, 0]);
  assert.equal(results[0].onHand, 10);
  assert.equal(results[0].baseUom.uomCode, "EA");
  assert.equal(Object.hasOwn(results[0], "internal_cost"), false);
});

test("Movement report shares source and time filters without a total query", async () => {
  const { database, service } = reportService(movementRow(), movementRow({ id: "20", lot_id: null }));
  const results = await service.readMovementReport({ postedFrom: 1670000000000, sourceDocumentId: "GR-42" }, {
    authorize: async () => {}
  });
  assert.equal(database.calls.length, 1);
  assert.match(database.calls[0].sql, /ORDER BY m\.posted_at DESC, m\.id DESC/u);
  assert.deepEqual(database.calls[0].params, [1670000000000, "GR-42", 5001, 0]);
  assert.deepEqual(results.map(({ movementId, lot }) => [movementId, lot?.expiryDate ?? null]), [[21, "2026-10-31"], [20, null]]);
});

test("Reports reject an oversized result and never project partial data", async () => {
  const { service } = reportService(...Array(5001).fill(null));
  await assert.rejects(service.readStockReport({}, { authorize: async () => {} }), { code: "INVENTORY_REPORT_TOO_LARGE" });
});

test("Stock reports suppress data on an abort or a permission change after reading", async () => {
  const { database, service } = reportService(stockRow());
  let checks = 0;
  const denied = new Error("Permission changed");
  await assert.rejects(service.readStockReport({}, {
    authorize: async () => { if (++checks === 2) throw denied; }
  }), denied);
  assert.equal(database.calls.length, 1);
  const controller = new AbortController();
  controller.abort(denied);
  await assert.rejects(service.readStockReport({}, { authorize: async () => {}, signal: controller.signal }), denied);
  assert.equal(database.calls.length, 1);
});

const salesClaims = { sub: "7", roles: ["reader"], permissions: ["sales.view"] };

function salesAuditTransaction(rows) {
  return databaseWith([[{ username: "reader" }]], [[{ name: "reader" }]], [[{ name: "sales.view" }]],
    [[{ total: String(rows.length) }]], [rows]);
}

test("FR-INQ-009 only accepts a numeric order and bounded paging, never source overrides", async () => {
  const db = databaseWith();
  const service = new InventoryInquiryService({ database: db, time });
  for (const override of [{ salesOrderId: "7" }, { salesOrderId: 0 }, { salesOrderId: 2 ** 53 },
    { page: 0 }, { pageSize: 101 }, { pageSize: 0 }, { page: Number.MAX_SAFE_INTEGER }, { descending: "false" },
    { action: "issue.post" }, { reservationId: 7 }, { sourceModule: "SALES" }]) {
    await assert.rejects(service.listSalesReservationAuditInTransaction(db,
      { claims: salesClaims, salesOrderId: 7, ...override }), { code: "INVENTORY_INPUT_INVALID" });
  }
  assert.equal(db.calls.length, 0);
});

test("FR-INQ-009 revalidates sales.view on the caller transaction and reads without locks", async () => {
  const service = new InventoryInquiryService({ database: databaseWith(), time });
  const input = { claims: salesClaims, salesOrderId: 7, page: 2, pageSize: 100, descending: false };
  const tx = salesAuditTransaction([]);
  assert.deepEqual(await service.listSalesReservationAuditInTransaction(tx, input), { items: [], total: 0 });
  assert.deepEqual(tx.calls[0].params, [7]);
  for (const { sql } of tx.calls) {
    assert.match(sql, /^\s*SELECT\b/iu);
    assert.doesNotMatch(sql, /FOR (SHARE|UPDATE)|LOCK IN SHARE MODE/iu);
  }
  assert.deepEqual(tx.calls.at(-2).params, ["7"]);
  assert.deepEqual(tx.calls.at(-1).params, ["7", 100, 100]);
  assert.match(tx.calls.at(-1).sql, /ORDER BY a\.occurred_at ASC, a\.id ASC/u);
  await assert.rejects(service.listSalesReservationAuditInTransaction(databaseWith([[]]), input),
    { code: "PERMISSION_STALE" });
  await assert.rejects(service.listSalesReservationAuditInTransaction(databaseWith(), { ...input, claims: null }),
    { code: "PERMISSION_STALE" });
});

test("FR-INQ-009 returns only public fields, UUID events and non-negative safe quantities", async () => {
  const service = new InventoryInquiryService({ database: databaseWith(), time });
  const row = { id: "8", occurred_at: "1700000000000", actor_label: "sales.importWorker", action: "reservation.release",
    outcome: "REJECTED", reservation_id: "4", correlation_id: "private", reason_text: "private", ip: "private" };
  const tx = salesAuditTransaction([0, -1, 1.5, "5", 2 ** 53, null].map(quantity => ({ ...row, quantity })));
  const { items } = await service.listSalesReservationAuditInTransaction(tx, { claims: salesClaims, salesOrderId: 1 });
  assert.deepEqual(items[0], { id: 8, occurredAt: 1700000000000, actorLabel: "sales.importWorker",
    action: "reservation.release", outcome: "REJECTED", reservationId: 4, eventId: null, quantity: 0 });
  assert.deepEqual(items.map(item => item.quantity), [0, null, null, null, null, null]);
  assert.match(tx.calls.at(-1).sql, /ORDER BY a\.occurred_at DESC, a\.id DESC/u);
});
