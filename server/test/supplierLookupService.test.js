import assert from "node:assert/strict";
import test from "node:test";

import { SupplierLookupService } from "../src/modules/supplier/SupplierLookupService.js";

function supplierRow(overrides = {}) {
  return {
    id: 7,
    supplier_code: "SUP-007",
    supplier_name: "Evergreen Trading",
    display_name: "Evergreen",
    default_currency_code: "HKD",
    default_payment_term_id: 3,
    status: "active",
    version: 4,
    ...overrides
  };
}

function fakeDatabase(responses = []) {
  const calls = [];
  const connection = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      return [responses.shift() ?? []];
    }
  };
  return {
    calls,
    transactions: [],
    connection,
    async withTransaction(work, options) {
      this.transactions.push(options);
      return work(connection);
    }
  };
}

function serviceFor(database, overrides = {}) {
  return new SupplierLookupService({
    database,
    logger: { error() {} },
    time: { nowMs: () => 1_000 },
    businessMaster: {
      async assertSupplierDefaultsInTransaction(_connection, input) {
        return {
          currency: { code: input.currencyCode, name: "Hong Kong Dollar", status: "ACTIVE", version: 1 },
          paymentTerm: input.paymentTermId === null ? null : { id: input.paymentTermId, code: "NET30", name: "Net 30", status: "ACTIVE", version: 2 }
        };
      }
    },
    ...overrides
  });
}

test("requires its minimal dependencies and exposes a versioned downstream contract", () => {
  assert.throws(() => new SupplierLookupService(), TypeError);
  assert.throws(() => new SupplierLookupService({ database: {} }), TypeError);
  assert.equal(SupplierLookupService.contract, "supplier-core-provider/v1");
});

test("findById uses a bounded read transaction and returns only the minimal non-bank projection", async () => {
  const database = fakeDatabase([[supplierRow()]]);
  const result = await serviceFor(database).findById(7, { purpose: "purchase", atMs: 900 });

  assert.deepEqual(result, {
    supplierId: 7,
    supplierCode: "SUP-007",
    supplierName: "Evergreen Trading",
    displayName: "Evergreen",
    defaultCurrencyCode: "HKD",
    defaultPaymentTermId: 3,
    status: "active",
    version: 4,
    usable: true,
    reasons: []
  });
  assert.equal("bankAccounts" in result, false);
  assert.deepEqual(database.transactions, [{ isolationLevel: "READ COMMITTED", timeoutMs: 5_000 }]);
});

test("TC-039 (STATE-010): purchase marks non-Active Suppliers unusable while history keeps every non-deleted status visible", async () => {
  const database = fakeDatabase([
    [supplierRow({ status: "blocked" })],
    [supplierRow({ status: "archived" })]
  ]);
  const service = serviceFor(database);

  const purchase = await service.findById(7, { purpose: "purchase" });
  const history = await service.findById(7, { purpose: "history" });

  assert.equal(purchase.usable, false);
  assert.deepEqual(purchase.reasons, ["STATUS_NOT_ACTIVE"]);
  assert.equal(history.usable, true);
  assert.equal(history.status, "archived");
});

test("history lookup in a caller transaction reads archived Suppliers without locking or exposing Bank data", async () => {
  const database = fakeDatabase([[supplierRow({ status: "archived", bankAccounts: ["must not be projected"] })], []]);
  const service = serviceFor(database);

  const found = await service.findByIdInTransaction(database.connection, 7, { purpose: "history" });
  assert.deepEqual(found, {
    supplierId: 7, supplierCode: "SUP-007", supplierName: "Evergreen Trading", displayName: "Evergreen",
    defaultCurrencyCode: "HKD", defaultPaymentTermId: 3, status: "archived", version: 4, usable: true, reasons: []
  });
  assert.equal(await service.findByIdInTransaction(database.connection, 999, { purpose: "history" }), null);
  assert.deepEqual(database.transactions, []);
  assert.deepEqual(database.calls.map(({ params }) => params), [[7], [999]]);
  assert.ok(database.calls.every(({ sql }) => !/FOR UPDATE|FOR SHARE/u.test(sql)));
});

test("findByCode normalizes the manually entered Code and missing Suppliers return null", async () => {
  const database = fakeDatabase([[supplierRow()], []]);
  const service = serviceFor(database);

  assert.equal((await service.findByCode("  SuP-007  ", { purpose: "history" })).supplierId, 7);
  assert.deepEqual(database.calls[0].params, ["sup-007"]);
  assert.equal(await service.findById(999, { purpose: "history" }), null);
});

test("findManyByIds de-duplicates stable IDs, performs one query and rejects unbounded or invalid inputs", async () => {
  const database = fakeDatabase([[supplierRow(), supplierRow({ id: 8, supplier_code: "SUP-008" })]]);
  const service = serviceFor(database);

  const result = await service.findManyByIds([7, 8, 7], { purpose: "history" });
  assert.equal(result.size, 2);
  assert.equal(database.calls.length, 1);
  assert.deepEqual(database.calls[0].params, [7, 8]);
  await assert.rejects(() => service.findManyByIds(Array.from({ length: 101 }, (_, index) => index + 1), { purpose: "history" }), TypeError);
  await assert.rejects(() => service.findManyByIds([0], { purpose: "history" }), TypeError);
});

test("assertUsable distinguishes missing from non-Active and submit-time validation locks the current row", async () => {
  const database = fakeDatabase([
    [],
    [supplierRow({ status: "suspended" })],
    [supplierRow({ status: "active", version: 9 })]
  ]);
  const service = serviceFor(database);

  await assert.rejects(() => service.assertUsable(999, { purpose: "purchase" }), { code: "SUPPLIER_NOT_FOUND" });
  await assert.rejects(
    () => service.assertUsable(7, { purpose: "purchase" }),
    (error) => error.code === "SUPPLIER_NOT_USABLE" && error.details.reasons.includes("STATUS_NOT_ACTIVE")
  );
  const submitted = await service.assertUsableInTransaction(database.connection, 7, { purpose: "purchase" });
  assert.equal(submitted.version, 9);
  assert.match(database.calls.at(-1).sql, /FOR UPDATE$/u);
});

test("FR-020: invalid ordering address arguments fail before querying", async () => {
  const db = fakeDatabase();
  const service = serviceFor(db);
  for (const options of [{ page: 0 }, { page: 1.5 }, { page: Number.MAX_SAFE_INTEGER }, { pageSize: 0 },
    { pageSize: 101 }, { pageSize: "20" }, { atMs: -1 }]) {
    await assert.rejects(service.listOrderingAddresses(7, options), TypeError);
  }
  await assert.rejects(service.listOrderingAddresses(0), TypeError);
  await assert.rejects(service.getOrderingAddressInTransaction(null, 7, 1), TypeError);
  for (const id of [0, -1, 1.1, null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(service.getOrderingAddressInTransaction(db.connection, 7, id), TypeError);
  }
  assert.equal(db.calls.length, 0);
  assert.equal(db.transactions.length, 0);
});

test("FR-020: ordering address pages return only snapshot fields and retain the total past the last page", async () => {
  const row = { id: "12", address_line1: "1 Road", address_line2: "", address_line3: "", city: "Hong Kong",
    state_region: "", postal_code: "", country_code: "HK", phone: "1234", notes: "private", sort_order: 1 };
  const db = fakeDatabase([[supplierRow()], [{ total: "1" }], [row], [supplierRow()], [{ total: "1" }], []]);
  const service = serviceFor(db);
  assert.deepEqual(await service.listOrderingAddresses(7), { total: 1, items: [{
    id: 12, addressLine1: "1 Road", addressLine2: "", addressLine3: "", city: "Hong Kong",
    stateRegion: "", postalCode: "", countryCode: "HK", phone: "1234"
  }] });
  assert.match(db.calls[0].sql, /FOR UPDATE$/u);
  assert.match(db.calls[2].sql, /ORDER BY p\.is_primary DESC, a\.sort_order, a\.id/u);
  assert.deepEqual(db.calls[2].params, [7, 20, 0]);
  assert.deepEqual(await service.listOrderingAddresses(7, { page: 2, pageSize: 100 }), { total: 1, items: [] });
  assert.deepEqual(db.calls[5].params, [7, 100, 100]);
});

test("FR-020: the caller locks the supplier before the address and an unusable supplier fails closed", async () => {
  const suspended = supplierRow({ status: "suspended" });
  const db = fakeDatabase([[supplierRow()], [], [suspended], [suspended], []]);
  const service = serviceFor(db);
  const read = () => service.getOrderingAddressInTransaction(db.connection, 7, 13);
  assert.equal(await read(), null);
  assert.deepEqual(db.calls.map(({ params }) => params), [[7], [7, 13]]);
  assert.ok(db.calls.every(({ sql }) => /FOR UPDATE$/u.test(sql)));
  await assert.rejects(read(), { code: "SUPPLIER_NOT_USABLE" });
  assert.equal(db.transactions.length, 0);
  await assert.rejects(service.listOrderingAddresses(7), { code: "SUPPLIER_NOT_USABLE" });
  await assert.rejects(service.listOrderingAddresses(7), { code: "SUPPLIER_NOT_FOUND" });
  assert.equal(db.calls.length, 5);
});

test("getPurchaseDefaults revalidates Active status and shared references in the caller transaction", async () => {
  const database = fakeDatabase([
    [supplierRow()],
    [{
      id: 12, supplier_id: 7, label: "Ordering", address_line1: "1 Supply Road", address_line2: "",
      address_line3: "", city: "Hong Kong", state_region: "", postal_code: "", country_code: "HK",
      phone: "", notes: "", status: "active", version: 2, updated_at: 900
    }]
  ]);
  const service = serviceFor(database);

  const result = await service.getPurchaseDefaultsInTransaction(database.connection, 7, { atMs: 900 });
  assert.equal(result.supplier.supplierId, 7);
  assert.equal(result.currency.code, "HKD");
  assert.equal(result.paymentTerm.id, 3);
  assert.equal(result.orderingAddress.addressLine1, "1 Supply Road");
  assert.equal("sortOrder" in result.orderingAddress, false, "the display order is not part of the Purchasing provider contract (DEF-037)");
  assert.equal("bankAccounts" in result, false);
  assert.match(database.calls[1].sql, /purpose_code = 'ordering'/u);
});

test("unknown purpose, invalid timestamp, missing transaction and unavailable required provider fail closed", async () => {
  const database = fakeDatabase([[supplierRow()], [supplierRow()]]);
  const service = serviceFor(database, { businessMaster: null });

  await assert.rejects(() => service.findById(7, { purpose: "shipping" }), TypeError);
  await assert.rejects(() => service.findById(7, { purpose: "history", atMs: -1 }), TypeError);
  await assert.rejects(() => service.assertUsableInTransaction(null, 7, { purpose: "purchase" }), TypeError);
  await assert.rejects(
    () => service.getPurchaseDefaultsInTransaction(database.connection, 7),
    (error) => error.code === "BUSINESS_MASTER_NOT_READY" && error.statusCode === 503
  );
});

test("FR-024: one purchasable pair returns only the four hints and preserves zero days", async () => {
  const db = fakeDatabase([[supplierRow()], [{
    supplier_item_code: "AC-7", purchase_sku_uom_id: "42", minimum_order_qty: "12", standard_lead_time_days: 0,
    relationship_status: "preferred", supplier_item_name: "private", id: 99
  }]]);
  const items = {
    async assertUsable(id, options) {
      assert.equal(id, 9);
      assert.deepEqual(options, { purpose: "purchase", atMs: 900 });
      return { uoms: [{ skuUomId: 42, status: "active" }] };
    }
  };
  assert.deepEqual(await serviceFor(db, { items }).getPurchaseSuggestion(7, 9, { atMs: 900 }), {
    supplierItemCode: "AC-7", purchaseSkuUomId: 42, minimumOrderQty: 12, standardLeadTimeDays: 0
  });
  assert.deepEqual(db.calls.map(({ params }) => params), [[7], [7, 9]]);
  for (const { sql } of db.calls) {
    assert.match(sql, /^SELECT /u);
    assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE|ORDER BY|LIKE|SELECT \*/iu);
  }
});

test("FR-024: an unset UOM keeps the MOQ, but an inactive or unknown mapping hides the whole suggestion", async () => {
  const row = { supplier_item_code: "", purchase_sku_uom_id: null, minimum_order_qty: 10, standard_lead_time_days: null };
  const items = { async assertUsable() { return { uoms: [
    { skuUomId: 41, status: "active" }, { skuUomId: 42, status: "inactive" }
  ] }; } };
  const read = (rows) => serviceFor(fakeDatabase([[supplierRow()], rows]), { items }).getPurchaseSuggestion(7, 9);
  assert.deepEqual(await read([row]), {
    supplierItemCode: "", purchaseSkuUomId: null, minimumOrderQty: 10, standardLeadTimeDays: null
  });
  assert.equal(await read([]), null);
  for (const id of [42, 43]) {
    assert.equal(await read([{ ...row, supplier_item_code: "hidden", purchase_sku_uom_id: id }]), null);
  }
});

test("FR-024: invalid pairs and ineligible suppliers or SKUs cannot reach the relation read", async () => {
  const db = fakeDatabase([[], [supplierRow({ status: "suspended" })]]);
  const service = serviceFor(db, { items: purchasableItems() });
  for (const [supplierId, skuId] of [[[7], 9], [7, [9]], [0, 9], [7, 1.5], [7, Number.MAX_SAFE_INTEGER + 1]]) {
    await assert.rejects(service.getPurchaseSuggestion(supplierId, skuId), TypeError);
  }
  await assert.rejects(service.getPurchaseSuggestion(7, 9, { atMs: -1 }), TypeError);
  await assert.rejects(serviceFor(db).getPurchaseSuggestion(7, 9), TypeError);
  assert.equal(db.calls.length, 0);
  await assert.rejects(service.getPurchaseSuggestion(7, 9), { code: "SUPPLIER_NOT_FOUND" });
  await assert.rejects(service.getPurchaseSuggestion(7, 9), { code: "SUPPLIER_NOT_USABLE" });
  for (const code of ["SKU_NOT_FOUND", "SKU_NOT_USABLE"]) {
    const items = { async assertUsable() { throw Object.assign(new Error(code), { code }); } };
    await assert.rejects(serviceFor(db, { items }).getPurchaseSuggestion(7, 9), { code });
  }
  assert.ok(db.calls.every(({ sql }) => !sql.includes("supplier_sku_refs")));
});

test("TC-137 (SKU-009): TASK-052 (HD-163): SKU refs use the caller's connection, tolerate duplicates and return numeric keys and IDs", async () => {
  const database = fakeDatabase([[
    { id: "11", sku_id: "5", relationship_status: "stopped", supplier_item_code: "A-1", last_supplied_at: "2000", bank_account: "must-not-leak" },
    { id: 12, sku_id: 6, relationship_status: "preferred", supplier_item_code: "", last_supplied_at: null }
  ]]);
  database.withTransaction = () => assert.fail("must not open a transaction of its own");
  const service = serviceFor(database);

  const refs = await service.findSkuRefsInTransaction(database.connection, 7, [5, "6", 5, 9]);
  assert.deepEqual([...refs.entries()], [
    [5, { relationId: 11, relationshipStatus: "stopped", supplierItemCode: "A-1", lastSuppliedAt: 2000 }],
    [6, { relationId: 12, relationshipStatus: "preferred", supplierItemCode: "", lastSuppliedAt: null }]
  ]);
  assert.equal(database.calls.length, 1);
  assert.deepEqual(database.calls[0].params, [7, 5, 6, 9]);
  assert.doesNotMatch(database.calls[0].sql, /FOR UPDATE|SHARE/u, "a plain read takes no gap locks on missing refs");

  assert.equal((await service.findSkuRefsInTransaction(database.connection, 7, [])).size, 0);
  assert.equal(database.calls.length, 1, "an empty list sends no query");
  await service.findSkuRefsInTransaction(database.connection, 7, Array(100).fill(5));
  for (const args of [[null, 7, [1]], [database.connection, 0, [1]], [database.connection, 7, "1"], [database.connection, 7, [0]],
    [database.connection, 7, [1.5]], [database.connection, 7, Array(101).fill(5)]]) {
    await assert.rejects(() => service.findSkuRefsInTransaction(...args), TypeError);
  }
});

// ---- TASK-040：listForSku（設計 §8.7，HD-094）----

function poolDatabase(responses = []) {
  const calls = [];
  return {
    calls,
    async withTransaction() { throw new Error("listForSku reads from the pool"); },
    async query(sql, params = []) {
      calls.push({ sql, params });
      return [responses.shift() ?? []];
    }
  };
}

function forSkuRow(overrides = {}) {
  return { ...supplierRow(), relation_id: null, relationship_status: null, supplier_item_code: null, last_supplied_at: null, exact_rank: 1, ...overrides };
}

const purchasableItems = (calls = []) => ({
  async assertUsable(skuId, options) { calls.push({ skuId, options }); return { skuId, usable: true }; }
});

test("TASK-040: listForSku rejects malformed input and needs an Item lookup", async () => {
  const service = serviceFor(poolDatabase(), { items: purchasableItems() });
  for (const [skuId, options] of [[0, {}], ["x", {}], [5, { q: "a".repeat(191) }], [5, { q: "a\u0000" }], [5, { q: 1 }],
    [5, { page: 0 }], [5, { pageSize: 101 }], [5, { pageSize: 1.5 }], [5, { page: Number.MAX_SAFE_INTEGER, pageSize: 100 }]]) {
    await assert.rejects(() => service.listForSku(skuId, options), TypeError, JSON.stringify([skuId, options]));
  }
  await assert.rejects(() => serviceFor(poolDatabase()).listForSku(5), /requires an Item lookup/u);
});

test("TASK-040 (HD-094 3A): an SKU that cannot be purchased fails closed before any Supplier query", async () => {
  const database = poolDatabase();
  const refused = Object.assign(new Error("SKU 5 is not usable"), { code: "SKU_NOT_USABLE" });
  const service = serviceFor(database, { items: { async assertUsable() { throw refused; } } });
  await assert.rejects(() => service.listForSku(5), (error) => error === refused);
  assert.equal(database.calls.length, 0);
});

test("TASK-040 (HD-095 B): without a search, total counts Active Suppliers; ranked ones come first, the rest follow by name", async () => {
  const database = poolDatabase([[{ total: 3 }], [{ headTotal: 1 }], [forSkuRow({ id: 9, relation_id: 4, relationship_status: "preferred" })],
    [forSkuRow(), forSkuRow({ id: 8, supplier_code: "SUP-008" })]]);
  const itemCalls = [];
  const result = await serviceFor(database, { items: purchasableItems(itemCalls) }).listForSku(5, { atMs: 900 });

  assert.deepEqual(itemCalls, [{ skuId: 5, options: { purpose: "purchase", atMs: 900 } }]);
  const [count, headCount, head, rest] = database.calls;
  assert.match(count.sql, /^SELECT COUNT\(\*\) AS total FROM suppliers s WHERE s\.status = 'active'$/u);
  assert.deepEqual(count.params, []);
  assert.match(headCount.sql, /FROM \(SELECT y\.supplier_id AS id FROM supplier_sku_refs y WHERE y\.sku_id = \? AND \(y\.relationship_status = 'preferred'/u);
  assert.match(headCount.sql, /\) h STRAIGHT_JOIN suppliers s ON s\.id = h\.id/u, "the head drives the join (TASK-050)");
  assert.deepEqual(headCount.params, [5, 5]);
  assert.deepEqual(head.params, [5, 5, 20, 0]);
  assert.match(rest.sql, /AND NOT COALESCE\(\(r\.relationship_status = 'preferred' OR \(r\.relationship_status <> 'stopped' AND r\.last_supplied_at IS NOT NULL\)\), FALSE\)/u);
  assert.doesNotMatch(rest.sql, /NOT EXISTS/u, "an antijoin made MySQL scan every relation (HD-095)");
  assert.match(rest.sql, /ORDER BY s\.supplier_name, s\.id LIMIT \? OFFSET \?$/u);
  assert.deepEqual(rest.params, [5, 19, 0], "fills the page after the head, from the start of the rest");
  assert.deepEqual([result.total, result.items.map((item) => item.supplierId)], [3, [9, 7, 8]]);
  assert.deepEqual(result.items[1], {
    supplierId: 7, supplierCode: "SUP-007", supplierName: "Evergreen Trading", displayName: "Evergreen", defaultCurrencyCode: "HKD",
    defaultPaymentTermId: 3, status: "active", version: 4, usable: true, reasons: [], rankReason: null, relation: null
  });
  assert.equal(JSON.stringify(result).includes("bank"), false);
});

test("TASK-040 (HD-095 B): a page past the head skips the head query and offsets into the rest", async () => {
  const database = poolDatabase([[{ total: 50 }], [{ headTotal: 7 }], []]);
  await serviceFor(database, { items: purchasableItems() }).listForSku(5, { page: 3, pageSize: 10 });
  assert.equal(database.calls.length, 3);
  assert.deepEqual(database.calls[2].params.slice(-2), [10, 13]);
});

test("TASK-040 (HD-094 4A): a search matches the Supplier list fields or this SKU's Supplier Item Code, and exact matches rank first", async () => {
  const database = poolDatabase([[{ supplier_id: 11 }, { supplier_id: 12 }], [{ total: 30 }], [{ headTotal: 0 }], []]);
  await serviceFor(database, { items: purchasableItems() }).listForSku(5, { q: " ＡＢ-1 ", page: 3, pageSize: 10 });
  const [byItemCode, count, headCount, rest] = database.calls;
  assert.deepEqual([byItemCode.sql, byItemCode.params],
    ["SELECT supplier_id FROM supplier_sku_refs WHERE sku_id = ? AND supplier_item_code_key = ?", [5, "ab-1"]], "NFKC, trimmed, lower-cased");
  // HD-108 A：for-SKU 唔搜識別號，所以冇 supplier_identifiers 子查詢。
  const match = ["ab-1%", "%AB-1%", "%AB-1%", "%AB-1%", "%AB-1%", 11, 12];
  assert.match(count.sql, /general_email LIKE \? ESCAPE '\\\\' OR s\.id IN \(\?,\?\)\)$/u);
  assert.doesNotMatch(count.sql, /supplier_identifiers/u);
  assert.deepEqual(count.params, match);
  assert.match(headCount.sql, / OR y\.supplier_item_code_key = \?\) UNION SELECT id FROM suppliers WHERE supplier_code_key = \?\) h/u);
  assert.deepEqual(headCount.params, [5, "ab-1", "ab-1", 5, ...match]);
  assert.match(rest.sql, /AND s\.supplier_code_key <> \? ORDER BY/u);
  assert.match(rest.sql, / OR r\.supplier_item_code_key = \?\), FALSE\) AND s\.supplier_code_key <> \? ORDER BY/u);
  assert.deepEqual(rest.params, [5, ...match, "ab-1", "ab-1", 10, 20]);
});

test("TASK-040 (HD-095 B): no Item Code match adds no IN list, and an empty rest is not read", async () => {
  const database = poolDatabase([[], [{ total: 1 }], [{ headTotal: 1 }], [forSkuRow({ exact_rank: 0 })]]);
  const result = await serviceFor(database, { items: purchasableItems() }).listForSku(5, { q: "SUP-007" });
  assert.equal(database.calls.length, 4, "item code, count, head count, head — no rest query");
  assert.doesNotMatch(database.calls[1].sql, / IN \(/u);
  assert.deepEqual(result.items.map((item) => item.rankReason), ["exact_match"]);
});

test("TASK-040 (HD-094 2A): rankReason follows exact, preferred, recently supplied; stopped never ranks", async () => {
  const relation = (id, status, lastSuppliedAt = null, exact = 1) => forSkuRow({ id, relation_id: 9, relationship_status: status,
    supplier_item_code: "AB-1", last_supplied_at: lastSuppliedAt, exact_rank: exact });
  const rows = [relation(1, "stopped", 500, 0), relation(2, "preferred"), relation(3, "alternative", 400), relation(4, "stopped", 300),
    relation(5, "alternative")];
  const result = await serviceFor(poolDatabase([[{ total: 5 }], [{ headTotal: 5 }], rows]), { items: purchasableItems() }).listForSku(5);
  assert.deepEqual(result.items.map((item) => item.rankReason), ["exact_match", "preferred", "recently_supplied", null, null]);
  assert.deepEqual(result.items[3].relation, { relationId: 9, relationshipStatus: "stopped", supplierItemCode: "AB-1", lastSuppliedAt: 300 });
});

test("TASK-040 (REV-087 I-3): an SKU ID is reported as one, and null options mean the defaults", async () => {
  const service = serviceFor(poolDatabase([[{ total: 0 }], [{ headTotal: 0 }]]), { items: purchasableItems() });
  await assert.rejects(() => service.listForSku(0), /^TypeError: SKU ID must be a positive safe integer$/u);
  assert.deepEqual(await service.listForSku(5, null), { items: [], total: 0, page: 1, pageSize: 20 });
});

test("TASK-040 (REV-087 L-3): a Supplier seen in both reads is returned once", async () => {
  const database = poolDatabase([[{ total: 3 }], [{ headTotal: 1 }], [forSkuRow()], [forSkuRow(), forSkuRow({ id: 8 })]]);
  const result = await serviceFor(database, { items: purchasableItems() }).listForSku(5);
  assert.deepEqual(result.items.map((item) => item.supplierId), [7, 8]);
});

test("TASK-050 (design §12.4): each for-SKU lookup logs how many results each ranking reason placed, as numbers only", async () => {
  const relation = (id, status, lastSuppliedAt = null, exact = 1) => forSkuRow({ id, supplier_name: `Secret ${id}`, relation_id: id,
    relationship_status: status, supplier_item_code: "AB-1", last_supplied_at: lastSuppliedAt, exact_rank: exact });
  const logged = [];
  const logger = { info: (event, message, context) => logged.push({ event, context }), error() {} };
  await serviceFor(poolDatabase([[], [{ total: 9 }], [{ headTotal: 4 }], [relation(1, "stopped", 5, 0), relation(2, "preferred"),
    relation(3, "alternative", 4), relation(4, "alternative", 3)], [forSkuRow({ id: 5 })]]), { logger, items: purchasableItems() })
    .listForSku(5, { q: "x", pageSize: 5 });
  assert.deepEqual(logged, [{ event: "supplier.for_sku.lookup", context: { skuId: 5, page: 1, pageSize: 5, returned: 5, total: 9, searched: true,
    ranked: { exact_match: 1, preferred: 1, recently_supplied: 2, none: 1 } } }]);
  assert.equal(JSON.stringify(logged).includes("Secret"), false, "no Supplier names in the log");
});

test("TASK-050 (REV-089 L-4): the lookup log reflects no search, the requested page and the de-duplicated results", async () => {
  const logged = [];
  const logger = { info: (event, message, context) => logged.push(context), error() {} };
  const preferred = forSkuRow({ id: 3, relation_id: 30, relationship_status: "preferred" });
  await serviceFor(poolDatabase([[{ total: 9 }], [{ headTotal: 3 }], [preferred], [preferred, forSkuRow({ id: 4 })]]),
    { logger, items: purchasableItems() }).listForSku(5, { page: 2, pageSize: 2 });
  assert.deepEqual(logged, [{ skuId: 5, page: 2, pageSize: 2, returned: 2, total: 9, searched: false,
    ranked: { exact_match: 0, preferred: 1, recently_supplied: 0, none: 1 } }], "the duplicate Supplier 3 is counted once");
});
