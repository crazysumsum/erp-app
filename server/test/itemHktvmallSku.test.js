import assert from "node:assert/strict";
import test from "node:test";
import { ItemAdminService } from "../src/modules/item/ItemAdminService.js";

const input = {
  skuId: "H8888881_S_A002", storeCode: "H8888881", subOrderNumber: "TEST-001",
  categoryId: 7, uomId: 9, unitPrice: "12.3", nameZh: "測試商品", nameEn: "Test",
  brandZh: "合成品牌", brandEn: "Synthetic"
};

function service(work) {
  return new ItemAdminService({ database: { withTransaction: work }, logger: {}, time: { nowMs: () => 1000 } });
}

function existing(sku = {}, unit = {}) {
  return {
    async query(sql, args) {
      if (sql.includes("WHERE sku_code = ?")) {
        assert.deepEqual(args, [input.skuId]);
        return [[{ id: 12 }]];
      }
      if (sql.includes("FROM item_skus s")) return [[{
        id: 12, sku_code: input.skuId, sku_status: "active", item_status: "active", sellable: 1,
        effective_from: null, effective_to: null, tracking_policy: "none", ...sku
      }]];
      assert.match(sql, /FROM item_sku_uoms/);
      return [[{ sku_id: 12, uom_code: "EA", is_base: 1, to_base_factor: 1, uom_status: "active", ...unit }]];
    }
  };
}

test("HKTVmall uses the existing sale SKU and its base unit without reapplying creation defaults", async () => {
  const admin = service(work => work(existing()));
  assert.deepEqual(await admin.ensureHktvmallSku({ skuId: input.skuId, unitPrice: "0" }),
    { skuId: 12, skuCode: input.skuId, salesUomCode: "EA", created: false });
});

test("HKTVmall never reactivates an existing SKU or substitutes a non-base unit", async () => {
  for (const [sku, unit] of [
    [{ sku_status: "draft" }], [{ sku_status: "inactive" }], [{ sku_status: "discontinued" }],
    [{ item_status: "inactive" }], [{ sellable: 0 }], [{ effective_to: 999 }], [{ effective_from: 1001 }],
    [{ tracking_policy: "serial" }], [{}, { is_base: 0 }], [{}, { uom_status: "inactive" }]
  ]) {
    const admin = service(work => work(existing(sku, unit)));
    await assert.rejects(admin.ensureHktvmallSku(input), { publicCode: "SKU_NOT_SELLABLE", publicMessage: "SKU 存在但不可銷售" });
  }
});

test("HKTVmall rejects altered codes and invalid original prices without writing a new item", async () => {
  const admin = service(work => work({ query: async () => [[]] }));
  for (const skuId of ["", " TEST", "TEST ", "a\nb", "x".repeat(191), 1]) {
    await assert.rejects(admin.ensureHktvmallSku({ ...input, skuId }), { publicCode: "SKU_CODE_INVALID" });
  }
  for (const unitPrice of ["0", "0.0000", "-1", "2.12345", "1e2", "1000000000000000", null, 0.5]) {
    await assert.rejects(admin.ensureHktvmallSku({ ...input, unitPrice }), { publicCode: "SKU_PRICE_INVALID" });
  }
  for (const setup of [{ categoryId: 0 }, { uomId: null }, { storeCode: "" }, { subOrderNumber: " " }]) {
    await assert.rejects(admin.ensureHktvmallSku({ ...input, ...setup }), { publicCode: "SKU_SETUP_INVALID" });
  }
});

function creation(writes, fault) {
  return {
    async query(sql) {
      if (sql.includes("FROM item_skus")) return [[]];
      if (sql.includes("COUNT(*)")) return [[{ childCount: 0 }]];
      if (sql.includes("FROM item_categories")) return [[{ id: 7, status: "active" }]];
      assert.match(sql, /FROM item_uoms/);
      return [[{ id: 9, code: "EA", status: "active" }]];
    },
    async execute(sql, params) {
      writes.push({ sql, params });
      if (sql.includes("INSERT INTO item_skus") && fault) throw fault;
      return [{ insertId: writes.length }];
    }
  };
}

test("HKTVmall uses English then full code as the fallback and preserves decimal precision", async () => {
  for (const [nameEn, expected] of [["🍏".repeat(191), "🍏".repeat(190)], [null, input.skuId]]) {
    const writes = [];
    const admin = service(work => work(creation(writes)));
    const result = await admin.ensureHktvmallSku({ ...input, nameZh: " ", nameEn, unitPrice: "999999999999999.0123" });
    assert.deepEqual(result, { skuId: 2, skuCode: input.skuId, salesUomCode: "EA", created: true });
    assert.equal(writes.find(w => w.sql.includes("INSERT INTO items")).params[0], expected);
    const sku = writes.find(w => w.sql.includes("INSERT INTO item_skus")).params;
    assert.deepEqual(sku.slice(1, 3), [input.skuId, expected]);
    assert.equal(sku[11], "999999999999999.0123");
    const logs = writes.filter(w => w.sql.includes("INSERT INTO item_audit_logs"));
    assert.deepEqual(logs.map(w => w.params.slice(1, 4)), [
      [null, "service:hktvmall", "item.create"], [null, "service:hktvmall", "sku.create"]
    ]);
  }
});

test("HKTVmall only recovers SKU code collisions, rechecking the winning SKU in a fresh transaction", async () => {
  const duplicate = new Error("synthetic duplicate", { cause: { code: "ER_DUP_ENTRY" } });
  for (const [fault, winner, code] of [
    [duplicate, existing(), null],
    [duplicate, existing({ sku_status: "inactive" }), "SKU_NOT_SELLABLE"],
    [duplicate, { query: async () => [[]] }, "SKU_CODE_TAKEN"],
    [Object.assign(new Error("synthetic failure"), { code: "DATABASE_UNAVAILABLE" }), null, "DATABASE_UNAVAILABLE"]
  ]) {
    let transactions = 0;
    const admin = service(work => work(++transactions === 1 ? creation([], fault) : winner));
    const result = admin.ensureHktvmallSku(input);
    if (code) await assert.rejects(result, { code });
    else assert.deepEqual(await result, { skuId: 12, skuCode: input.skuId, salesUomCode: "EA", created: false });
    assert.equal(transactions, winner ? 2 : 1);
  }
});
