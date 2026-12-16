/**
 * 下游模組（採購／銷售／庫存）唯一應該依賴嘅唯讀 SKU 查找入口。設計說明見
 * docs/items_management/design_spec.md §8.3。
 *
 * 呢個 service 唔讀 HTTP claims，亦都唔自行授權——呼叫端（採購／庫存／銷售
 * Handler）自己用返自己嘅 permission 做完授權先嚟呼叫呢度，等 Item 模組唔使
 * 認識所有下游角色（同一個理由，`item.view`／`item.mgmt` 兩個 permission 喺
 * 呢個 service 完全用唔著）。
 *
 * 業務模組，不進 service container，依賴由呼叫端傳入——同 ItemAdminService／
 * ItemCatalogService 一致。
 */
import {
  barcodeLookupInconsistent,
  skuNotFound,
  skuNotUsable,
  uomConversionInvalid
} from "./itemErrors.js";
import { INTERNAL_BARCODE_MAX_LENGTH, ITEM_LOOKUP_PURPOSES, ITEM_PRICE_CURRENCY, ITEM_PRICE_TAX_BASIS } from "./itemConstants.js";
import { normalizeBarcodeForLookup } from "./barcodeValidation.js";

const SKU_JOIN_ITEM_SELECT = `
  SELECT s.id, s.sku_code, s.sku_name, s.status AS sku_status, s.purchasable, s.sellable, s.inventory_tracked,
         s.tracking_policy, s.shelf_life_days, s.min_receipt_life_days, s.min_sale_life_days,
         s.effective_from, s.effective_to,
         i.id AS item_id, i.name AS item_name, i.product_type, i.status AS item_status
    FROM item_skus s
    JOIN items i ON i.id = s.item_id`;

const SALES_SKU_SELECT = SKU_JOIN_ITEM_SELECT.replace("SELECT s.id,", "SELECT s.version AS sku_version, i.version AS item_version, s.suggested_price_amount, s.id,");

function positiveId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("Sales lookup IDs must be positive safe integers");
  return value;
}

function saleIds(values) {
  if (!Array.isArray(values)) throw new TypeError("Sales lookup IDs must be an array");
  const ids = new Set();
  for (const value of values) {
    ids.add(positiveId(value));
    if (ids.size > 100) throw new TypeError("Sales lookup supports at most 100 unique requests");
  }
  return [...ids].sort((a, b) => a - b);
}

function placeholders(ids) { return ids.map(() => "?").join(","); }

function saleUomProjection(row) {
  const factor = Number(row.to_base_factor);
  if (!Number.isSafeInteger(factor) || factor < 1 || factor > 1_000_000 || (row.is_base && factor !== 1)) {
    throw uomConversionInvalid("Sales UOM factor must be an integer from 1 to 1000000; Base UOM factor must be 1");
  }
  return Object.freeze({
    skuUomId: Number(row.id), uomId: Number(row.uom_id), uomCode: row.uom_code, uomName: row.uom_name,
    status: row.uom_status, uomVersion: Number(row.uom_version), mappingVersion: Number(row.version),
    toBaseFactor: factor, isBase: Boolean(row.is_base),
    isDefaultPurchase: Boolean(row.is_default_purchase), isDefaultSale: Boolean(row.is_default_sale)
  });
}

export class ItemLookupService {
  constructor({ database, logger, time } = {}) {
    if (!database) {
      throw new TypeError("ItemLookupService requires a database");
    }
    if (!logger) {
      throw new TypeError("ItemLookupService requires a logger");
    }
    if (!time) {
      throw new TypeError("ItemLookupService requires a time service");
    }
    this.database = database;
    this.logger = logger;
    this.time = time;
  }

  /** 按 SKU id 查一粒；搵唔到就回 `null`（唔拋錯——「搵唔到」對呼叫端係合法
   * 結果，唔係 exceptional path；要拋錯用 `assertUsable()`）。 */
  async findById(skuId, options = {}) {
    const [rows] = await this.database.query(`${SKU_JOIN_ITEM_SELECT} WHERE s.id = ?`, [skuId]);
    return this.#toProjectionOrNull(rows[0], options);
  }

  async findByCode(skuCode, options = {}) {
    const [rows] = await this.database.query(`${SKU_JOIN_ITEM_SELECT} WHERE s.sku_code = ?`, [skuCode]);
    return this.#toProjectionOrNull(rows[0], options);
  }

  /** `normalized_barcode` 有 UNIQUE key，正常唔會撞到一個以上嘅 SKU——撞到
   * 即係資料事故，記 error 之後拋出嚟，唔可以任揀一筆當結果。 */
  async findByBarcode(barcode, options = {}) {
    const normalized = normalizeBarcodeForLookup(barcode);
    const [rows] = await this.database.query(
      `${SKU_JOIN_ITEM_SELECT} JOIN item_sku_barcodes b ON b.sku_id = s.id WHERE b.normalized_barcode = ?`,
      [normalized]
    );

    if (rows.length > 1) {
      const skuIds = [...new Set(rows.map((row) => row.id))];
      void this.logger.error("item.barcode_lookup_inconsistent", "A barcode matched more than one SKU", {
        barcode: normalized,
        skuIds
      });
      throw barcodeLookupInconsistent(normalized);
    }

    return this.#toProjectionOrNull(rows[0], options);
  }

  // Receiving uses the caller's snapshot. This read never authorizes posting.
  async findReceiptUomByBarcode(tx, barcode) {
    if (typeof barcode !== "string" || !barcode.trim() || barcode.length > INTERNAL_BARCODE_MAX_LENGTH) {
      throw new TypeError("Receipt barcode must be a non-empty string of at most 190 characters");
    }
    const normalized = normalizeBarcodeForLookup(barcode);
    // Keep the indexed lookup, then require exact bytes even under a case-insensitive collation.
    const [rows] = await tx.query(
      `SELECT b.id AS barcode_id, b.sku_id, su.id AS sku_uom_id, su.uom_id, su.to_base_factor, su.is_base,
              u.code AS uom_code, u.status AS uom_status, base.uom_id AS base_uom_id, base.to_base_factor AS base_factor
         FROM item_sku_barcodes b
         LEFT JOIN item_sku_uoms su ON su.id = b.sku_uom_id AND su.sku_id = b.sku_id
         LEFT JOIN item_uoms u ON u.id = su.uom_id
         LEFT JOIN item_sku_uoms base ON base.sku_id = b.sku_id AND base.is_base = 1
        WHERE b.normalized_barcode = ? AND CAST(b.normalized_barcode AS BINARY) = CAST(? AS BINARY)`,
      [normalized, normalized]
    );
    if (!rows.length) return null;
    const [row] = rows;
    if (rows.some(match => match.barcode_id !== row.barcode_id)) {
      void this.logger.error("item.barcode_lookup_inconsistent", "A barcode matched more than one registration", {
        barcode: normalized, skuIds: [...new Set(rows.map(match => match.sku_id))]
      });
      throw barcodeLookupInconsistent(normalized);
    }
    const skuId = Number(row.sku_id);
    const skuUomId = Number(row.sku_uom_id);
    const uomId = Number(row.uom_id);
    const baseUomId = Number(row.base_uom_id);
    const toBaseFactor = Number(row.to_base_factor);
    const isBase = Boolean(row.is_base);
    if (rows.length !== 1 || !row.uom_code || !row.uom_status ||
        ![skuId, skuUomId, uomId, baseUomId, toBaseFactor].every(id => Number.isSafeInteger(id) && id > 0) ||
        toBaseFactor > 1_000_000 || Number(row.base_factor) !== 1 ||
        isBase !== (uomId === baseUomId) || (isBase && toBaseFactor !== 1)) {
      throw uomConversionInvalid("Receipt barcode requires a valid SKU UOM and exactly one Base UOM with factor 1");
    }
    return { skuId, skuUomId, uomId, uomCode: row.uom_code, baseUomId, toBaseFactor, status: row.uom_status, isBase };
  }

  /** 100 個 id 都係固定兩條 query（呢度＋佢自己嘅 UOM query），唔逐個 id
   * 查——回 `Map<skuId, projection>`，搵唔到嘅 id 唔會出現喺個 map 度。 */
  async findManyByIds(skuIds, options = {}) {
    const uniqueIds = [...new Set(skuIds)];
    if (uniqueIds.length === 0) {
      return new Map();
    }

    const placeholders = uniqueIds.map(() => "?").join(",");
    const [rows] = await this.database.query(`${SKU_JOIN_ITEM_SELECT} WHERE s.id IN (${placeholders})`, uniqueIds);

    const uomRowsBySkuId = await this.#loadUomRows(rows.map((row) => row.id));
    const result = new Map();
    for (const row of rows) {
      result.set(Number(row.id), this.#toProjection(row, uomRowsBySkuId.get(Number(row.id)) ?? [], options));
    }
    return result;
  }

  // Current facts only: receiving authorization and locked revalidation belong to the caller.
  async findManyForCommittedReceipt(skuIds, { atMs } = {}) {
    const nowMs = atMs === undefined ? this.time.nowMs() : atMs;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("atMs must be a non-negative safe integer");
    if (!Array.isArray(skuIds)) throw new TypeError("Committed receipt IDs must be an array");
    const unique = new Set();
    for (const id of skuIds) {
      if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("Committed receipt IDs must be positive safe integers");
      unique.add(id);
      if (unique.size > 100) throw new TypeError("Committed receipt supports at most 100 unique requests");
    }
    const ids = [...unique].sort((a, b) => a - b);
    if (!ids.length) return new Map();
    const [rows] = await this.database.query(`${SKU_JOIN_ITEM_SELECT} WHERE s.id IN (${placeholders(ids)}) ORDER BY s.id`, ids);
    const byId = new Map(rows.map(row => [Number(row.id), row]));
    for (const id of ids) if (!byId.has(id)) throw skuNotFound(id);
    for (const id of ids) if (byId.get(id).tracking_policy === "serial") throw skuNotUsable(id, "committed_receipt", ["SERIAL_NOT_SUPPORTED"]);
    const uoms = await this.#loadUomRows(ids);
    return new Map(ids.map(id => {
      const projection = this.#toProjection(byId.get(id), (uoms.get(id) ?? []).sort((a, b) => Number(a.id) - Number(b.id)), { purpose: "purchase", atMs: nowMs });
      const warnings = [];
      if (projection.itemStatus !== "active" || projection.skuStatus !== "active") warnings.push("STATUS_NOT_ACTIVE");
      if (!projection.purchasable) warnings.push("NOT_PURCHASABLE");
      if (!projection.inventoryTracked) warnings.push("NOT_INVENTORY_TRACKED");
      if ((projection.effectiveFrom !== null && nowMs < projection.effectiveFrom) ||
          (projection.effectiveTo !== null && nowMs > projection.effectiveTo)) warnings.push("OUTSIDE_EFFECTIVE_RANGE");
      delete projection.usable;
      delete projection.reasons;
      return [id, { ...projection, warnings }];
    }));
  }

  async searchForPurchase({ q = "", page = 1, pageSize = 20 } = {}) {
    if (typeof q !== "string" || [...q].length > 190 || /[\p{Cc}]/u.test(q) ||
        !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        !Number.isSafeInteger((page - 1) * pageSize)) throw new TypeError("Purchase search query is invalid");
    const nowMs = this.time.nowMs();
    const params = [nowMs, nowMs];
    const conditions = ["i.status='active'", "s.status='active'", "s.purchasable=1",
      "(s.effective_from IS NULL OR s.effective_from<=?)", "(s.effective_to IS NULL OR s.effective_to>=?)",
      "EXISTS (SELECT 1 FROM item_sku_uoms su JOIN item_uoms u ON u.id=su.uom_id WHERE su.sku_id=s.id AND u.status='active')"];
    if (q.trim()) {
      const prefix = q.trim().replace(/[!%_]/gu, match => "!" + match) + "%";
      conditions.push("(s.sku_code LIKE ? ESCAPE '!' OR s.sku_name LIKE ? ESCAPE '!' OR i.name LIKE ? ESCAPE '!')");
      params.push(prefix, prefix, prefix);
    }
    const where = "WHERE " + conditions.join(" AND ");
    const [[count]] = await this.database.query("SELECT COUNT(*) AS total FROM item_skus s JOIN items i ON i.id=s.item_id " + where, params);
    const [rows] = await this.database.query(SKU_JOIN_ITEM_SELECT + " " + where + " ORDER BY s.sku_code,s.id LIMIT ? OFFSET ?",
      [...params, pageSize, (page - 1) * pageSize]);
    const uoms = await this.#loadUomRows(rows.map(row => Number(row.id)));
    const items = rows.map(row => {
      const sku = this.#toProjection(row, uoms.get(Number(row.id)) ?? [], { purpose: "purchase", atMs: nowMs });
      if (!sku.usable) throw skuNotUsable(sku.skuId, "purchase", sku.reasons);
      return sku;
    });
    return { items, total: Number(count.total), page, pageSize };
  }

  async searchForSale({ q = "", barcode, page = 1, pageSize = 20, atMs } = {}) {
    const nowMs = this.#saleTime(atMs);
    if (typeof q !== "string" || [...q].length > 190 || /[\p{Cc}]/u.test(q) ||
        (barcode !== undefined && (typeof barcode !== "string" || [...barcode].length > 190 || /[\p{Cc}]/u.test(barcode))) ||
        !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        !Number.isSafeInteger((page - 1) * pageSize)) throw new TypeError("Sales search query is invalid");
    const params = [nowMs, nowMs];
    const conditions = ["i.status='active'", "s.status='active'", "s.sellable=1", "s.tracking_policy <> 'serial'",
      "(s.effective_from IS NULL OR s.effective_from<=?)", "(s.effective_to IS NULL OR s.effective_to>=?)",
      "EXISTS (SELECT 1 FROM item_sku_uoms su JOIN item_uoms u ON u.id=su.uom_id WHERE su.sku_id=s.id AND u.status='active')"];
    if (q.trim()) {
      const prefix = `${q.trim().replace(/[!%_]/gu, match => `!${match}`)}%`;
      conditions.push("(s.sku_code LIKE ? ESCAPE '!' OR s.sku_name LIKE ? ESCAPE '!' OR i.name LIKE ? ESCAPE '!')"); params.push(prefix, prefix, prefix);
    }
    if (barcode !== undefined) {
      conditions.push("EXISTS (SELECT 1 FROM item_sku_barcodes b WHERE b.sku_id=s.id AND b.normalized_barcode=?)"); params.push(normalizeBarcodeForLookup(barcode));
    }
    const where = `WHERE ${conditions.join(" AND ")}`;
    const [[count]] = await this.database.query(`SELECT COUNT(*) AS total FROM item_skus s JOIN items i ON i.id=s.item_id ${where}`, params);
    const [rows] = await this.database.query(`${SALES_SKU_SELECT} ${where} ORDER BY s.sku_code,s.id LIMIT ? OFFSET ?`, [...params, pageSize, (page - 1) * pageSize]);
    const uoms = await this.#loadUomRows(rows.map(row => Number(row.id)));
    const items = rows.map(row => {
      const sku = this.#saleProjection(row, uoms.get(Number(row.id)) ?? [], nowMs);
      if (!sku.usable) throw skuNotUsable(sku.skuId, "new_sale", sku.reasons);
      return sku;
    });
    return { items, total: Number(count.total), page, pageSize };
  }

  async findManyForSale(skuIds, { atMs, purpose = "new_sale" } = {}) {
    if (purpose !== "new_sale") throw new TypeError("Sales lookup purpose must be new_sale");
    const nowMs = this.#saleTime(atMs);
    const ids = saleIds(skuIds);
    if (!ids.length) return new Map();
    const [rows] = await this.database.query(`${SALES_SKU_SELECT} WHERE s.id IN (${placeholders(ids)}) ORDER BY s.id`, ids);
    const uoms = await this.#loadUomRows(rows.map(row => Number(row.id)));
    return new Map(rows.map(row => [Number(row.id), this.#saleProjection(row, uoms.get(Number(row.id)) ?? [], nowMs)]));
  }

  async findSaleUom(skuId, skuUomId, { atMs } = {}) {
    positiveId(skuUomId);
    const sku = (await this.findManyForSale([skuId], { atMs })).get(skuId);
    if (!sku?.usable) return null;
    return sku.uoms.find(uom => uom.skuUomId === skuUomId && uom.status === "active") ?? null;
  }

  async resolveSaleCodesInTransaction(transaction, requests, { atMs } = {}) {
    this.#assertExecutor(transaction);
    const nowMs = this.#saleTime(atMs);
    if (!Array.isArray(requests)) throw new TypeError("Sale code requests must be an array");
    const unique = new Map();
    for (const request of requests) {
      for (const [field, max] of [["skuCode", 190], ["salesUomCode", 100]]) {
        const value = request?.[field];
        if (typeof value !== "string" || !value.trim() || [...value].length > max || /[\p{Cc}\p{Cf}]/u.test(value)) throw new TypeError("Invalid Sale code request");
      }
      unique.set(JSON.stringify([request.skuCode, request.salesUomCode]), { skuCode: request.skuCode, salesUomCode: request.salesUomCode });
      if (unique.size > 100) throw new TypeError("Sale code lookup supports at most100 unique pairs");
    }
    const wanted = [...unique.values()];
    if (!wanted.length) return Object.freeze([]);
    // Resolve request identity with the owner columns' actual collation, never JavaScript case folding.
    const select = SALES_SKU_SELECT.replace("SELECT s.version", `SELECT ? AS request_index,su.id AS mapping_id,su.version AS mapping_version,
      su.uom_id,u.code AS uom_code,u.name AS uom_name,u.status AS uom_status,u.version AS uom_version,
      su.to_base_factor,su.is_base,su.is_default_purchase,su.is_default_sale,s.version`);
    const statement = select + ` LEFT JOIN item_sku_uoms su ON su.sku_id=s.id AND su.uom_id=(SELECT id FROM item_uoms WHERE code=?)
      LEFT JOIN item_uoms u ON u.id=su.uom_id WHERE s.sku_code=?`;
    const [rows] = await transaction.query(wanted.map(() => statement).join(" UNION ALL "), wanted.flatMap((request, index) => [index, request.salesUomCode, request.skuCode]));
    const byIndex = new Map(rows.map(row => [Number(row.request_index), row]));
    return Object.freeze(wanted.map((request, index) => {
      const row = byIndex.get(index);
      if (!row) return Object.freeze({ ...request, sku: null, salesUom: null });
      const mapping = row.mapping_id === null ? [] : [{ ...row, id: row.mapping_id, version: row.mapping_version }];
      try {
        const sku = this.#saleProjection(row, mapping, nowMs);
        return Object.freeze({ ...request, sku, salesUom: sku.uoms[0] ?? null });
      } catch (error) {
        if (error.code !== "UOM_CONVERSION_INVALID") throw error;
        return Object.freeze({ ...request, sku: null, salesUom: null, errorCode: "SKU_UOM_INVALID" });
      }
    }));
  }

  async getSalesSnapshotsInTransaction(transaction, requests, { atMs } = {}) {
    this.#assertExecutor(transaction);
    const nowMs = this.#saleTime(atMs);
    if (!Array.isArray(requests)) throw new TypeError("Sales snapshot requests must be an array");
    const unique = new Map();
    for (const request of requests) {
      const skuId = positiveId(request?.skuId), skuUomId = positiveId(request?.skuUomId);
      unique.set(`${skuId}:${skuUomId}`, { skuId, skuUomId });
      if (unique.size > 100) throw new TypeError("Sales lookup supports at most 100 unique requests");
    }
    const wanted = [...unique.values()].sort((a, b) => a.skuId - b.skuId || a.skuUomId - b.skuUomId);
    if (!wanted.length) return Object.freeze([]);
    const skuIds = saleIds(wanted.map(request => request.skuId));
    const { items, skus, mappings } = await this.#lockSkuProfiles(transaction, skuIds);
    const byItem = new Map(items.map(row => [Number(row.id), row]));
    const projections = new Map();
    for (const sku of skus) {
      const item = byItem.get(Number(sku.item_id));
      if (!item) throw skuNotFound(Number(sku.id));
      const projection = this.#saleProjection({ ...sku, item_id: item.id, item_name: item.name, item_status: item.status,
        product_type: item.product_type, item_version: item.version },
      mappings.filter(row => Number(row.sku_id) === Number(sku.id)), nowMs);
      if (!projection.usable) throw skuNotUsable(projection.skuId, "new_sale", projection.reasons);
      projections.set(projection.skuId, projection);
    }
    return Object.freeze(wanted.map(({ skuId, skuUomId }) => {
      const sku = projections.get(skuId);
      if (!sku) throw skuNotFound(skuId);
      const salesUom = sku.uoms.find(uom => uom.skuUomId === skuUomId);
      if (!salesUom || salesUom.status !== "active") throw uomConversionInvalid("Sales UOM is missing, inactive or belongs to another SKU");
      return Object.freeze({ ...sku, salesUom });
    }));
  }

  async #lockSkuProfiles(transaction, skuIds) {
    // Discover first; every returned value below comes from current locked reads.
    const [discovered] = await transaction.query(
      `SELECT s.id AS sku_id, s.item_id, su.id, su.uom_id
         FROM item_skus s LEFT JOIN item_sku_uoms su ON su.sku_id = s.id
        WHERE s.id IN (${placeholders(skuIds)}) ORDER BY s.id, su.id`, skuIds
    );
    if (!discovered.length) return { items: [], skus: [], mappings: [] };
    for (const id of skuIds) if (!discovered.some(row => Number(row.sku_id) === id)) throw skuNotFound(id);
    const itemIds = [...new Set(discovered.map(row => Number(row.item_id)))].sort((a, b) => a - b);
    const uomIds = [...new Set(discovered.filter(row => row.id !== null).map(row => Number(row.uom_id)))].sort((a, b) => a - b);
    if (!uomIds.length) throw uomConversionInvalid("Sales SKU has no UOM associations");
    const [uoms] = await transaction.query(
      `SELECT id, code, name, status, version FROM item_uoms WHERE id IN (${placeholders(uomIds)}) ORDER BY id FOR SHARE`, uomIds
    );
    const [items] = await transaction.query(
      `SELECT id, name, product_type, status, version FROM items WHERE id IN (${placeholders(itemIds)}) ORDER BY id FOR SHARE`, itemIds
    );
    const [skus] = await transaction.query(
      `SELECT s.*, s.status AS sku_status, s.version AS sku_version FROM item_skus s
        WHERE s.id IN (${placeholders(skuIds)}) ORDER BY s.id FOR SHARE`, skuIds
    );
    const [mappings] = await transaction.query(
      `SELECT * FROM item_sku_uoms WHERE sku_id IN (${placeholders(skuIds)}) ORDER BY id FOR SHARE`, skuIds
    );
    const byUom = new Map(uoms.map(row => [Number(row.id), row]));
    const bySku = new Map(skus.map(row => [Number(row.id), row]));
    const original = new Map(discovered.filter(row => row.id !== null).map(row => [Number(row.id), row]));
    if (mappings.length !== original.size) throw uomConversionInvalid("SKU UOM associations changed; retry the transaction");
    const byMapping = new Map();
    for (const mapping of mappings) {
      const before = original.get(Number(mapping.id));
      const sku = bySku.get(Number(mapping.sku_id));
      const uom = byUom.get(Number(mapping.uom_id));
      if (!before || !sku || !uom || Number(before.sku_id) !== Number(mapping.sku_id) ||
          Number(before.uom_id) !== Number(mapping.uom_id) || Number(before.item_id) !== Number(sku.item_id)) {
        throw uomConversionInvalid("SKU UOM associations changed; retry the transaction");
      }
      byMapping.set(Number(mapping.id), { ...mapping, uom_code: uom.code, uom_name: uom.name, uom_status: uom.status, uom_version: uom.version });
    }
    return { items, skus, mappings: [...byMapping.values()] };
  }

  async getSalesInventoryProfilesInTransaction(transaction, skuIds, { atMs } = {}) {
    this.#assertExecutor(transaction);
    const nowMs = this.#saleTime(atMs);
    const ids = saleIds(skuIds);
    if (!ids.length) return new Map();
    const [bases] = await transaction.query(
      `SELECT sku_id, id FROM item_sku_uoms WHERE sku_id IN (${placeholders(ids)}) AND is_base = 1 ORDER BY sku_id`, ids
    );
    if (bases.length !== ids.length || new Set(bases.map(row => Number(row.sku_id))).size !== ids.length) {
      throw uomConversionInvalid("Every Sales SKU requires exactly one Base UOM");
    }
    const snapshots = await this.getSalesSnapshotsInTransaction(transaction,
      bases.map(row => ({ skuId: Number(row.sku_id), skuUomId: Number(row.id) })), { atMs: nowMs });
    for (const snapshot of snapshots) {
      const currentBases = snapshot.uoms.filter(uom => uom.isBase);
      if (currentBases.length !== 1 || currentBases[0].skuUomId !== snapshot.salesUom.skuUomId ||
          snapshot.salesUom.toBaseFactor !== 1) throw uomConversionInvalid("Base UOM changed; retry the transaction");
    }
    return new Map(snapshots.map(snapshot => [snapshot.skuId, snapshot]));
  }

  /** 搵唔到就拋 `SKU_NOT_FOUND`；搵到但唔啱呢個 purpose 就拋 `SKU_NOT_
   * USABLE`（帶埋 `reasons`）；兩種都啱先返個 projection。 */
  async assertUsable(skuId, options = {}) {
    const projection = await this.findById(skuId, options);
    if (!projection) {
      throw skuNotFound(skuId);
    }
    if (!projection.usable) {
      throw skuNotUsable(skuId, options.purpose, projection.reasons);
    }
    return projection;
  }

  async getFulfillmentInventoryProfilesInTransaction(transaction, skuIds, { atMs } = {}) {
    this.#assertExecutor(transaction);
    const nowMs = this.#saleTime(atMs);
    if (!Array.isArray(skuIds)) throw new TypeError("Fulfillment SKU IDs must be an array");
    const ids = saleIds(skuIds.map(value => {
      if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) throw new TypeError("Fulfillment SKU IDs must be decimal strings");
      return positiveId(Number(value));
    }));
    if (!ids.length) return Object.freeze([]);
    const { items, skus, mappings } = await this.#lockSkuProfiles(transaction, ids);
    return Object.freeze(ids.map(id => {
      const sku = skus.find(row => Number(row.id) === id);
      const item = items.find(row => Number(row.id) === Number(sku?.item_id));
      if (!sku || !item) throw skuNotFound(id);
      const ownMappings = mappings.filter(row => Number(row.sku_id) === id);
      const projection = this.#toProjection({ ...sku, item_name: item.name, item_status: item.status,
        product_type: item.product_type }, ownMappings, { purpose: "inventory", atMs: nowMs });
      const bases = ownMappings.filter(row => row.is_base);
      if (bases.length !== 1 || Number(bases[0].to_base_factor) !== 1 || bases[0].uom_status !== "active") {
        throw uomConversionInvalid("Fulfillment inventory profile requires one active Base UOM with factor 1");
      }
      return Object.freeze({ skuId: String(id), skuVersion: positiveId(Number(sku.sku_version)),
        itemId: String(positiveId(Number(item.id))), itemVersion: positiveId(Number(item.version)),
        skuCode: projection.skuCode, skuName: projection.skuName, skuStatus: projection.skuStatus,
        itemStatus: projection.itemStatus, inventoryTracked: projection.inventoryTracked,
        trackingPolicy: projection.trackingPolicy, minimumSaleLifeDays: projection.minimumSaleLifeDays ?? 0,
        baseUom: Object.freeze({ uomId: String(positiveId(Number(bases[0].uom_id))), uomCode: bases[0].uom_code,
          version: positiveId(Number(bases[0].uom_version)) }),
        usable: projection.usable, reasons: Object.freeze(projection.reasons) });
    }));
  }

  async getInventoryProfileInTransaction(transaction, skuId) {
    this.#assertExecutor(transaction);
    const { items, skus, mappings } = await this.#lockSkuProfiles(transaction, [skuId]);
    const sku = skus[0], item = items.find(row => Number(row.id) === Number(sku?.item_id));
    if (!sku || !item) return null;
    const projection = this.#toProjection(
      { ...sku, item_name: item.name, item_status: item.status, product_type: item.product_type },
      mappings,
      { purpose: "inventory" }
    );
    const baseUom = projection.uoms.find((uom) => uom.isBase);
    if (!baseUom || baseUom.toBaseFactor !== 1) {
      throw uomConversionInvalid("Inventory profile requires exactly one Base UOM with factor 1");
    }

    return {
      skuId: projection.skuId,
      skuCode: projection.skuCode,
      skuName: projection.skuName,
      skuStatus: projection.skuStatus,
      itemStatus: projection.itemStatus,
      inventoryTracked: projection.inventoryTracked,
      trackingPolicy: projection.trackingPolicy,
      shelfLifeDays: projection.shelfLifeDays,
      minimumReceiptLifeDays: projection.minimumReceiptLifeDays,
      minimumSaleLifeDays: projection.minimumSaleLifeDays,
      baseUom: { uomId: baseUom.uomId, uomCode: baseUom.uomCode },
      usable: projection.usable,
      reasons: projection.reasons
    };
  }

  async resolveUomInTransaction(transaction, skuId, uomId) {
    this.#assertExecutor(transaction);
    const { mappings } = await this.#lockSkuProfiles(transaction, [skuId]);
    const row = mappings.find(row => Number(row.uom_id) === Number(uomId) && row.uom_status === "active");
    if (!row) return null;

    const factor = Number(row.to_base_factor);
    const isBase = Boolean(row.is_base);
    if (!Number.isSafeInteger(factor) || factor < 1 || factor > 1_000_000 || (isBase && factor !== 1)) {
      throw uomConversionInvalid("Inventory UOM factor must be an integer from 1 to 1000000; Base UOM factor must be 1");
    }

    return {
      skuId: Number(row.sku_id),
      uomId: Number(row.uom_id),
      uomCode: row.uom_code,
      toBaseFactor: factor,
      isBase
    };
  }

  async #toProjectionOrNull(row, options) {
    if (!row) {
      return null;
    }
    const uomRowsBySkuId = await this.#loadUomRows([row.id]);
    return this.#toProjection(row, uomRowsBySkuId.get(Number(row.id)) ?? [], options);
  }

  async #loadUomRows(skuIds, executor = this.database) {
    const uniqueIds = [...new Set(skuIds)];
    const byId = new Map();
    if (uniqueIds.length === 0) {
      return byId;
    }

    const placeholders = uniqueIds.map(() => "?").join(",");
    const [rows] = await executor.query(
      `SELECT su.id, su.sku_id, su.uom_id, su.version, u.code AS uom_code,
              u.name AS uom_name, u.status AS uom_status, u.version AS uom_version, su.to_base_factor, su.is_base,
              su.is_default_purchase, su.is_default_sale
         FROM item_sku_uoms su
         JOIN item_uoms u ON u.id = su.uom_id
        WHERE su.sku_id IN (${placeholders})`,
      uniqueIds
    );

    for (const row of rows) {
      const skuId = Number(row.sku_id);
      if (!byId.has(skuId)) {
        byId.set(skuId, []);
      }
      byId.get(skuId).push(row);
    }
    return byId;
  }

  #assertExecutor(executor) {
    if (!executor || typeof executor.query !== "function") {
      throw new TypeError("ItemLookupService transaction executor must provide query()");
    }
  }

  #saleTime(atMs) {
    const nowMs = atMs ?? this.time.nowMs();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("atMs must be a non-negative safe integer");
    return nowMs;
  }

  #saleProjection(row, uomRows, atMs) {
    const projection = this.#toProjection(row, uomRows, { purpose: "sale", atMs });
    const reasons = projection.reasons.filter(reason => reason !== "STATUS_NOT_SELLABLE");
    if (row.item_status !== "active" || row.sku_status !== "active") reasons.push("STATUS_NOT_ACTIVE");
    if (row.tracking_policy === "serial") reasons.push("SERIAL_NOT_SUPPORTED");
    return Object.freeze({ ...projection, skuVersion: Number(row.sku_version), itemVersion: Number(row.item_version),
      suggestedPrice: row.suggested_price_amount === null ? null : Object.freeze({
        amount: String(row.suggested_price_amount), currency: ITEM_PRICE_CURRENCY, taxBasis: ITEM_PRICE_TAX_BASIS
      }), uoms: Object.freeze(uomRows.map(saleUomProjection)), usable: reasons.length === 0, reasons: Object.freeze(reasons) });
  }

  #toProjection(row, uomRows, { purpose, atMs, includeInactive = false } = {}) {
    const { usable, reasons } = this.#evaluateUsability(row, { purpose, atMs, includeInactive });

    return {
      skuId: Number(row.id),
      skuCode: row.sku_code,
      skuName: row.sku_name,
      skuStatus: row.sku_status,
      itemId: Number(row.item_id),
      itemName: row.item_name,
      productType: row.product_type,
      itemStatus: row.item_status,
      purchasable: Boolean(row.purchasable),
      sellable: Boolean(row.sellable),
      inventoryTracked: Boolean(row.inventory_tracked),
      trackingPolicy: row.tracking_policy,
      shelfLifeDays: row.shelf_life_days === null ? null : Number(row.shelf_life_days),
      minimumReceiptLifeDays: row.min_receipt_life_days === null ? null : Number(row.min_receipt_life_days),
      minimumSaleLifeDays: row.min_sale_life_days === null ? null : Number(row.min_sale_life_days),
      effectiveFrom: row.effective_from === null ? null : Number(row.effective_from),
      effectiveTo: row.effective_to === null ? null : Number(row.effective_to),
      uoms: uomRows.map((uom) => ({
        uomId: Number(uom.uom_id),
        uomCode: uom.uom_code,
        toBaseFactor: Number(uom.to_base_factor),
        isBase: Boolean(uom.is_base),
        isDefaultPurchase: Boolean(uom.is_default_purchase),
        isDefaultSale: Boolean(uom.is_default_sale),
        ...(purpose === "purchase" ? { skuUomId: Number(uom.id), uomName: uom.uom_name, status: uom.uom_status } : {})
      })),
      usable,
      reasons
    };
  }

  /** 三種 purpose 各自嘅可用性規則，見 design_spec §8.3 嘅表。冇帶 `purpose`
   * 就淨係睇「未封存」，等 `findById()` 呢類唔帶 purpose 嘅泛用查詢都有個
   * 合理嘅預設可用性判斷。 */
  #evaluateUsability(row, { purpose, atMs, includeInactive }) {
    const reasons = [];
    const now = atMs ?? this.time.nowMs();

    if (purpose !== undefined && !ITEM_LOOKUP_PURPOSES.includes(purpose)) {
      throw new TypeError(`Unknown ItemLookupService purpose: "${purpose}"`);
    }

    const withinEffectiveRange =
      (row.effective_from === null || now >= Number(row.effective_from)) &&
      (row.effective_to === null || now <= Number(row.effective_to));

    if (purpose === "purchase") {
      if (row.item_status !== "active" || row.sku_status !== "active") {
        reasons.push("STATUS_NOT_ACTIVE");
      }
      if (!row.purchasable) {
        reasons.push("NOT_PURCHASABLE");
      }
      if (!withinEffectiveRange) {
        reasons.push("OUTSIDE_EFFECTIVE_RANGE");
      }
    } else if (purpose === "sale") {
      const statusOk =
        (row.item_status === "active" && ["active", "discontinued"].includes(row.sku_status)) ||
        (row.item_status === "discontinued" && row.sku_status === "discontinued");
      if (!statusOk) {
        reasons.push("STATUS_NOT_SELLABLE");
      }
      if (!row.sellable) {
        reasons.push("NOT_SELLABLE");
      }
      if (!withinEffectiveRange) {
        reasons.push("OUTSIDE_EFFECTIVE_RANGE");
      }
    } else if (purpose === "inventory") {
      if (!row.inventory_tracked) {
        reasons.push("NOT_INVENTORY_TRACKED");
      }
      if (row.item_status === "archived" || row.sku_status === "archived") {
        reasons.push("ARCHIVED");
      } else if (!includeInactive && row.sku_status !== "active") {
        reasons.push("NOT_ACTIVE");
      }
    } else {
      if (row.item_status === "archived" || row.sku_status === "archived") {
        reasons.push("ARCHIVED");
      }
    }

    return { usable: reasons.length === 0, reasons };
  }
}
