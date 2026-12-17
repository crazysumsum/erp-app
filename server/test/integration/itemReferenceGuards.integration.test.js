import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { ItemAdminService } from "../../src/modules/item/ItemAdminService.js";
import { ItemLookupService } from "../../src/modules/item/ItemLookupService.js";
import { InventoryPostingService } from "../../src/modules/inventory/InventoryPostingService.js";
import { SalesLookupService } from "../../src/modules/sales/SalesLookupService.js";
import { SupplierRelationService } from "../../src/modules/supplier/SupplierRelationService.js";
import { inventoryCommandFixture } from "../../test-support/inventoryFixtures.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function fixture(t, { status = "draft" } = {}) {
  const config = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: { ...config, application: { ...config.application, port: 0 } } });
  const db = app.services.require("mysqldatabase"), now = Date.now(), suffix = randomUUID().slice(0, 8);
  const insert = async (sql, params = []) => Number((await db.execute(sql, params))[0].insertId);
  const actorId = await insert("INSERT INTO users (username, password_hash, created_at, updated_at) VALUES (?, 'unused', ?, ?)", [`item-ref-${suffix}`, now, now]);
  const categoryId = await insert("INSERT INTO item_categories (name, created_at, updated_at) VALUES (?, ?, ?)", [`ref-${suffix}`, now, now]);
  const brandId = await insert("INSERT INTO item_brands (name, created_at, updated_at) VALUES (?, ?, ?)", [`ref-${suffix}`, now, now]);
  const uomIds = [];
  for (const code of ["EA", "BOX"]) uomIds.push(await insert("INSERT INTO item_uoms (code, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [`${code}${suffix}`, code, now, now]));
  const itemId = await insert("INSERT INTO items (name, category_id, brand_id, product_type, status, created_at, updated_at) VALUES (?, ?, ?, 'variant', ?, ?, ?)", [`ref-${suffix}`, categoryId, brandId, status, now, now]);
  const skuIds = [], mappingIds = [];
  for (let i = 0; i < 2; i++) {
    const skuId = await insert(`INSERT INTO item_skus (item_id, sku_code, sku_name, tracking_policy, purchasable, sellable, inventory_tracked, suggested_price_amount, status, created_at, updated_at)
      VALUES (?, ?, 'Reference SKU', 'none', 1, 1, 1, '1.0000', ?, ?, ?)`, [itemId, `REF-${suffix}-${i}`, status, now, now]);
    skuIds.push(skuId);
    for (let j = 0; j < uomIds.length; j++) mappingIds.push(await insert(`INSERT INTO item_sku_uoms (sku_id, uom_id, to_base_factor, is_base, is_default_purchase, is_default_sale, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [skuId, uomIds[j], j ? 24 : 1, j ? 0 : 1, j ? 0 : 1, j ? 0 : 1, now, now]));
  }
  const warehouseId = await insert("INSERT INTO inventory_warehouses (warehouse_code, normalized_code, warehouse_name, created_at, updated_at) VALUES (?, ?, 'Reference test', ?, ?)", [`REF-${suffix}`, `ref-${suffix}`, now, now]);
  const binId = await insert("INSERT INTO inventory_bins (warehouse_id, bin_code, normalized_code, created_at, updated_at) VALUES (?, 'A', 'a', ?, ?)", [warehouseId, now, now]);
  const dependencies = { database: db, logger: app.services.require("logging").logger, time: app.services.require("time") };
  const service = new ItemAdminService(dependencies), lookup = new ItemLookupService(dependencies);
  const command = { actorId, claimedRoles: [], claimedPermissions: [], version: 1, reason: "TASK-043 developer verification" };
  const snapshot = async () => {
    const [items] = await db.query("SELECT id, status, version FROM items WHERE id = ?", [itemId]);
    const [skus] = await db.query("SELECT id, status, version FROM item_skus WHERE item_id = ? ORDER BY id", [itemId]);
    const [uoms] = await db.query("SELECT * FROM item_sku_uoms WHERE sku_id IN (?, ?) ORDER BY id", skuIds);
    const [barcodes] = await db.query("SELECT * FROM item_sku_barcodes WHERE sku_id IN (?, ?) ORDER BY id", skuIds);
    const [audit] = await db.query("SELECT * FROM item_audit_logs WHERE actor_user_id = ? ORDER BY id", [actorId]);
    return { items, skus, uoms, barcodes, audit };
  };
  const stock = async (quantity, stockStatus = "AVAILABLE", skuId = skuIds[0]) => insert(`INSERT INTO inventory_stock_balances
    (warehouse_id, bin_id, sku_id, stock_status, on_hand_quantity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [warehouseId, binId, skuId, stockStatus, quantity, now, now]);
  const update = (changes = {}) => service.updateSku({ ...command, id: skuIds[0], skuName: "Reference SKU", trackingPolicy: "none", purchasable: true,
    sellable: true, inventoryTracked: true, suggestedPriceAmount: "1.0000", barcodes: [],
    uoms: uomIds.map((uomId, index) => ({ id: mappingIds[index], uomId, toBaseFactor: index ? 24 : 1, isBase: !index, isDefaultPurchase: !index, isDefaultSale: !index })), ...changes });
  const salesLine = async (type, status) => {
    const customerId = await insert(`INSERT INTO customers (customer_code, customer_code_key, legal_name, legal_name_key, default_currency_code, status, created_at, updated_at)
      VALUES (?, ?, 'Reference customer', ?, 'HKD', 'active', ?, ?)`, [`REF-${suffix}`, `ref-${suffix}`, `ref-${suffix}`, now, now]);
    if (type === "quotation") {
      const id = await insert(`INSERT INTO sales_quotations (quotation_number, status, customer_id, customer_code_snapshot, customer_name_snapshot, currency_code,
        quotation_date, valid_until, line_count, total_amount, created_at, updated_at, last_business_updated_at)
        VALUES (?, ?, ?, 'Reference', 'Reference customer', 'HKD', '2026-10-09', '2099-12-31', 1, 1, ?, ?, ?)`, [`REF-${suffix}`, status, customerId, now, now, now]);
      await insert(`INSERT INTO sales_quotation_lines (quotation_id, line_no, sku_id, item_name_snapshot, sku_code_snapshot, sku_name_snapshot, sku_uom_id,
        uom_code_snapshot, uom_name_snapshot, to_base_factor_snapshot, quantity, base_quantity, unit_selling_price, price_source, line_amount, created_at, updated_at)
        VALUES (?, 1, ?, 'Reference', 'Reference', 'Reference SKU', ?, 'BOX', 'Box', 24, 1, 24, 1, 'MANUAL', 1, ?, ?)`, [id, skuIds[0], mappingIds[1], now, now]);
      return id;
    }
    const id = await insert(`INSERT INTO sales_orders (sales_order_number, status, source_type, customer_id, customer_code_snapshot, customer_name_snapshot, currency_code,
      fulfillment_warehouse_id, warehouse_code_snapshot, warehouse_name_snapshot, order_date, line_count, total_amount, created_at, updated_at, last_business_updated_at)
      VALUES (?, ?, 'MANUAL', ?, 'Reference', 'Reference customer', 'HKD', ?, 'Reference', 'Reference', '2026-10-09', 1, 1, ?, ?, ?)`, [`REF-${suffix}`, status, customerId, warehouseId, now, now, now]);
    await insert(`INSERT INTO sales_order_lines (sales_order_id, line_no, sku_id, item_name_snapshot, sku_code_snapshot, sku_name_snapshot, sku_uom_id,
      uom_code_snapshot, uom_name_snapshot, to_base_factor_snapshot, tracking_policy_snapshot, ordered_quantity, ordered_base_quantity, unit_selling_price,
      price_source, line_amount, created_at, updated_at) VALUES (?, 1, ?, 'Reference', 'Reference', 'Reference SKU', ?, 'BOX', 'Box', 24, 'none', 1, 24, 1, 'MANUAL', 1, ?, ?)`, [id, skuIds[0], mappingIds[1], now, now]);
    return id;
  };
  const cleanup = [];
  t.after(async () => {
    try {
      for (const remove of cleanup) await remove();
      await db.execute("DELETE FROM sales_orders WHERE sales_order_number = ?", [`REF-${suffix}`]);
      await db.execute("DELETE FROM sales_quotations WHERE quotation_number = ?", [`REF-${suffix}`]);
      await db.execute("DELETE FROM customers WHERE customer_code = ?", [`REF-${suffix}`]);
      await db.execute("DELETE FROM inventory_stock_balances WHERE warehouse_id = ?", [warehouseId]);
      await db.execute("DELETE FROM inventory_stock_controls WHERE warehouse_id = ?", [warehouseId]);
      await db.execute("DELETE FROM inventory_lots WHERE sku_id IN (?, ?)", skuIds);
      await db.execute("DELETE FROM inventory_bins WHERE id = ?", [binId]);
      await db.execute("DELETE FROM inventory_warehouses WHERE id = ?", [warehouseId]);
      await db.execute("DELETE FROM item_audit_logs WHERE actor_user_id = ?", [actorId]);
      await db.execute("DELETE FROM item_sku_barcodes WHERE sku_id IN (?, ?)", skuIds);
      await db.execute("DELETE FROM item_sku_uoms WHERE sku_id IN (?, ?)", skuIds);
      await db.execute("DELETE FROM item_skus WHERE item_id = ?", [itemId]);
      await db.execute("DELETE FROM items WHERE id = ?", [itemId]);
      await db.execute("DELETE FROM item_uoms WHERE id IN (?, ?)", uomIds);
      await db.execute("DELETE FROM item_brands WHERE id = ?", [brandId]);
      await db.execute("DELETE FROM item_categories WHERE id = ?", [categoryId]);
      await db.execute("DELETE FROM users WHERE id = ?", [actorId]);
    } finally { await app.shutdown("item_reference_test_complete"); }
  });
  return { app, db, insert, now, suffix, itemId, skuIds, mappingIds, uomIds, warehouseId, binId, service, lookup, command, snapshot, stock, update, salesLine, cleanup };
}

function referenced(code, types) {
  return error => {
    assert.equal(error.publicCode, code);
    assert.equal(error.statusCode, 409);
    assert.deepEqual(error.publicDetails.referenceTypes, types);
    assert.doesNotMatch(error.publicMessage, /SQL|CONSTRAINT|FOREIGN KEY/iu);
    return true;
  };
}

// Real migrated Supplier tables; synthetic history is not an authoritative completed-GR fixture.
async function supplierReference(f, { mappingId = f.mappingIds[1], event = false } = {}) {
  const code = `IC-${f.suffix}`;
  const supplierId = await f.insert(`INSERT INTO suppliers
    (supplier_code, supplier_code_key, supplier_name, supplier_name_key, default_currency_code, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'HKD', 'active', ?, ?)`, [code, code.toLowerCase(), code, code.toLowerCase(), f.now, f.now]);
  f.cleanup.push(async () => {
    await f.db.execute("DELETE FROM supplier_supply_events WHERE supplier_id = ?", [supplierId]);
    await f.db.execute("DELETE FROM supplier_sku_refs WHERE supplier_id = ?", [supplierId]);
    await f.db.execute("DELETE FROM supplier_audit_logs WHERE supplier_id = ?", [supplierId]);
    await f.db.execute("DELETE FROM suppliers WHERE id = ?", [supplierId]);
  });
  const relationId = await f.insert(`INSERT INTO supplier_sku_refs
    (supplier_id, sku_id, purchase_sku_uom_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  [supplierId, f.skuIds[0], mappingId, f.now, f.now]);
  if (event) await f.insert(`INSERT INTO supplier_supply_events
    (event_id, source_type, source_id, source_line_id, supplier_id, sku_id, relation_id, supplied_at, payload_hash, created_at)
    VALUES (?, 'goods_receipt', ?, 1, ?, ?, ?, ?, ?, ?)`,
  [`IC-${f.suffix}-${supplierId}`, supplierId, supplierId, f.skuIds[0], relationId, f.now, "a".repeat(64), f.now]);
  const snapshot = async () => {
    const [relations] = await f.db.query("SELECT * FROM supplier_sku_refs WHERE supplier_id = ?", [supplierId]);
    const [events] = await f.db.query("SELECT * FROM supplier_supply_events WHERE supplier_id = ?", [supplierId]);
    const [audit] = await f.db.query("SELECT * FROM supplier_audit_logs WHERE supplier_id = ?", [supplierId]);
    return { relations, events, audit };
  };
  const service = new SupplierRelationService({ database: f.db, items: f.lookup,
    logger: f.app.services.require("logging").logger, time: f.app.services.require("time"),
    authorize: async () => ({ username: "Item reference fixture" }) });
  return { supplierId, relationId, snapshot, service };
}

integrationTest("TC-004/TC-005 TASK-043 C: real Supplier relations and events reject Draft deletion with public types and atomic rollback", async t => {
  for (const event of [false, true]) await t.test(`event=${event}`, async child => {
    const f = await fixture(child), supplier = await supplierReference(f, { event });
    const before = await f.snapshot(), supplierBefore = await supplier.snapshot();
    const types = event ? ["supplier_sku_refs", "supplier_supply_events"] : ["supplier_sku_refs"];
    await assert.rejects(f.service.deleteSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", types));
    await assert.rejects(f.service.deleteItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", types));
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(await supplier.snapshot(), supplierBefore);
  });
});

integrationTest("TC-004 TASK-043 C: Supplier mapping ownership and IDs survive safe edits while incompatible changes roll back", async t => {
  const f = await fixture(t, { status: "active" }), supplier = await supplierReference(f);
  await assert.rejects(f.db.execute("UPDATE supplier_sku_refs SET purchase_sku_uom_id = ? WHERE id = ?", [f.mappingIds[3], supplier.relationId]),
    error => (error.cause?.code ?? error.code) === "ER_NO_REFERENCED_ROW_2");
  const original = await f.snapshot(), supplierBefore = await supplier.snapshot();
  await f.update({ suggestedPriceAmount: "2.0000" });
  const before = await f.snapshot();
  assert.deepEqual(before.uoms.map(row => row.id), original.uoms.map(row => row.id));
  assert.deepEqual(await supplier.snapshot(), supplierBefore);
  const uoms = before.uoms.filter(row => Number(row.sku_id) === f.skuIds[0]).map(row => ({
    id: Number(row.id), uomId: Number(row.uom_id), toBaseFactor: Number(row.to_base_factor),
    isBase: Boolean(row.is_base), isDefaultPurchase: Boolean(row.is_default_purchase), isDefaultSale: Boolean(row.is_default_sale)
  }));
  await assert.rejects(f.update({ version: 2, uoms: [uoms[0]] }), referenced("UOM_CHANGE_BLOCKED", ["supplier_sku_refs"]));
  await assert.rejects(f.update({ version: 2, uoms: [uoms[0], { ...uoms[1], toBaseFactor: 30 }] }), referenced("UOM_CHANGE_BLOCKED", ["supplier_sku_refs"]));
  await assert.rejects(f.update({ version: 2, uoms: [
    { ...uoms[0], toBaseFactor: 2, isBase: false },
    { ...uoms[1], toBaseFactor: 1, isBase: true }
  ] }), referenced("UOM_CHANGE_BLOCKED", ["supplier_sku_refs"]));
  await assert.rejects(f.update({ version: 2, trackingPolicy: "serial" }), error => {
    assert.equal(error.publicCode, "TRACKING_POLICY_CHANGE_BLOCKED");
    assert.equal(error.statusCode, 409);
    return true;
  });
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(await supplier.snapshot(), supplierBefore);
});

integrationTest("TASK-043: Draft Item and SKU deletion report real Inventory references and leave the aggregate untouched", async t => {
  const f = await fixture(t);
  await f.stock(0);
  const before = await f.snapshot();
  await assert.rejects(f.service.deleteItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", ["inventory_stock_balances"]));
  await assert.rejects(f.service.deleteSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", ["inventory_stock_balances"]));
  assert.deepEqual(await f.snapshot(), before);
});

integrationTest("TASK-043: unreferenced Draft SKU and Item deletion still succeed and record only successful audits", async t => {
  const f = await fixture(t);
  await f.service.deleteSku({ ...f.command, id: f.skuIds[1] });
  await f.service.deleteItem({ ...f.command, id: f.itemId });
  const after = await f.snapshot();
  assert.deepEqual(after.items, []);
  assert.deepEqual(after.skus, []);
  assert.deepEqual(after.uoms, []);
  assert.deepEqual(after.audit.map(row => row.action), ["sku.delete", "item.delete"]);
});

integrationTest("TASK-043: real Sales quotation UOM references block removal and Draft deletion without rebuilding retained mappings", async t => {
  const f = await fixture(t);
  await f.salesLine("quotation", "CANCELLED");
  const before = await f.snapshot();
  await assert.rejects(f.update({ uoms: [{ id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true }] }),
    referenced("UOM_CHANGE_BLOCKED", ["sales_quotation_lines"]));
  await assert.rejects(f.service.deleteItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", ["sales_quotation_lines"]));
  await assert.rejects(f.service.deleteSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", ["sales_quotation_lines"]));
  assert.deepEqual(await f.snapshot(), before);
  await f.update({ skuName: "Renamed safely" });
  assert.deepEqual((await f.snapshot()).uoms.map(row => row.id), before.uoms.map(row => row.id));
});

integrationTest("TASK-043: live Sales quotations/orders block archive, cancelled/completed snapshots remain readable after archive", async t => {
  for (const [type, openStatus, terminalStatus, table] of [
    ["quotation", "ISSUED", "CANCELLED", "sales_quotation_lines"],
    ["order", "CONFIRMED", "COMPLETED", "sales_order_lines"]
  ]) {
    await t.test(type, async child => {
      const f = await fixture(child, { status: "inactive" });
      const documentId = await f.salesLine(type, openStatus), before = await f.snapshot();
      await assert.rejects(f.service.archiveItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", [table]));
      await assert.rejects(f.service.archiveSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", [table]));
      assert.deepEqual(await f.snapshot(), before);
      await f.db.execute(`UPDATE ${type === "quotation" ? "sales_quotations" : "sales_orders"} SET status = ? WHERE id = ?`, [terminalStatus, documentId]);
      await f.service.archiveItem({ ...f.command, id: f.itemId });
      const [[line]] = await f.db.query(`SELECT sku_id, sku_uom_id, to_base_factor_snapshot FROM ${table} WHERE sku_id = ?`, [f.skuIds[0]]);
      assert.equal(Number(line.sku_uom_id), f.mappingIds[1]);
      assert.equal(Number(line.to_base_factor_snapshot), 24);
    });
  }
});

integrationTest("TC-005 TASK-043 C: soft Supplier relations and history survive single and bulk archive and remain readable", async t => {
  for (const target of ["item", "sku", "bulk"]) await t.test(target, async child => {
    const f = await fixture(child, { status: "inactive" }), supplier = await supplierReference(f, { mappingId: null, event: true });
    const before = await supplier.snapshot();
    if (target === "item") await f.service.archiveItem({ ...f.command, id: f.itemId });
    else if (target === "sku") await f.service.archiveSku({ ...f.command, id: f.skuIds[0] });
    else await f.service.bulkChangeStatus({ ...f.command, targetType: "sku", action: "archive", targets: f.skuIds.map(id => ({ id, version: 1 })) });
    assert.deepEqual(await supplier.snapshot(), before);
    const view = await supplier.service.list({ ...f.command, supplierId: supplier.supplierId });
    assert.equal(view.total, 1);
    assert.equal(view.items[0].skuStatus, "archived");
    assert.equal(view.items[0].relationshipStatus, "alternative");
    assert.equal((await f.lookup.findById(f.skuIds[0], { purpose: "purchase" })).usable, false);
    const archived = await f.snapshot();
    await assert.rejects(f.update({ version: Number(archived.skus[0].version), uoms: [
      { id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true },
      { id: f.mappingIds[1], uomId: f.uomIds[1], toBaseFactor: 30, isBase: false }
    ] }), referenced("UOM_CHANGE_BLOCKED", ["supplier_sku_refs", "supplier_supply_events"]));
    assert.deepEqual(await f.snapshot(), archived);
  });
});

integrationTest("TC-004/TC-005 TASK-043 C: native Supplier FK fallback returns public types or unknown without partial deletion", async t => {
  for (const target of ["item", "sku", "uom"]) for (const hideFallback of [false, true]) {
    await t.test(`${target}: hidden=${hideFallback}`, async child => {
      const f = await fixture(child), supplier = await supplierReference(f);
      let failed = false;
      interceptTransactions(f, (tx, sql, params) => {
        if (sql.includes("information_schema.key_column_usage") && (!failed || hideFallback)) return [[]];
        return tx.query(sql, params);
      });
      const original = f.service.database.withTransaction;
      f.service.database.withTransaction = (work, options) => original(tx => work({ ...tx,
        execute: async (...args) => { try { return await tx.execute(...args); } catch (error) { failed = true; throw error; } }
      }), options);
      const before = await f.snapshot(), supplierBefore = await supplier.snapshot();
      const action = target === "item" ? f.service.deleteItem({ ...f.command, id: f.itemId })
        : target === "sku" ? f.service.deleteSku({ ...f.command, id: f.skuIds[0] })
          : f.update({ uoms: [{ id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true }] });
      await assert.rejects(action, referenced(target === "item" ? "ITEM_REFERENCED" : target === "sku" ? "SKU_REFERENCED" : "UOM_CHANGE_BLOCKED",
        [hideFallback ? "unknown" : "supplier_sku_refs"]));
      assert.equal(failed, true, "the actual migrated MySQL FK must reject deletion");
      assert.deepEqual(await f.snapshot(), before);
      assert.deepEqual(await supplier.snapshot(), supplierBefore);
    });
  }
});

integrationTest("TC-004 TASK-043 C: Supplier-create and UOM-removal races retain the native FK winner in both commit orders", { timeout: 10_000 }, async t => {
  for (const supplierFirst of [true, false]) await t.test(`supplier first=${supplierFirst}`, async child => {
    const f = await fixture(child, { status: "active" }), supplier = await supplierReference(f);
    await f.db.execute("DELETE FROM supplier_sku_refs WHERE id = ?", [supplier.relationId]);
    const ready = Promise.withResolvers(), release = Promise.withResolvers(), attempting = Promise.withResolvers();
    const operations = [];
    const start = promise => { operations.push(promise); void promise.catch(() => {}); return promise; };
    const wait = (marker, operation) => Promise.race([marker, operation.then(() => { throw new Error("Operation completed before its scheduling marker"); })]);
    f.cleanup.unshift(async () => { release.resolve(); await Promise.allSettled(operations); });
    const create = () => supplier.service.create({ ...f.command, supplierId: supplier.supplierId, skuId: f.skuIds[0], purchaseSkuUomId: f.mappingIds[1] });
    const remove = () => f.update({ uoms: [{ id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true }] });
    const instrument = (tx, hold) => ({ query: (...args) => tx.query(...args), execute: async (sql, params) => {
      const relevant = sql.includes(hold ? "INSERT INTO supplier_sku_refs" : "DELETE FROM item_sku_uoms");
      const waiting = sql.includes(hold ? "DELETE FROM item_sku_uoms" : "INSERT INTO supplier_sku_refs");
      if (waiting) attempting.resolve();
      const result = await tx.execute(sql, params);
      if (relevant) { ready.resolve(); await release.promise; }
      return result;
    } });
    if (supplierFirst) {
      supplier.service.database = { query: (...args) => f.db.query(...args),
        withTransaction: (work, options) => f.db.withTransaction(tx => work(instrument(tx, true)), options) };
      interceptTransactions(f, (tx, sql, params) => {
        if (sql.includes("SELECT * FROM item_skus WHERE id = ? FOR UPDATE")) attempting.resolve();
        return tx.query(sql, params);
      });
      const created = start(create());
      await wait(ready.promise, created);
      const before = await f.snapshot(), changing = start(remove());
      const rejected = start(assert.rejects(changing, referenced("UOM_CHANGE_BLOCKED", ["supplier_sku_refs"])));
      await wait(attempting.promise, changing);
      release.resolve();
      const relation = await created;
      await rejected;
      assert.equal(relation.purchaseSkuUomId, f.mappingIds[1]);
      assert.deepEqual(await f.snapshot(), before);
    } else {
      f.service.database = { query: (...args) => f.db.query(...args),
        withTransaction: (work, options) => f.db.withTransaction(tx => work(instrument(tx, false)), options) };
      supplier.service.database = { query: (...args) => f.db.query(...args),
        withTransaction: (work, options) => f.db.withTransaction(tx => work({ query: (...args) => tx.query(...args),
          execute: (sql, params) => { if (sql.includes("INSERT INTO supplier_sku_refs")) attempting.resolve(); return tx.execute(sql, params); }
        }), options) };
      const supplierBefore = await supplier.snapshot(), removed = start(remove());
      await wait(ready.promise, removed);
      const creating = start(create()), rejected = start(assert.rejects(creating, error => error.publicCode === "SUPPLIER_SKU_UOM_INVALID"));
      await wait(attempting.promise, creating);
      release.resolve();
      await removed;
      await rejected;
      assert.deepEqual(await supplier.snapshot(), supplierBefore);
      const after = await f.snapshot();
      assert.equal(after.uoms.some(row => Number(row.id) === f.mappingIds[1]), false);
      assert.equal(Number(after.skus[0].version), 2);
    }
  });
});

integrationTest("TC-004 TASK-043 C: a new GR event fails closed without the real source adapter and leaves all histories unchanged", async t => {
  const f = await fixture(t, { status: "inactive" }), supplier = await supplierReference(f);
  const before = await f.snapshot(), supplierBefore = await supplier.snapshot();
  await assert.rejects(supplier.service.recordSupply({ eventId: `IC-new-${f.suffix}`, sourceType: "goods_receipt",
    sourceId: supplier.supplierId, sourceLineId: 1, supplierId: supplier.supplierId, skuId: f.skuIds[0], suppliedAt: f.now }),
  error => { assert.equal(error.publicCode, "SUPPLIER_SUPPLY_SOURCE_UNAVAILABLE"); assert.equal(error.statusCode, 503); return true; });
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(await supplier.snapshot(), supplierBefore);
});

// Interception controls scheduling/fallback only; actual schema, locks and FK failures remain MySQL's.
function interceptTransactions(f, query) {
  f.service.database = {
    query: (...args) => f.db.query(...args), execute: (...args) => f.db.execute(...args),
    withTransaction: (work, options) => f.db.withTransaction(tx => work({
      query: (sql, params) => query(tx, sql, params), execute: (...args) => tx.execute(...args)
    }), options)
  };
}

integrationTest("TASK-043: archive sees a newly committed reference after its authorization read", async t => {
  const f = await fixture(t, { status: "inactive" });
  let inserted = false;
  interceptTransactions(f, async (tx, sql, params) => {
    if (!inserted && sql.includes("FROM items WHERE id = ? FOR UPDATE")) { inserted = true; await f.stock(1); }
    return tx.query(sql, params);
  });
  const before = await f.snapshot();
  await assert.rejects(f.service.archiveItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", ["inventory_stock_balances"]));
  assert.deepEqual(await f.snapshot(), before);
});

integrationTest("TASK-043: raced FK failures map to public 409, including unknown fallback, with complete rollback", async t => {
  for (const [target, hideFallback] of [["item", false], ["sku", false], ["sku", true], ["uom", false], ["uom", true]]) {
    await t.test(`${target}: fallback hidden=${hideFallback}`, async child => {
      const f = await fixture(child);
      if (target === "uom") await f.salesLine("quotation", "CANCELLED");
      else await f.stock(0);
      let failed = false;
      interceptTransactions(f, async (tx, sql, params) => {
        if (sql.includes("information_schema.key_column_usage") && (!failed || hideFallback)) return [[]];
        return tx.query(sql, params);
      });
      const original = f.service.database.withTransaction;
      f.service.database.withTransaction = (work, options) => original(tx => work({ ...tx,
        execute: async (...args) => { try { return await tx.execute(...args); } catch (error) { failed = true; throw error; } }
      }), options);
      const before = await f.snapshot();
      const action = target === "item" ? f.service.deleteItem({ ...f.command, id: f.itemId })
        : target === "sku" ? f.service.deleteSku({ ...f.command, id: f.skuIds[0] })
          : f.update({ uoms: [{ id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true }] });
      await assert.rejects(action, referenced(target === "item" ? "ITEM_REFERENCED" : target === "sku" ? "SKU_REFERENCED" : "UOM_CHANGE_BLOCKED",
        [hideFallback ? "unknown" : target === "uom" ? "sales_quotation_lines" : "inventory_stock_balances"]));
      assert.equal(failed, true, "a real MySQL FK, not a fabricated error, must reject deletion");
      assert.deepEqual(await f.snapshot(), before);
    });
  }
});

integrationTest("TASK-043: consumer-held Item locks serialize factor changes until committed references can be checked", async t => {
  const f = await fixture(t, { status: "active" });
  const ready = Promise.withResolvers(), release = Promise.withResolvers(), attempting = Promise.withResolvers();
  const consumer = f.db.withTransaction(async tx => {
    assert.equal((await f.lookup.getInventoryProfileInTransaction(tx, f.skuIds[0])).usable, true);
    ready.resolve();
    await release.promise;
    await tx.execute(`INSERT INTO inventory_stock_balances (warehouse_id, bin_id, sku_id, stock_status, on_hand_quantity, created_at, updated_at)
      VALUES (?, ?, ?, 'AVAILABLE', 1, ?, ?)`, [f.warehouseId, f.binId, f.skuIds[0], f.now, f.now]);
  });
  t.after(() => release.resolve());
  await ready.promise;
  interceptTransactions(f, (tx, sql, params) => {
    if (sql.includes("SELECT * FROM item_skus WHERE id = ? FOR UPDATE")) attempting.resolve();
    return tx.query(sql, params);
  });
  const change = f.update({ uoms: [
    { id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true },
    { id: f.mappingIds[1], uomId: f.uomIds[1], toBaseFactor: 30, isBase: false }
  ] });
  const rejected = assert.rejects(change, referenced("UOM_CHANGE_BLOCKED", ["inventory_stock_balances"]));
  await attempting.promise;
  release.resolve();
  await consumer;
  await rejected;
  assert.equal((await f.snapshot()).uoms[1].to_base_factor, 24);
});

integrationTest("TASK-043: barcode-bound UOM removal is rejected with the actual dependency and full rollback", async t => {
  const f = await fixture(t);
  await f.insert(`INSERT INTO item_sku_barcodes (sku_id, sku_uom_id, barcode, normalized_barcode, barcode_type, is_primary, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'internal', 1, ?, ?)`, [f.skuIds[0], f.mappingIds[1], `REF-${f.suffix}`, `REF-${f.suffix}`, f.now, f.now]);
  const before = await f.snapshot();
  await assert.rejects(f.update({ uoms: [{ id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true }] }),
    referenced("UOM_CHANGE_BLOCKED", ["item_sku_barcodes"]));
  assert.deepEqual(await f.snapshot(), before);
});

integrationTest("TASK-043: single Item/SKU and bulk archive share live-stock guards and atomic audit rollback", async t => {
  const f = await fixture(t, { status: "inactive" });
  await f.stock(3, "QUARANTINED", f.skuIds[1]);
  const before = await f.snapshot();
  await assert.rejects(f.service.archiveItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", ["inventory_stock_balances"]));
  await assert.rejects(f.service.archiveSku({ ...f.command, id: f.skuIds[1] }), referenced("SKU_REFERENCED", ["inventory_stock_balances"]));
  await assert.rejects(f.service.bulkChangeStatus({ ...f.command, targetType: "sku", action: "archive", targets: f.skuIds.map(id => ({ id, version: 1 })) }), error => {
    assert.equal(error.publicCode, "BULK_STATUS_CHANGE_REJECTED");
    assert.equal(error.publicDetails.issues[0].code, "SKU_REFERENCED");
    return true;
  });
  assert.deepEqual(await f.snapshot(), before);
});

integrationTest("TASK-043: reserved quantity blocks archive but zero balance/control and retained lot history do not", async t => {
  const f = await fixture(t, { status: "inactive" });
  await f.stock(0);
  await f.insert("INSERT INTO inventory_stock_controls (warehouse_id, sku_id, reserved_quantity, created_at, updated_at) VALUES (?, ?, 2, ?, ?)", [f.warehouseId, f.skuIds[0], f.now, f.now]);
  await f.insert("INSERT INTO inventory_lots (sku_id, lot_number, normalized_lot_number, first_receipt_date, sku_code_snapshot, created_at) VALUES (?, 'HISTORY', 'history', '2026-10-09', 'Reference SKU', ?)", [f.skuIds[0], f.now]);
  await assert.rejects(f.service.archiveSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", ["inventory_stock_controls"]));
  await f.db.execute("UPDATE inventory_stock_controls SET reserved_quantity = 0 WHERE warehouse_id = ?", [f.warehouseId]);
  await f.service.archiveItem({ ...f.command, id: f.itemId });
  assert.ok((await f.snapshot()).skus.every(row => row.status === "archived"));
  const [[history]] = await f.db.query("SELECT COUNT(*) AS count FROM inventory_lots WHERE sku_id = ?", [f.skuIds[0]]);
  assert.equal(Number(history.count), 1);
});

integrationTest("TASK-043: real Draft/in-transit Transfer obligations block archive but completed history remains readable", async t => {
  const f = await fixture(t, { status: "inactive" });
  const destinationId = await f.insert("INSERT INTO inventory_warehouses (warehouse_code, normalized_code, warehouse_name, created_at, updated_at) VALUES (?, ?, 'Transfer destination', ?, ?)", [`DEST-${f.suffix}`, `dest-${f.suffix}`, f.now, f.now]);
  const operationId = await f.insert(`INSERT INTO inventory_operation_requests (command_type, source_module, source_document_type,
    source_document_id, source_event_id, request_hash, actor_label, created_at) VALUES ('TRANSFER_CREATE', 'inventory', 'transfer', ?, ?, ?, 'Reference test', ?)`,
  [f.suffix, f.suffix, "a".repeat(64), f.now]);
  const transferId = await f.insert(`INSERT INTO inventory_transfers (transfer_number, source_warehouse_id, destination_warehouse_id,
    status, create_operation_id, created_at, updated_at) VALUES (?, ?, ?, 'DRAFT', ?, ?, ?)`, [f.suffix, f.warehouseId, destinationId, operationId, f.now, f.now]);
  f.cleanup.push(async () => {
    await f.db.execute("DELETE FROM inventory_transfer_lines WHERE transfer_id = ?", [transferId]);
    await f.db.execute("DELETE FROM inventory_transfers WHERE id = ?", [transferId]);
    await f.db.execute("DELETE FROM inventory_operation_requests WHERE id = ?", [operationId]);
    await f.db.execute("DELETE FROM inventory_warehouses WHERE id = ?", [destinationId]);
  });
  await f.insert(`INSERT INTO inventory_transfer_lines (transfer_id, line_number, sku_id, source_bin_id, dispatch_stock_status,
    quantity, in_transit_quantity, sku_code_snapshot) VALUES (?, 1, ?, ?, 'AVAILABLE', 24, 0, 'Reference SKU')`, [transferId, f.skuIds[0], f.binId]);
  await assert.rejects(f.service.archiveSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", ["inventory_transfer_lines"]));
  await f.db.execute("UPDATE inventory_transfer_lines SET in_transit_quantity = quantity WHERE transfer_id = ?", [transferId]);
  await f.db.execute("UPDATE inventory_transfers SET status = 'IN_TRANSIT' WHERE id = ?", [transferId]);
  const before = await f.snapshot();
  await assert.rejects(f.service.archiveItem({ ...f.command, id: f.itemId }), referenced("ITEM_REFERENCED", ["inventory_transfer_lines"]));
  await assert.rejects(f.service.archiveSku({ ...f.command, id: f.skuIds[0] }), referenced("SKU_REFERENCED", ["inventory_transfer_lines"]));
  await assert.rejects(f.service.bulkChangeStatus({ ...f.command, targetType: "sku", action: "archive", targets: f.skuIds.map(id => ({ id, version: 1 })) }), error => {
    assert.equal(error.publicCode, "BULK_STATUS_CHANGE_REJECTED");
    assert.equal(error.publicDetails.issues[0].code, "SKU_REFERENCED");
    return true;
  });
  assert.deepEqual(await f.snapshot(), before);
  await f.db.execute("UPDATE inventory_transfer_lines SET in_transit_quantity = 0 WHERE transfer_id = ?", [transferId]);
  await f.db.execute("UPDATE inventory_transfers SET status = 'RECEIVED' WHERE id = ?", [transferId]);
  await f.service.archiveItem({ ...f.command, id: f.itemId });
  assert.ok((await f.snapshot()).skus.every(row => row.status === "archived"));
  const [[history]] = await f.db.query("SELECT quantity, sku_code_snapshot FROM inventory_transfer_lines WHERE transfer_id = ?", [transferId]);
  assert.equal(Number(history.quantity), 24);
  assert.equal(history.sku_code_snapshot, "Reference SKU");
});

integrationTest("TASK-043: Inventory profile and UOM resolution read current locked values after an earlier RR snapshot", async t => {
  const f = await fixture(t, { status: "active" });
  await f.db.withTransaction(async tx => {
    await tx.query("SELECT status FROM item_skus WHERE id = ?", [f.skuIds[0]]);
    await f.service.deactivateItem({ ...f.command, id: f.itemId });
    await f.service.archiveItem({ ...f.command, id: f.itemId, version: 2 });
    await f.update({ version: 3, uoms: [
      { id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true },
      { id: f.mappingIds[1], uomId: f.uomIds[1], toBaseFactor: 30, isBase: false }
    ] });
    const profile = await f.lookup.getInventoryProfileInTransaction(tx, f.skuIds[0]);
    assert.equal(profile.skuStatus, "archived");
    assert.equal(profile.usable, false);
    assert.equal((await f.lookup.resolveUomInTransaction(tx, f.skuIds[0], f.uomIds[1])).toBaseFactor, 30);
  });
});

integrationTest("FR-023 銷售查找及庫存收貨均不可使用草稿 SKU", async t => {
  const f = await fixture(t);
  const roleName = `item-ref-consumer-${f.suffix}`;
  const roleId = await f.insert("INSERT INTO roles (name, created_at) VALUES (?, ?)", [roleName, f.now]);
  const permissions = ["inventory.operation", "sales.mgmt", "sales.view"];
  f.cleanup.push(async () => {
    await f.db.execute("DELETE FROM user_roles WHERE role_id = ?", [roleId]);
    await f.db.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
    await f.db.execute("DELETE FROM roles WHERE id = ?", [roleId]);
  });
  await f.db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [f.command.actorId, roleId]);
  await f.db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name IN (?, ?, ?)",
    [roleId, ...permissions]);

  const options = { database: f.db, logger: f.app.services.require("logging").logger, time: f.app.services.require("time") };
  const sales = new SalesLookupService(options);
  const posting = new InventoryPostingService(options);
  const claims = { actorId: f.command.actorId, claimedRoles: [roleName], claimedPermissions: permissions };
  const skuCode = `REF-${f.suffix}-0`;
  const query = { claims, kind: "skus", input: { q: skuCode } };
  assert.deepEqual((await sales.list(query)).items, []);

  const command = inventoryCommandFixture({
    actor: { userId: claims.actorId, claimedRoles: claims.claimedRoles, claimedPermissions: permissions },
    authorization: { purpose: "receipt.post", requiredCallerPermission: "inventory.operation" },
    source: { documentId: f.suffix, eventId: randomUUID() },
    payload: { skuId: f.skuIds[0], quantity: 1, uomId: f.uomIds[0], warehouseId: f.warehouseId, binId: f.binId, stockStatus: "AVAILABLE" }
  });
  const before = await f.snapshot();
  await assert.rejects(f.db.withTransaction(tx => posting.postReceiptInTransaction(tx, command)),
    error => error.publicCode === "INVENTORY_INPUT_INVALID" && error.publicDetails?.field === "skuId");
  assert.deepEqual(await f.snapshot(), before);
  const [[balance]] = await f.db.query("SELECT COUNT(*) AS count FROM inventory_stock_balances WHERE warehouse_id = ?", [f.warehouseId]);
  assert.equal(Number(balance.count), 0);

  await f.db.execute("UPDATE items SET status = 'active' WHERE id = ?", [f.itemId]);
  await f.db.execute("UPDATE item_skus SET status = 'active' WHERE id = ?", [f.skuIds[0]]);
  assert.deepEqual((await sales.list(query)).items.map(row => row.skuId), [f.skuIds[0]]);

  await f.db.execute("UPDATE item_skus SET status = 'inactive' WHERE id = ?", [f.skuIds[0]]);
  const beforeInactiveReceipt = await f.snapshot();
  await assert.rejects(f.db.withTransaction(tx => posting.postReceiptInTransaction(tx, {
    ...command, source: { ...command.source, eventId: randomUUID() }
  })), error => error.publicCode === "INVENTORY_INPUT_INVALID" && error.publicDetails?.field === "skuId");
  assert.deepEqual(await f.snapshot(), beforeInactiveReceipt);
  const [[inactiveBalance]] = await f.db.query(
    "SELECT COUNT(*) AS count FROM inventory_stock_balances WHERE warehouse_id = ?", [f.warehouseId]
  );
  assert.equal(Number(inactiveBalance.count), 0);
});

integrationTest("TASK-043: the real Inventory receipt consumer posts the locked Item conversion and rolls back its caller transaction", async t => {
  const f = await fixture(t, { status: "active" });
  const posting = new InventoryPostingService({ database: f.db, logger: f.app.services.require("logging").logger,
    time: f.app.services.require("time"), authorize: async () => ({ username: "reference-test", permissions: ["inventory.operation"] }) });
  const command = inventoryCommandFixture({ actor: { userId: f.command.actorId, claimedRoles: [], claimedPermissions: ["inventory.operation"] },
    authorization: { purpose: "receipt.post", requiredCallerPermission: "inventory.operation" },
    source: { documentId: f.suffix, eventId: randomUUID() }, payload: { skuId: f.skuIds[0], quantity: 2,
      uomId: f.uomIds[1], warehouseId: f.warehouseId, binId: f.binId, stockStatus: "AVAILABLE" } });
  const rollback = new Error("intentional developer transaction rollback");
  await assert.rejects(f.db.withTransaction(async tx => {
    const result = await posting.postReceiptInTransaction(tx, command);
    assert.equal(result.baseQuantity, 48);
    assert.equal(result.balance.onHandQuantity, 48);
    throw rollback;
  }), error => error.cause === rollback);
  const [[balance]] = await f.db.query("SELECT COUNT(*) AS count FROM inventory_stock_balances WHERE warehouse_id = ?", [f.warehouseId]);
  assert.equal(Number(balance.count), 0);
});

integrationTest("TASK-043: Item-first factor update makes an earlier-snapshot Inventory consumer observe the committed conversion", async t => {
  const f = await fixture(t, { status: "active" });
  const updated = Promise.withResolvers(), release = Promise.withResolvers(), requesting = Promise.withResolvers();
  const record = f.service.auditLog.record.bind(f.service.auditLog);
  f.service.auditLog.record = async (...args) => { await record(...args); updated.resolve(); await release.promise; };
  t.after(() => release.resolve());
  await f.db.withTransaction(async tx => {
    await tx.query("SELECT to_base_factor FROM item_sku_uoms WHERE id = ?", [f.mappingIds[1]]);
    const change = f.update({ uoms: [
      { id: f.mappingIds[0], uomId: f.uomIds[0], toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: true },
      { id: f.mappingIds[1], uomId: f.uomIds[1], toBaseFactor: 30, isBase: false }
    ] });
    await updated.promise;
    const executor = { query: (sql, params) => {
      if (sql.includes("FROM item_skus s") && sql.includes("FOR SHARE")) requesting.resolve();
      return tx.query(sql, params);
    } };
    const conversion = f.lookup.resolveUomInTransaction(executor, f.skuIds[0], f.uomIds[1]);
    await requesting.promise;
    release.resolve();
    await change;
    assert.equal((await conversion).toBaseFactor, 30);
  });
});

integrationTest("FR-035 B: distinguish live transfers, reservations, orphaned and mapped outstanding allocations", async t => {
  const f = await fixture(t, { status: "active" });
  const order = await f.salesLine("order", "CONFIRMED");
  const balance = await f.stock(24);
  const before = await f.snapshot();
  // Keep all synthetic cross-module rows local to this test and roll them back together.
  const rollback = new Error("rollback preview fixture");
  await assert.rejects(f.db.withTransaction(async tx => {
    const insert = async (sql, args) => (await tx.execute(sql, args))[0].insertId;
    const role = `preview-${f.suffix}`;
    const roleId = await insert("INSERT INTO roles (name, created_at) VALUES (?, ?)", [role, f.now]);
    const permissions = ["item.mgmt", "inventory.view", "sales.view", "fulfillment.view"];
    await tx.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [f.command.actorId, roleId]);
    await tx.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name IN (?,?,?,?)", [roleId, ...permissions]);
    const service = new ItemAdminService({ database: tx, logger: f.service.logger, time: f.service.time });
    const preview = async () => (await service.previewDeactivation({
      actorId: f.command.actorId, claimedRoles: [role], claimedPermissions: permissions,
      targetType: "sku", targets: f.skuIds.map(id => ({ id, version: 1 }))
    })).skus;
    const [[line]] = await tx.query("SELECT id FROM sales_order_lines WHERE sales_order_id = ?", [order]);
    const event = randomUUID();
    const operation = (type, sourceLine, sourceEvent = event) => insert(
      `INSERT INTO inventory_operation_requests (command_type, source_module, source_document_type, source_document_id,
        source_line_id, source_event_id, request_hash, actor_label, created_at) VALUES (?, 'SALES', 'SALES_ORDER', ?, ?, ?, ?, 'Synthetic', ?)`,
      [type, String(order), sourceLine, sourceEvent, "a".repeat(64), f.now]);
    const root = await operation("SALES_BATCH_RESERVE", "");
    const child = await operation("SALES_LINE_RESERVE", String(line.id));
    const reservation = await insert(`INSERT INTO inventory_reservations (create_operation_id, warehouse_id, sku_id, original_quantity,
      outstanding_quantity, purpose, status, created_at, updated_at) VALUES (?, ?, ?, 24, 24, 'SALE', 'ACTIVE', ?, ?)`,
    [child, f.warehouseId, f.skuIds[0], f.now, f.now]);
    const none = { message: "查詢時點沒有命中" };
    assert.deepEqual((await preview())[0].salesOrders, none);
    const allocate = await operation("ALLOCATION_CREATE", String(line.id), randomUUID());
    const allocation = await insert(`INSERT INTO inventory_allocations (create_operation_id, reservation_id, stock_balance_id,
      allocated_quantity, outstanding_quantity, selection_strategy, status, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 'FIFO', 'ACTIVE', ?, ?)`,
    [allocate, reservation, balance, f.now, f.now]);
    assert.deepEqual((await preview())[0].salesOrders, { message: "無法核實，請交倉務或銷售核實" });
    await tx.execute(`INSERT INTO sales_order_line_reservations (sales_order_line_id, inventory_reservation_id, inventory_operation_id,
      source_event_id, original_base_quantity, outstanding_base_quantity, status, inventory_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, 24, 24, 'ACTIVE', 1, ?, ?)`, [line.id, reservation, root, event, f.now, f.now]);
    const mapped = { numbers: [`REF-${f.suffix}`] };
    assert.deepEqual((await preview())[0].salesOrders, mapped);
    await tx.execute("UPDATE sales_orders SET status = 'PARTIALLY_FULFILLED' WHERE id = ?", [order]);
    assert.deepEqual((await preview())[0].salesOrders, mapped);
    // Keep the allocation outstanding to isolate the order status filter.
    await tx.execute("UPDATE sales_orders SET status = 'COMPLETED' WHERE id = ?", [order]);
    assert.deepEqual((await preview())[0].salesOrders, none);
    await tx.execute("UPDATE sales_orders SET status = 'PARTIALLY_FULFILLED' WHERE id = ?", [order]);
    await tx.execute("UPDATE inventory_allocations SET released_quantity = 1, outstanding_quantity = 0, status = 'RELEASED' WHERE id = ?", [allocation]);
    assert.deepEqual((await preview())[0].salesOrders, none);

    const dest = await insert("INSERT INTO inventory_warehouses (warehouse_code, normalized_code, warehouse_name, created_at, updated_at) VALUES (?, ?, 'Destination', ?, ?)",
      [`DEST-${f.suffix}`, `dest-${f.suffix}`, f.now, f.now]);
    const create = await insert(`INSERT INTO inventory_operation_requests (command_type, source_module, source_document_type,
      source_document_id, source_event_id, request_hash, actor_label, created_at) VALUES ('TRANSFER_CREATE', 'inventory', 'transfer', ?, ?, ?, 'Synthetic', ?)`,
    [f.suffix, randomUUID(), "b".repeat(64), f.now]);
    const transfer = await insert(`INSERT INTO inventory_transfers (transfer_number, source_warehouse_id, destination_warehouse_id,
      status, create_operation_id, created_at, updated_at) VALUES (?, ?, ?, 'DRAFT', ?, ?, ?)`, [f.suffix, f.warehouseId, dest, create, f.now, f.now]);
    for (const number of [1, 2]) {
      await tx.execute(`INSERT INTO inventory_transfer_lines (transfer_id, line_number, sku_id, source_bin_id, dispatch_stock_status,
        quantity, in_transit_quantity, sku_code_snapshot) VALUES (?, ?, ?, ?, 'AVAILABLE', 1, 0, 'Reference SKU')`, [transfer, number, f.skuIds[1], f.binId]);
    }
    assert.deepEqual((await preview())[1].transfers, none);
    await tx.execute("UPDATE inventory_transfers SET status = 'IN_TRANSIT' WHERE id = ?", [transfer]);
    await tx.execute("UPDATE inventory_transfer_lines SET in_transit_quantity = 1 WHERE transfer_id = ?", [transfer]);
    const rows = await preview();
    assert.deepEqual(rows[0].transfers, none);
    assert.deepEqual(rows[1].transfers, { numbers: [f.suffix] });
    await tx.execute("UPDATE inventory_transfer_lines SET in_transit_quantity = 0 WHERE transfer_id = ?", [transfer]);
    assert.deepEqual((await preview())[1].transfers, none);
    throw rollback;
  }), error => error.cause === rollback);
  assert.deepEqual(await f.snapshot(), before);
});
