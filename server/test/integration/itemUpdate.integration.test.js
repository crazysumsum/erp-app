/**
 * T16 嘅 Item／SKU aggregate 更新端點，對一個真的、已經 migrate 過的 MySQL
 * 驗收。設計說明見 docs/items_management/design_spec.md §4.2、§4.6、§6.2、
 * §6.3、§6.9、§8.4。
 *
 * 呢度要驗嘅係假連線頂唔到嘅嘢：`WHERE version = ?` 嘅 compare-and-set 喺
 * 真 DB 底下真係唔會覆蓋人哋、UOM／Barcode 刪晒重插之後真係得返提交嗰set、
 * `SKU_CHILD_MISMATCH` 真係擋到跨 SKU 冒用 child id。範圍決定（未有交易／
 * 庫存表可以查，所以「關鍵變更」呢期淨係要求 reason，未去到「已有交易就
 * 擋」嗰層）見 docs/items_management/tasks.md 嘅 T16 條目。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { hashPassword } from "../../src/modules/user/passwordHash.js";

const skip =
  process.env.DB_INTEGRATION_TESTS === "1"
    ? false
    : "set DB_INTEGRATION_TESTS=1 against a real, migrated MySQL to run this suite (see README's CI section)";

async function startApplication() {
  const source = defaultConfigurationSource();
  return createApplication({
    configurationSource: { ...source, application: { ...source.application, port: 0 } }
  });
}

async function seedUser(db, { username, roleId }) {
  const passwordHash = await hashPassword("unused-password!");
  const nowMs = Date.now();
  const [userResult] = await db.execute(
    `INSERT INTO users (username, password_hash, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
    [username, passwordHash, "Integration Test User", nowMs, nowMs]
  );
  const userId = userResult.insertId;
  if (roleId) {
    await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
  }
  return { userId, username };
}

async function cleanupUser(db, userId) {
  await db.execute("DELETE FROM item_audit_logs WHERE actor_user_id = ?", [userId]);
  await db.execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
  await db.execute("DELETE FROM users WHERE id = ?", [userId]);
  await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(userId)]);
}

async function seedRole(db, { permissionNames = [] } = {}) {
  const nowMs = Date.now();
  const roleName = `it-role-${randomUUID().slice(0, 8)}`;
  const [roleResult] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [roleName, nowMs]);
  const roleId = roleResult.insertId;
  for (const name of permissionNames) {
    const [[permission]] = await db.query("SELECT id FROM permissions WHERE name = ?", [name]);
    await db.execute("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)", [roleId, permission.id]);
  }
  return {
    roleId,
    roleName,
    async cleanup() {
      await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
      await db.execute("DELETE FROM user_roles WHERE role_id = ?", [roleId]);
      await db.execute("DELETE FROM roles WHERE id = ?", [roleId]);
    }
  };
}

function tokenIssuer(application) {
  const jwt = application.services.require("jwt");
  const tokenRevocation = application.services.require("tokenRevocation");
  const time = application.services.require("time");
  return async (userId, { roles, permissions }) => {
    const version = await tokenRevocation.currentVersion(String(userId));
    const authTime = Math.floor(time.nowMs() / 1000);
    return jwt.issue({ roles, permissions }, { subject: String(userId), version, authTime });
  };
}

function post(url, token, body) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

async function withManager(t, application) {
  const db = application.services.require("mysqldatabase");
  const issueToken = tokenIssuer(application);
  const role = await seedRole(db, { permissionNames: ["item.view", "item.mgmt"] });
  const actor = await seedUser(db, { username: `it-item-upd-${randomUUID().slice(0, 8)}`, roleId: role.roleId });
  const token = await issueToken(actor.userId, { roles: [role.roleName], permissions: ["item.view", "item.mgmt"] });

  t.after(async () => {
    await cleanupUser(db, actor.userId);
    await role.cleanup();
  });

  return { db, token, actorId: actor.userId, roleName: role.roleName };
}

/** 分類、品牌、兩個 UOM（俾「換 Base UOM」呢類測試用），跟返 FK 依賴反向刪除。 */
async function seedCatalog(db) {
  const nowMs = Date.now();
  const suffix = randomUUID().slice(0, 8);

  const [category] = await db.query(
    "INSERT INTO item_categories (name, status, created_at, updated_at) VALUES (?, 'active', ?, ?)",
    [`it-cat-${suffix}`, nowMs, nowMs]
  );
  const categoryId = category.insertId;

  const [brand] = await db.query(
    "INSERT INTO item_brands (name, status, created_at, updated_at) VALUES (?, 'active', ?, ?)",
    [`it-brand-${suffix}`, nowMs, nowMs]
  );
  const brandId = brand.insertId;

  const [uomA] = await db.query(
    "INSERT INTO item_uoms (code, name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    [`ITA${suffix}`, "Integration Test Unit A", nowMs, nowMs]
  );
  const [uomB] = await db.query(
    "INSERT INTO item_uoms (code, name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    [`ITB${suffix}`, "Integration Test Unit B", nowMs, nowMs]
  );

  return {
    categoryId,
    brandId,
    uomId: uomA.insertId,
    uomIdB: uomB.insertId,
    uomCode: `ITA${suffix}`,
    uomCodeB: `ITB${suffix}`,
    async cleanup() {
      await db.execute("DELETE FROM item_uoms WHERE id IN (?, ?)", [uomA.insertId, uomB.insertId]);
      await db.execute("DELETE FROM item_brands WHERE id = ?", [brandId]);
      await db.execute("DELETE FROM item_categories WHERE id = ?", [categoryId]);
    }
  };
}

/** 直接寫入一個完整嘅 Item＋SKU＋一個 Base UOM＋一個條碼，跳過 create API，
 * 專注測 update 本身。回傳 ids 同一個 cleanup()。 */
async function seedItemWithSku(db, catalog, { itemStatus = "active", skuStatus = "active" } = {}) {
  const nowMs = Date.now();
  const suffix = randomUUID().slice(0, 8);

  const [item] = await db.query(
    `INSERT INTO items (name, category_id, brand_id, product_type, status, created_at, updated_at)
     VALUES (?, ?, ?, 'standard', ?, ?, ?)`,
    [`it-item-${suffix}`, catalog.categoryId, catalog.brandId, itemStatus, nowMs, nowMs]
  );
  const itemId = item.insertId;

  const [sku] = await db.query(
    `INSERT INTO item_skus
       (item_id, sku_code, sku_name, tracking_policy, purchasable, sellable, inventory_tracked,
        suggested_price_amount, status, created_at, updated_at)
     VALUES (?, ?, ?, 'none', 1, 1, 1, '100.0000', ?, ?, ?)`,
    [itemId, `IT-SKU-${suffix}`, "Integration test SKU", skuStatus, nowMs, nowMs]
  );
  const skuId = sku.insertId;

  const [skuUom] = await db.query(
    `INSERT INTO item_sku_uoms (sku_id, uom_id, to_base_factor, is_base, is_default_sale, created_at, updated_at)
     VALUES (?, ?, 1, 1, 1, ?, ?)`,
    [skuId, catalog.uomId, nowMs, nowMs]
  );
  const skuUomId = skuUom.insertId;

  const barcodeValue = `IT-BC-${suffix}`;
  const [barcode] = await db.query(
    `INSERT INTO item_sku_barcodes
       (sku_id, sku_uom_id, barcode, normalized_barcode, barcode_type, is_primary, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'internal', 1, ?, ?)`,
    [skuId, skuUomId, barcodeValue, barcodeValue, nowMs, nowMs]
  );
  const barcodeId = barcode.insertId;

  return {
    itemId,
    skuId,
    skuUomId,
    barcodeId,
    barcodeValue,
    async cleanup() {
      await db.execute("DELETE FROM item_sku_barcodes WHERE sku_id = ?", [skuId]);
      await db.execute("DELETE FROM item_sku_uoms WHERE sku_id = ?", [skuId]);
      await db.execute("DELETE FROM item_audit_logs WHERE target_type = 'sku' AND target_id = ?", [skuId]);
      await db.execute("DELETE FROM item_skus WHERE id = ?", [skuId]);
      await db.execute("DELETE FROM item_audit_logs WHERE target_type = 'item' AND target_id = ?", [itemId]);
      await db.execute("DELETE FROM items WHERE id = ?", [itemId]);
    }
  };
}

// --- POST /api/v1/items/:id/update ------------------------------------------

test("更新 Item：改名同分類，version 遞增，audit 記低 before/after", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const nextCatalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await nextCatalog.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const commonFields = {
    name: "更新後嘅名稱",
    shortName: "商品簡稱",
    description: "更新共用描述",
    manufacturer: "測試生產商",
    countryOfOrigin: "HK",
    defaultTrackingPolicy: "batch_expiry",
    defaultShelfLifeDays: 90,
    categoryId: nextCatalog.categoryId,
    brandId: nextCatalog.brandId
  };
  const itemUrl = `${url}/api/v1/items/${fixture.itemId}`;
  const { status, body } = await post(`${itemUrl}/update`, token, { ...commonFields, version: 1 });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.data.name, "更新後嘅名稱");
  assert.equal(body.data.version, 2);

  const readback = await fetch(itemUrl, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(readback.status, 200);
  const { data } = await readback.json();
  for (const [field, value] of Object.entries(commonFields)) {
    assert.equal(data[field], value, field);
  }
  assert.equal(data.version, 2);

  const [auditRows] = await db.query(
    "SELECT detail FROM item_audit_logs WHERE target_type='item' AND target_id=? AND action='item.update'",
    [fixture.itemId]
  );
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].detail.name.after, "更新後嘅名稱");
  for (const [field, value] of Object.entries(commonFields)) {
    assert.equal(auditRows[0].detail[field].after, value, field);
  }
});

test("更新 Item：version 唔啱：409 VERSION_CONFLICT，唔寫資料唔寫 audit", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status, body } = await post(`${url}/api/v1/items/${fixture.itemId}/update`, token, {
    name: "唔應該成功",
    version: 999
  });

  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.error.code, "VERSION_CONFLICT");

  const [[row]] = await db.query("SELECT name, version FROM items WHERE id = ?", [fixture.itemId]);
  assert.notEqual(row.name, "唔應該成功");
  assert.equal(row.version, 1);

  const [auditRows] = await db.query(
    "SELECT id FROM item_audit_logs WHERE target_type='item' AND target_id=? AND action='item.update'",
    [fixture.itemId]
  );
  assert.equal(auditRows.length, 0);
});

test("更新 Item：唔存在嘅 id：404 ITEM_NOT_FOUND", { skip }, async (t) => {
  const application = await startApplication();
  const { token } = await withManager(t, application);
  t.after(async () => application.shutdown("integration_test_complete"));

  const { url } = await application.start();
  const { status, body } = await post(`${url}/api/v1/items/999999999/update`, token, {
    name: "冇呢個 Item",
    version: 1
  });

  assert.equal(status, 404, JSON.stringify(body));
  assert.equal(body.error.code, "ITEM_NOT_FOUND");
});

// --- POST /api/v1/skus/:id/update --------------------------------------------

function baseSkuPayload(fixture, catalog, overrides = {}) {
  return {
    skuName: "Integration test SKU",
    trackingPolicy: "none",
    purchasable: true,
    sellable: true,
    inventoryTracked: true,
    suggestedPriceAmount: "100.0000",
    uoms: [{ id: fixture.skuUomId, uomId: catalog.uomId, toBaseFactor: 1, isBase: true, isDefaultSale: true }],
    barcodes: [{ id: fixture.barcodeId, barcode: fixture.barcodeValue, barcodeType: "internal", uomId: catalog.uomId, isPrimary: true }],
    version: 1,
    ...overrides
  };
}

test("FR-040／030 無效包裝換算或缺操作原因不得改商品、SKU、單位或稽核", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token, actorId } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const snapshot = async () => {
    const [item] = await db.query("SELECT * FROM items WHERE id = ?", [fixture.itemId]);
    const [sku] = await db.query("SELECT * FROM item_skus WHERE id = ?", [fixture.skuId]);
    const [uoms] = await db.query("SELECT * FROM item_sku_uoms WHERE sku_id = ? ORDER BY id", [fixture.skuId]);
    const [barcodes] = await db.query("SELECT * FROM item_sku_barcodes WHERE sku_id = ? ORDER BY id", [fixture.skuId]);
    const [audit] = await db.query("SELECT id FROM item_audit_logs WHERE actor_user_id = ? ORDER BY id", [actorId]);
    return { item, sku, uoms, barcodes, audit };
  };
  const before = await snapshot();
  const skuPath = `/api/v1/skus/${fixture.skuId}/update`;
  const base = baseSkuPayload(fixture, catalog);
  const [each] = base.uoms;
  const pack = { uomId: catalog.uomIdB, toBaseFactor: 12 };
  const requests = [
    [skuPath, { ...base, uoms: [each, { ...pack, toBaseFactor: 0 }] }, "/uoms/1/toBaseFactor", "minimum"],
    [skuPath, { ...base, uoms: [each, { ...pack, toBaseFactor: -1 }] }, "/uoms/1/toBaseFactor", "minimum"],
    [skuPath, { ...base, uoms: [each, { ...pack, baseUomId: catalog.uomIdB }] }, "/uoms/1", "additionalProperties"],
    [`/api/v1/items/${fixture.itemId}/deactivate`, { version: 1 }, "/reason", "required"],
    [`/api/v1/skus/${fixture.skuId}/deactivate`, { version: 1 }, "/reason", "required"]
  ];
  for (const [path, body, field, keyword] of requests) {
    const rejected = await post(`${url}${path}`, token, body);
    assert.equal(rejected.status, 400, `${field}: ${JSON.stringify(rejected.body)}`);
    assert.ok(rejected.body.error.details.some(issue => issue.path === field && issue.keyword === keyword),
      JSON.stringify(rejected.body.error.details));
    assert.deepEqual(await snapshot(), before, field);
  }
});

test("FR-029 更新 SKU 最低期限：null 與省略清除、0 保留，回讀與稽核一致，保存期限 null 拒絕", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixtures = [];
  t.after(async () => {
    for (const fixture of fixtures) await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });
  const { url } = await application.start();

  for (const [fields, expected] of [
    [{ minReceiptLifeDays: null, minSaleLifeDays: null }, null],
    [{}, null],
    [{ minReceiptLifeDays: 0, minSaleLifeDays: 0 }, 0],
    [{ minReceiptLifeDays: 30, minSaleLifeDays: 30 }, 30],
    [{ minReceiptLifeDays: "30", minSaleLifeDays: "30" }, 30]
  ]) {
    const fixture = await seedItemWithSku(db, catalog);
    fixtures.push(fixture);
    await db.execute(
      "UPDATE item_skus SET tracking_policy='batch_expiry', shelf_life_days=365, min_receipt_life_days=45, min_sale_life_days=10 WHERE id=?",
      [fixture.skuId]
    );
    const skuUrl = `${url}/api/v1/skus/${fixture.skuId}`;
    const payload = baseSkuPayload(fixture, catalog, { trackingPolicy: "batch_expiry", shelfLifeDays: 365, ...fields });
    const state = async () => {
      const [[row]] = await db.query(
        "SELECT version, shelf_life_days, min_receipt_life_days, min_sale_life_days FROM item_skus WHERE id=?", [fixture.skuId]
      );
      const [audit] = await db.query(
        "SELECT detail FROM item_audit_logs WHERE target_type='sku' AND target_id=? AND action='sku.update'", [fixture.skuId]
      );
      return { row, audit };
    };

    if (fixtures.length === 1) {
      const before = await state();
      for (const [field, value, keyword] of [
        ["shelfLifeDays", null, "minimum"], ["minReceiptLifeDays", "", "type"], ["minSaleLifeDays", "", "type"],
        ["minReceiptLifeDays", -1, "minimum"], ["minSaleLifeDays", -1, "minimum"]
      ]) {
        const rejected = await post(`${skuUrl}/update`, token, { ...payload, [field]: value });
        assert.equal(rejected.status, 400);
        assert.equal(rejected.body.error.code, "REQUEST_VALIDATION_FAILED");
        assert.ok(rejected.body.error.details.some(issue => issue.path === `/${field}` && issue.keyword === keyword));
        assert.deepEqual(await state(), before);
      }
    }

    const updated = await post(`${skuUrl}/update`, token, payload);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const response = await fetch(skuUrl, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    const { row, audit } = await state();
    assert.equal(row.version, 2);
    assert.equal(row.shelf_life_days, 365);
    assert.equal(row.min_receipt_life_days, expected);
    assert.equal(row.min_sale_life_days, expected);
    assert.equal(audit.length, 1);
    for (const [field, before] of [["minReceiptLifeDays", 45], ["minSaleLifeDays", 10]]) {
      assert.equal(updated.body.data[field], expected);
      assert.equal(data[field], expected);
      assert.deepEqual(audit[0].detail[field], { before, after: expected });
    }
  }
});

test("FR-029 非草稿 SKU 更新效期須重驗期限且拒絕時不改資料，草稿可待補", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const update = overrides => post(`${url}/api/v1/skus/${fixture.skuId}/update`, token,
    baseSkuPayload(fixture, catalog, {
      skuName: "效期追蹤更新", trackingPolicy: "batch_expiry", reason: "整合測試：更新效期追蹤", ...overrides
    }));
  const snapshot = async () => {
    const [sku] = await db.query("SELECT * FROM item_skus WHERE id = ?", [fixture.skuId]);
    const [uoms] = await db.query("SELECT * FROM item_sku_uoms WHERE sku_id = ?", [fixture.skuId]);
    const [barcodes] = await db.query("SELECT * FROM item_sku_barcodes WHERE sku_id = ?", [fixture.skuId]);
    const [audit] = await db.query("SELECT id FROM item_audit_logs WHERE target_type = 'sku' AND target_id = ?", [fixture.skuId]);
    return { sku, uoms, barcodes, audit };
  };
  const before = await snapshot();
  for (const [fields, expected] of [
    [{}, ["shelfLifeDays"]],
    [{ shelfLifeDays: 30, minReceiptLifeDays: 31, minSaleLifeDays: 32 }, ["minReceiptLifeDays", "minSaleLifeDays"]]
  ]) {
    const { status, body } = await update(fields);
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(body.error.code, "SKU_SHELF_LIFE_INVALID");
    assert.deepEqual(body.error.details.issues.map(issue => issue.field), expected);
    assert.deepEqual(await snapshot(), before);
  }

  await db.execute("UPDATE item_skus SET status = 'draft' WHERE id = ?", [fixture.skuId]);
  const draft = await update({});
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  assert.equal(draft.body.data.shelfLifeDays, null);
  assert.equal(draft.body.data.trackingPolicy, "batch_expiry");
});

test("FR-062 Item／SKU 更新的稽核寫入失敗，資料、版本及稽核紀錄全部回滾", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token, actorId } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  const triggerName = `item_update_audit_failure_${randomUUID().replaceAll("-", "")}`;
  let ddl = null;
  t.after(async () => {
    try {
      if (ddl) {
        try {
          await ddl.query(`DROP TRIGGER IF EXISTS \`${triggerName}\``);
        } finally {
          await ddl.end();
        }
      }
    } finally {
      await fixture.cleanup();
      await catalog.cleanup();
      await application.shutdown("integration_test_complete");
    }
  });

  const { url } = await application.start();
  const [[beforeItem]] = await db.query("SELECT name, version FROM items WHERE id = ?", [fixture.itemId]);
  const [[beforeSku]] = await db.query(
    "SELECT sku_name, suggested_price_amount, version FROM item_skus WHERE id = ?",
    [fixture.skuId]
  );
  // Binary logging requires fixture admin privileges for trigger DDL only.
  assert.ok(process.env.DB_ADMIN_USER, "DB_ADMIN_USER is required for the audit failure trigger fixture");
  assert.ok(process.env.DB_NAME, "DB_NAME is required for the audit failure trigger fixture");
  ddl = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET_PATH,
    database: process.env.DB_NAME,
    user: process.env.DB_ADMIN_USER,
    password: process.env.DB_ADMIN_PASSWORD
  });
  await ddl.query(`CREATE TRIGGER \`${triggerName}\`
    BEFORE INSERT ON item_audit_logs FOR EACH ROW
    BEGIN
      IF NEW.actor_user_id = ${Number(actorId)} AND NEW.action IN ('item.update', 'sku.update') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic Item update audit failure';
      END IF;
    END`);

  const item = await post(`${url}/api/v1/items/${fixture.itemId}/update`, token, {
    name: "稽核失敗時不可保存",
    categoryId: catalog.categoryId,
    brandId: catalog.brandId,
    version: 1
  });
  const sku = await post(`${url}/api/v1/skus/${fixture.skuId}/update`, token, baseSkuPayload(fixture, catalog, {
    skuName: "稽核失敗時不可保存",
    suggestedPriceAmount: "120.0000"
  }));
  assert.equal(item.status, 500, JSON.stringify(item.body));
  assert.equal(sku.status, 500, JSON.stringify(sku.body));

  const [[afterItem]] = await db.query("SELECT name, version FROM items WHERE id = ?", [fixture.itemId]);
  const [[afterSku]] = await db.query(
    "SELECT sku_name, suggested_price_amount, version FROM item_skus WHERE id = ?",
    [fixture.skuId]
  );
  assert.deepEqual(afterItem, beforeItem);
  assert.deepEqual(afterSku, beforeSku);
  const [audits] = await db.query("SELECT id FROM item_audit_logs WHERE actor_user_id = ?", [actorId]);
  assert.deepEqual(audits, []);
});

async function readSkuUpdateAudit(t, buildPayload) {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { overrides, expectedDetail } = await buildPayload(db, fixture, catalog);
  const { status, body } = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`, token, baseSkuPayload(fixture, catalog, overrides)
  );
  assert.equal(status, 200, JSON.stringify(body));
  const [audits] = await db.query(
    "SELECT detail FROM item_audit_logs WHERE target_type='sku' AND target_id=? AND action='sku.update'",
    [fixture.skuId]
  );
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].detail, expectedDetail);
}

test("D-ITEM-AUDIT 新增內碼會記錄條碼前後值", { skip }, async (t) => {
  await readSkuUpdateAudit(t, (_db, fixture, catalog) => {
    const added = `IT-NEW-${randomUUID().slice(0, 8)}`;
    const original = `internal:${fixture.barcodeValue}@${catalog.uomCode}(主)`;
    return {
      overrides: {
        barcodes: [
          ...baseSkuPayload(fixture, catalog).barcodes,
          { barcode: added, barcodeType: "internal", uomId: catalog.uomId, isPrimary: false }
        ]
      },
      expectedDetail: { barcodes: { before: [original], after: [original, `internal:${added}@${catalog.uomCode}`] } }
    };
  });
});

test("D-ITEM-AUDIT 只改可採購旗標會記錄布林前後值", { skip }, async (t) => {
  await readSkuUpdateAudit(t, () => ({
    overrides: { purchasable: false },
    expectedDetail: { purchasable: { before: true, after: false } }
  }));
});

test("D-ITEM-AUDIT 改 UOM 換算會記錄前後值及保留關鍵變更標記", { skip }, async (t) => {
  await readSkuUpdateAudit(t, async (db, fixture, catalog) => {
    const now = Date.now();
    const [mapping] = await db.execute(
      "INSERT INTO item_sku_uoms (sku_id, uom_id, to_base_factor, is_default_purchase, created_at, updated_at) VALUES (?, ?, 6, 1, ?, ?)",
      [fixture.skuId, catalog.uomIdB, now, now]
    );
    const base = `${catalog.uomCode}×1(Base/預設銷售)`;
    return {
      overrides: {
        uoms: [
          ...baseSkuPayload(fixture, catalog).uoms,
          { id: mapping.insertId, uomId: catalog.uomIdB, toBaseFactor: 12, isBase: false, isDefaultPurchase: true }
        ],
        reason: "整合測試：修改採購包裝"
      },
      expectedDetail: {
        uoms: { before: [base, `${catalog.uomCodeB}×6(預設採購)`], after: [base, `${catalog.uomCodeB}×12(預設採購)`] },
        criticalUomOrTrackingChange: true
      }
    };
  });
});

test("FR-059 新增和移除包裝換算會記錄 SKU 單位稽核前後值", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  const extraUoms = [];
  t.after(async () => {
    await fixture.cleanup();
    if (extraUoms.length) await db.execute("DELETE FROM item_uoms WHERE id = ?", extraUoms);
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const now = Date.now();
  const cartonCode = `ITC${randomUUID().slice(0, 8)}`;
  const [carton] = await db.execute(
    "INSERT INTO item_uoms (code, name, status, created_at, updated_at) VALUES (?, 'Integration Test Carton', 'active', ?, ?)",
    [cartonCode, now, now]
  );
  const cartonId = carton.insertId;
  extraUoms.push(cartonId);

  const { url } = await application.start();
  const skuUrl = `${url}/api/v1/skus/${fixture.skuId}/update`;
  const base = baseSkuPayload(fixture, catalog);
  const added = await post(skuUrl, token, {
    ...base,
    reason: "新增包裝換算",
    uoms: [...base.uoms, { uomId: catalog.uomIdB, toBaseFactor: 12 }, { uomId: cartonId, toBaseFactor: 24 }]
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.ok(added.body.data.uoms.some(uom => uom.uomId === catalog.uomIdB && uom.toBaseFactor === 12));
  const persisted = await fetch(skuUrl.replace(/\/update$/u, ""), { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(persisted.status, 200);
  const { data } = await persisted.json();
  const factors = data.uoms.map(({ uomId, toBaseFactor, isBase }) => [uomId, toBaseFactor, isBase]);
  assert.deepEqual(factors, [
    [catalog.uomId, 1, true], [catalog.uomIdB, 12, false], [cartonId, 24, false]
  ]);

  const removed = await post(skuUrl, token, {
    ...base,
    barcodes: [{ ...base.barcodes[0], id: added.body.data.barcodes[0].id }],
    version: 2,
    reason: "移除包裝換算"
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(removed.body.data.uoms.map(uom => uom.uomId), [catalog.uomId]);

  const [audits] = await db.query(
    "SELECT reason, detail FROM item_audit_logs WHERE target_type='sku' AND target_id=? AND action='sku.update' ORDER BY id",
    [fixture.skuId]
  );
  const each = `${catalog.uomCode}×1(Base/預設銷售)`;
  const box = `${catalog.uomCodeB}×12`;
  const largePack = `${cartonCode}×24`;
  assert.deepEqual(audits.map(row => ({ reason: row.reason, uoms: row.detail.uoms })), [
    { reason: "新增包裝換算", uoms: { before: [each], after: [each, box, largePack] } },
    { reason: "移除包裝換算", uoms: { before: [each, box, largePack], after: [each] } }
  ]);
});

test("TC-007 更新 SKU：淨係改 RRP，唔使填 reason，audit 保存前後 amount／HKD／tax_not_applicable", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status, body } = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`,
    token,
    baseSkuPayload(fixture, catalog, { suggestedPriceAmount: "150.0000" })
  );

  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.data.suggestedRetailPrice.amount, "150.0000");
  assert.equal(body.data.version, 2);
  assert.equal(body.data.uoms[0].id, fixture.skuUomId, "ordinary price edits preserve the referenced mapping identity");
  assert.equal(body.data.uoms[0].toBaseFactor, 1);
  assert.equal(body.data.barcodes[0].barcode, fixture.barcodeValue);
  assert.equal(body.data.barcodes[0].skuUomId, fixture.skuUomId);

  const [auditRows] = await db.query(
    "SELECT detail, reason FROM item_audit_logs WHERE target_type='sku' AND target_id=? AND action='sku.update'",
    [fixture.skuId]
  );
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].detail.suggestedRetailPrice.before.amount, "100.0000");
  assert.equal(auditRows[0].detail.suggestedRetailPrice.after.amount, "150.0000");
  assert.equal(auditRows[0].detail.suggestedRetailPrice.after.currency, "HKD");
  assert.equal(auditRows[0].detail.suggestedRetailPrice.after.taxBasis, "tax_not_applicable");
});

test("CUT-04 啟用中的 SKU 更新不得移除基本單位，資料與稽核不變", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status, body } = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`, token,
    baseSkuPayload(fixture, catalog, {
      skuName: "不應儲存的新名稱",
      reason: "整合測試：更新單位",
      uoms: [{ id: fixture.skuUomId, uomId: catalog.uomId, toBaseFactor: 1, isDefaultSale: true }]
    })
  );
  assert.equal(status, 400, JSON.stringify(body));
  assert.equal(body.error.code, "UOM_CONVERSION_INVALID");
  assert.match(body.error.message, /基本單位/);

  const [[sku]] = await db.query("SELECT sku_name, status, version FROM item_skus WHERE id = ?", [fixture.skuId]);
  assert.deepEqual(sku, { sku_name: "Integration test SKU", status: "active", version: 1 });
  const [[uom]] = await db.query("SELECT is_base, to_base_factor, version FROM item_sku_uoms WHERE id = ?", [fixture.skuUomId]);
  assert.deepEqual(uom, { is_base: 1, to_base_factor: 1, version: 1 });
  const [barcodes] = await db.query("SELECT id FROM item_sku_barcodes WHERE sku_id = ?", [fixture.skuId]);
  assert.deepEqual(barcodes, [{ id: fixture.barcodeId }]);
  const [audit] = await db.query("SELECT id FROM item_audit_logs WHERE target_type = 'sku' AND target_id = ?", [fixture.skuId]);
  assert.deepEqual(audit, []);
});

test("Sales UOM references permit price/default swaps but protect conversion/removal and rollback", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  const referenceTable = `sales_uom_compat_${randomUUID().replaceAll("-", "")}`;
  const nowMs = Date.now();
  const [pack] = await db.execute(
    `INSERT INTO item_sku_uoms (sku_id, uom_id, to_base_factor, is_base, is_default_purchase, created_at, updated_at)
     VALUES (?, ?, 12, 0, 1, ?, ?)`, [fixture.skuId, catalog.uomIdB, nowMs, nowMs]
  );
  const packId = Number(pack.insertId);
  // Isolated synthetic FK consumer, not a premature Sales document table or migration.
  await db.execute(`CREATE TABLE ${referenceTable} (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    sku_id BIGINT UNSIGNED NOT NULL, sku_uom_id BIGINT UNSIGNED NOT NULL,
    FOREIGN KEY (sku_id) REFERENCES item_skus(id) ON DELETE RESTRICT,
    FOREIGN KEY (sku_uom_id) REFERENCES item_sku_uoms(id) ON DELETE RESTRICT
  ) ENGINE=InnoDB`);
  t.after(async () => {
    await db.execute(`DROP TABLE ${referenceTable}`);
    await fixture.cleanup(); await catalog.cleanup(); await application.shutdown("sales_uom_compat_complete");
  });
  await db.execute(`INSERT INTO ${referenceTable} (sku_id, sku_uom_id) VALUES (?, ?)`, [fixture.skuId, packId]);
  const { url } = await application.start();
  const uoms = [
    { id: fixture.skuUomId, uomId: catalog.uomId, toBaseFactor: 1, isBase: true, isDefaultPurchase: true, isDefaultSale: false },
    { id: packId, uomId: catalog.uomIdB, toBaseFactor: 12, isBase: false, isDefaultPurchase: false, isDefaultSale: true }
  ];
  let result = await post(`${url}/api/v1/skus/${fixture.skuId}/update`, token, baseSkuPayload(fixture, catalog, {
    suggestedPriceAmount: "150.0000", uoms
  }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.data.uoms.map(row => Number(row.id)).sort((a, b) => a - b), [fixture.skuUomId, packId]);
  const [[referenced]] = await db.query(`SELECT sku_uom_id FROM ${referenceTable}`);
  assert.equal(Number(referenced.sku_uom_id), packId);
  const [[slots]] = await db.query("SELECT SUM(is_base) AS base, SUM(is_default_purchase) AS purchase, SUM(is_default_sale) AS sale FROM item_sku_uoms WHERE sku_id = ?", [fixture.skuId]);
  assert.deepEqual([Number(slots.base), Number(slots.purchase), Number(slots.sale)], [1, 1, 1]);
  const barcodes = [{ barcode: fixture.barcodeValue, barcodeType: "internal", uomId: catalog.uomId, isPrimary: true }];
  for (const [overrides, expected] of [
    [{ uoms: [uoms[0]] }, "UOM_CHANGE_BLOCKED"],
    [{ uoms: [uoms[0], { ...uoms[1], toBaseFactor: 13 }] }, "UOM_CHANGE_BLOCKED"],
    [{ trackingPolicy: "batch" }, "TRACKING_POLICY_CHANGE_BLOCKED"]
  ]) {
    result = await post(`${url}/api/v1/skus/${fixture.skuId}/update`, token, baseSkuPayload(fixture, catalog, {
      version: 2, suggestedPriceAmount: "999.0000", uoms, barcodes, reason: "A reason cannot override existing references", ...overrides
    }));
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.code, expected);
    const [[sku]] = await db.query("SELECT version, suggested_price_amount FROM item_skus WHERE id = ?", [fixture.skuId]);
    assert.equal(Number(sku.version), 2);
    assert.equal(String(sku.suggested_price_amount), "150.0000");
    const [[mapping]] = await db.query("SELECT to_base_factor FROM item_sku_uoms WHERE id = ?", [packId]);
    assert.equal(Number(mapping.to_base_factor), 12);
  }
});

test("更新 SKU：改追蹤政策（關鍵變更）冇填 reason：400 CRITICAL_CHANGE_REASON_REQUIRED，UOM／Barcode 完全冇被刪重插", {
  skip
}, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status, body } = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`,
    token,
    baseSkuPayload(fixture, catalog, { trackingPolicy: "batch", shelfLifeDays: undefined })
  );

  assert.equal(status, 400, JSON.stringify(body));
  assert.equal(body.error.code, "CRITICAL_CHANGE_REASON_REQUIRED");

  const [[skuRow]] = await db.query("SELECT tracking_policy, version FROM item_skus WHERE id = ?", [fixture.skuId]);
  assert.equal(skuRow.tracking_policy, "none");
  assert.equal(skuRow.version, 1);

  const [[uomRow]] = await db.query("SELECT id FROM item_sku_uoms WHERE id = ?", [fixture.skuUomId]);
  assert.ok(uomRow, "原本嘅 UOM 行唔應該俾刪咗重插（連 id 都要維持）");
});

test("更新 SKU：改追蹤政策連同 reason：成功，audit 記低 reason 同 criticalUomOrTrackingChange", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status, body } = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`,
    token,
    baseSkuPayload(fixture, catalog, {
      trackingPolicy: "batch_expiry",
      shelfLifeDays: 365,
      reason: "改追蹤政策以配合新採購流程"
    })
  );

  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.data.trackingPolicy, "batch_expiry");

  const [auditRows] = await db.query(
    "SELECT detail, reason FROM item_audit_logs WHERE target_type='sku' AND target_id=? AND action='sku.update'",
    [fixture.skuId]
  );
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].reason, "改追蹤政策以配合新採購流程");
  assert.equal(auditRows[0].detail.criticalUomOrTrackingChange, true);
});

test("更新 SKU：換 Base UOM（換去另一個 uomId）都算關鍵變更，一樣要 reason", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const payload = baseSkuPayload(fixture, catalog, {
    uoms: [{ uomId: catalog.uomIdB, toBaseFactor: 1, isBase: true, isDefaultSale: true }],
    barcodes: []
  });
  const { status, body } = await post(`${url}/api/v1/skus/${fixture.skuId}/update`, token, payload);

  assert.equal(status, 400, JSON.stringify(body));
  assert.equal(body.error.code, "CRITICAL_CHANGE_REASON_REQUIRED");
});

test("更新 SKU：UOM 陣列帶另一個 SKU 嘅 child id：400 SKU_CHILD_MISMATCH", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixtureA = await seedItemWithSku(db, catalog);
  const fixtureB = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixtureA.cleanup();
    await fixtureB.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const payload = baseSkuPayload(fixtureA, catalog, {
    uoms: [{ id: fixtureB.skuUomId, uomId: catalog.uomId, toBaseFactor: 1, isBase: true, isDefaultSale: true }]
  });
  const { status, body } = await post(`${url}/api/v1/skus/${fixtureA.skuId}/update`, token, payload);

  assert.equal(status, 400, JSON.stringify(body));
  assert.equal(body.error.code, "SKU_CHILD_MISMATCH");
});

test("更新 SKU：Barcode 陣列帶另一個 SKU 嘅 child id：400 SKU_CHILD_MISMATCH", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixtureA = await seedItemWithSku(db, catalog);
  const fixtureB = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixtureA.cleanup();
    await fixtureB.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const payload = baseSkuPayload(fixtureA, catalog, {
    barcodes: [{ id: fixtureB.barcodeId, barcode: "IT-MISMATCH", barcodeType: "internal", uomId: catalog.uomId, isPrimary: true }]
  });
  const { status, body } = await post(`${url}/api/v1/skus/${fixtureA.skuId}/update`, token, payload);

  assert.equal(status, 400, JSON.stringify(body));
  assert.equal(body.error.code, "SKU_CHILD_MISMATCH");
});

test("更新 SKU：撞另一個 SKU 已用緊嘅條碼：409 BARCODE_TAKEN", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixtureA = await seedItemWithSku(db, catalog);
  const fixtureB = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixtureA.cleanup();
    await fixtureB.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const payload = baseSkuPayload(fixtureA, catalog, {
    barcodes: [{ barcode: fixtureB.barcodeValue, barcodeType: "internal", uomId: catalog.uomId, isPrimary: true }]
  });
  const { status, body } = await post(`${url}/api/v1/skus/${fixtureA.skuId}/update`, token, payload);

  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.error.code, "BARCODE_TAKEN");
});

test("更新 SKU：version 唔啱：409 VERSION_CONFLICT，UOM／Barcode 完全冇被刪重插", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status, body } = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`,
    token,
    baseSkuPayload(fixture, catalog, { version: 999 })
  );

  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.error.code, "VERSION_CONFLICT");

  const [[uomRow]] = await db.query("SELECT id FROM item_sku_uoms WHERE id = ?", [fixture.skuUomId]);
  assert.ok(uomRow, "version 衝突嗰陣完全唔應該碰 UOM／Barcode 子表");
});

test("更新 SKU：淨係 item.view 冇 item.mgmt：403，PERMISSION_STALE", { skip }, async (t) => {
  const application = await startApplication();
  const db = application.services.require("mysqldatabase");
  const issueToken = tokenIssuer(application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  const viewRole = await seedRole(db, { permissionNames: ["item.view"] });
  const actor = await seedUser(db, { username: `it-item-upd-view-${randomUUID().slice(0, 8)}`, roleId: viewRole.roleId });
  const token = await issueToken(actor.userId, { roles: [viewRole.roleName], permissions: ["item.view"] });
  t.after(async () => {
    await cleanupUser(db, actor.userId);
    await viewRole.cleanup();
    await fixture.cleanup();
    await catalog.cleanup();
    await application.shutdown("integration_test_complete");
  });

  const { url } = await application.start();
  const { status } = await post(`${url}/api/v1/skus/${fixture.skuId}/update`, token, baseSkuPayload(fixture, catalog));
  assert.equal(status, 403);

  const staleToken = await issueToken(actor.userId, {
    roles: [viewRole.roleName],
    permissions: ["item.view", "item.mgmt"]
  });
  const staleResult = await post(
    `${url}/api/v1/skus/${fixture.skuId}/update`,
    staleToken,
    baseSkuPayload(fixture, catalog)
  );
  assert.equal(staleResult.status, 403, JSON.stringify(staleResult.body));
  assert.equal(staleResult.body.error.code, "PERMISSION_STALE");
});

test("FR-025 MySQL Item attributes round-trip, reject stale or invalid patches and roll back atomically", { skip }, async (t) => {
  const application = await startApplication();
  const { db, token, actorId, roleName } = await withManager(t, application);
  const catalog = await seedCatalog(db);
  const fixture = await seedItemWithSku(db, catalog);
  const ids = [];
  t.after(async () => {
    await fixture.cleanup();
    await catalog.cleanup();
    for (const id of ids) await db.execute("DELETE FROM item_attribute_definitions WHERE id=?", [id]);
    await application.shutdown("integration_test_complete");
  });

  const now = Date.now();
  const types = ["text", "long_text", "decimal", "boolean", "date", "single_option", "single_option", "text", "text"];
  for (const [i, type] of types.entries()) {
    const [definition] = await db.execute(
      "INSERT INTO item_attribute_definitions (code,name,data_type,is_variant,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
      [`A${randomUUID().slice(0, 12)}`, `欄位${i}`, type, i === 6, i === 7 ? "inactive" : "active", now, now]
    );
    ids.push(definition.insertId);
    if (i !== 8) await db.execute(
      "INSERT INTO item_category_attributes (category_id,attribute_id,required_for_activation,created_at,updated_at) VALUES (?,?,?,?,?)",
      [catalog.categoryId, ids[i], i === 0, now, now]
    );
  }
  const [option] = await db.execute(
    "INSERT INTO item_attribute_options (attribute_id,value,label,created_at,updated_at) VALUES (?,'glass','玻璃',?,?)",
    [ids[5], now, now]
  );
  const { url } = await application.start();
  const endpoint = `${url}/api/v1/items/${fixture.itemId}/update`;
  const base = { name: "樣本", version: 1, categoryId: catalog.categoryId, brandId: catalog.brandId };
  const values = ["水", "甲\n乙", "12345678901234.123456", false, 1700000000000, option.insertId];
  const attributeChanges = values.map((value, i) => ({ attributeId: ids[i], value }));
  const readOnly = await tokenIssuer(application)(actorId, { roles: [roleName], permissions: ["item.view"] });
  assert.equal((await post(endpoint, readOnly, { ...base, attributeChanges })).status, 403);
  const saved = await post(endpoint, token, { ...base, attributeChanges });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.data.attributeValues.map(row => row.value), [...values.slice(0, 5), "glass"]);
  assert.equal(saved.body.data.attributeValues[5].option.id, option.insertId);
  assert.equal(saved.body.data.version, 2);

  await db.execute("UPDATE item_attribute_options SET status='inactive' WHERE id=?", [option.insertId]);
  const change = { attributeId: ids[0], value: "覆蓋" };
  const stale = await post(endpoint, token, { ...base, attributeChanges: [change] });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "VERSION_CONFLICT");
  for (const invalid of [
    [{ attributeId: ids[0], value: null }], // active required field
    [change, { attributeId: ids[5], value: option.insertId }], // inactive option after a valid first write
    [change, { attributeId: ids[6], value: option.insertId }], // variant
    [change, { attributeId: ids[7], value: "文字" }], // inactive definition
    [change, { attributeId: ids[8], value: "文字" }] // unassigned
  ]) {
    const failed = await post(endpoint, token, { ...base, name: "不可儲存", version: 2, attributeChanges: invalid });
    assert.equal(failed.status, 400, JSON.stringify(failed.body));
    assert.equal(failed.body.error.code, "ATTRIBUTE_VALUE_INVALID");
  }
  const [items] = await db.query("SELECT name, version FROM items WHERE id=?", [fixture.itemId]);
  assert.deepEqual(items[0], { name: "樣本", version: 2 });
  const [audit] = await db.query("SELECT detail FROM item_audit_logs WHERE target_type='item' AND target_id=? AND action='item.update'", [fixture.itemId]);
  assert.equal(audit.length, 1);
  assert.deepEqual(audit[0].detail[`屬性 #${ids[3]}（欄位3）`], { before: null, after: false });
  const kept = await post(endpoint, token, { ...base, version: 2 });
  assert.equal(kept.status, 200);
  assert.deepEqual(kept.body.data.attributeValues, saved.body.data.attributeValues);
  const edited = await post(endpoint, token, {
    ...base, version: 3, attributeChanges: [change, { attributeId: ids[3], value: null }]
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.data.attributeValues.map(row => row.value), ["覆蓋", values[1], values[2], values[4], "glass"]);
});
