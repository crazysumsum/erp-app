import { randomUUID } from "node:crypto";
import process from "node:process";
import { expect, test } from "@playwright/test";
import mysql from "mysql2/promise";
import { computeVariantSignature } from "../../../server/src/modules/item/variantSignature.js";
import { hashPassword } from "../../../server/src/modules/user/passwordHash.js";

test.describe.serial("Item Management executable UAT", () => {
  let context;
  let page;
  let database;
  let userId;
  let roleId;
  let variantItemId;
  let variantAttributeId;
  let variantUomId;
  let variantCategoryId;
  const marker = `e2e-item-${randomUUID().slice(0, 8)}`;
  const username = marker;
  const brandName = `${marker}-brand`;
  const password = `E2e-${randomUUID()}-Aa1!`;
  const variantAttributeName = `${marker}-colour`;
  const existingOptionLabel = `${marker}-red`;
  const newOptionLabel = `${marker}-blue`;
  const newOptionValue = `E2E-BLUE-${marker.slice(-8)}`;
  const manualSkuCode = `MANUAL-${marker.slice(-8)}`;
  const variantUomCode = `V${marker.slice(-8).toUpperCase()}`;
  const variantUomName = `${marker}-variant-unit`;
  const unexpectedConsoleErrors = [];
  const failedRequests = [];
  const serverErrors = [];

  test.beforeAll(async ({ browser }) => {
    database = await mysql.createConnection({
      host: process.env.DB_HOST || "127.0.0.1",
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || "erp_user",
      password: process.env.DB_PASSWORD || "",
      database: process.env.DB_NAME || "erp_dev",
      socketPath: process.env.DB_SOCKET_PATH || undefined
    });

    const now = Date.now();
    const [role] = await database.execute(
      "INSERT INTO roles (name, description, created_at) VALUES (?, ?, ?)",
      [marker, "Item Management Playwright UAT", now]
    );
    roleId = Number(role.insertId);
    const [[permission]] = await database.execute(
      "SELECT id FROM permissions WHERE name = 'item.mgmt'"
    );
    await database.execute(
      "INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)",
      [roleId, permission.id]
    );

    const [user] = await database.execute(
      `INSERT INTO users (username, password_hash, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [username, await hashPassword(password), "Item UAT Manager", now, now]
    );
    userId = Number(user.insertId);
    await database.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
    await database.execute(
      `INSERT INTO item_audit_logs
         (occurred_at, actor_user_id, actor_username, action, target_type, target_id,
          target_label, reason, detail, request_id, ip)
       VALUES (?, ?, ?, 'brand.create', 'brand', NULL, ?, 'UAT fixture', ?, ?, '127.0.0.1')`,
      [now, userId, username, marker, JSON.stringify({ fixture: true }), marker]
    );

    const [category] = await database.execute(
      "INSERT INTO item_categories (name, status, created_at, updated_at, created_by, updated_by) VALUES (?, 'active', ?, ?, ?, ?)",
      [`${marker}-category`, now, now, userId, userId]
    );
    variantCategoryId = Number(category.insertId);
    const [uom] = await database.execute(
      "INSERT INTO item_uoms (code, name, symbol, status, created_at, updated_at, created_by, updated_by) VALUES (?, ?, 'ea', 'active', ?, ?, ?, ?)",
      [variantUomCode, variantUomName, now, now, userId, userId]
    );
    variantUomId = Number(uom.insertId);
    const [attribute] = await database.execute(
      `INSERT INTO item_attribute_definitions
         (code, name, data_type, is_variant, is_filterable, status, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, 'single_option', 1, 0, 'active', ?, ?, ?, ?)`,
      [`e2e-colour-${marker.slice(-8)}`, variantAttributeName, now, now, userId, userId]
    );
    variantAttributeId = Number(attribute.insertId);
    const [existingOption] = await database.execute(
      `INSERT INTO item_attribute_options
         (attribute_id, value, label, sort_order, status, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, 0, 'active', ?, ?, ?, ?)`,
      [variantAttributeId, `E2E-RED-${marker.slice(-8)}`, existingOptionLabel, now, now, userId, userId]
    );
    await database.execute(
      `INSERT INTO item_attribute_options
         (attribute_id, value, label, sort_order, status, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, 1, 'active', ?, ?, ?, ?)`,
      [variantAttributeId, newOptionValue, newOptionLabel, now, now, userId, userId]
    );
    const [item] = await database.execute(
      `INSERT INTO items
         (name, category_id, product_type, status, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, 'variant', 'draft', ?, ?, ?, ?)`,
      [`${marker}-variant-item`, variantCategoryId, now, now, userId, userId]
    );
    variantItemId = Number(item.insertId);
    const existingOptionId = Number(existingOption.insertId);
    const [sku] = await database.execute(
      `INSERT INTO item_skus
         (item_id, sku_code, sku_name, variant_signature, status, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
      [
        variantItemId,
        `E2E-RED-${marker.slice(-8)}`,
        existingOptionLabel,
        computeVariantSignature([{ attributeId: variantAttributeId, typedValue: String(existingOptionId) }]),
        now,
        now,
        userId,
        userId
      ]
    );
    const existingSkuId = Number(sku.insertId);
    await database.execute(
      `INSERT INTO item_sku_uoms
         (sku_id, uom_id, to_base_factor, is_base, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, 1, 1, ?, ?, ?, ?)`,
      [existingSkuId, variantUomId, now, now, userId, userId]
    );
    await database.execute(
      `INSERT INTO item_sku_attribute_values
         (sku_id, attribute_id, option_id, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?)`,
      [existingSkuId, variantAttributeId, existingOptionId, now, userId]
    );

    context = await browser.newContext({ timezoneId: "UTC" });
    page = await context.newPage();
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        !message.text().includes("400 (Bad Request)") &&
        !message.text().includes("409 (Conflict)")
      ) {
        unexpectedConsoleErrors.push(message.text());
      }
    });
    page.on("requestfailed", (request) => failedRequests.push(`${request.method()} ${request.url()}`));
    page.on("response", (response) => {
      if (response.status() >= 500) serverErrors.push(`${response.status()} ${response.url()}`);
    });

    await page.goto("/login");
    await page.getByLabel("帳號").fill(username);
    await page.getByLabel("密碼").fill(password);
    await page.getByRole("button", { name: "登入" }).click();
    await expect(page).toHaveURL(/\/device\/pending/);

    const [[device]] = await database.execute(
      "SELECT id FROM user_devices WHERE user_id = ? ORDER BY id DESC LIMIT 1",
      [userId]
    );
    await database.execute(
      "UPDATE user_devices SET status = 'approved', reviewed_at = ?, review_note = ? WHERE id = ?",
      [Date.now(), "Automated local UAT fixture", device.id]
    );

    await page.goto("/login");
    await page.getByLabel("帳號").fill(username);
    await page.getByLabel("密碼").fill(password);
    await page.getByRole("button", { name: "登入" }).click();
    await expect(page).toHaveURL("/");
    unexpectedConsoleErrors.length = 0;
    failedRequests.length = 0;
    serverErrors.length = 0;
  });

  test.afterAll(async () => {
    await context?.close();
    if (!database) return;

    try {
      if (variantItemId) await database.execute("DELETE FROM items WHERE id = ?", [variantItemId]);
      if (variantAttributeId) {
        await database.execute("DELETE FROM item_attribute_options WHERE attribute_id = ?", [variantAttributeId]);
        await database.execute("DELETE FROM item_attribute_definitions WHERE id = ?", [variantAttributeId]);
      }
      if (variantUomId) await database.execute("DELETE FROM item_uoms WHERE id = ?", [variantUomId]);
      if (variantCategoryId) await database.execute("DELETE FROM item_categories WHERE id = ?", [variantCategoryId]);
      await database.execute("DELETE FROM item_brands WHERE name LIKE ?", [`${marker}%`]);
      await database.execute("DELETE FROM item_uoms WHERE code LIKE ?", [`E2E${marker.slice(-4)}%`]);
      if (userId) {
        await database.execute("DELETE FROM fr_token_versions WHERE subject = ?", [String(userId)]);
        await database.execute("DELETE FROM users WHERE id = ?", [userId]);
      }
      if (roleId) {
        await database.execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
        await database.execute("DELETE FROM roles WHERE id = ?", [roleId]);
      }
    } finally {
      await database.end();
    }
  });

  test("UAT-001 search state survives refresh and empty results remain usable", async () => {
    await page.goto("/items");
    const search = page.getByPlaceholder("搜尋 SKU 代碼、條碼或名稱");
    await search.fill(`${marker}-variant-item`);
    await expect(page).toHaveURL((url) => url.searchParams.get("q") === `${marker}-variant-item`);
    const variantRow = page.getByRole("row").filter({ hasText: `${marker}-variant-item` });
    await expect(variantRow.getByRole("cell", { name: `${variantAttributeName}：${existingOptionLabel}` })).toBeVisible();
    await expect(variantRow.getByRole("cell", { name: `${marker}-category` })).toBeVisible();
    const nameSort = page.getByRole("button", { name: "SKU 名稱", exact: true });
    const nameHeader = page.getByRole("columnheader", { name: "SKU 名稱" });
    await nameSort.click();
    await expect(page).toHaveURL(/[?&]sortBy=name(?:&|$)/);
    await expect(nameHeader).toHaveAttribute("aria-sort", "ascending");
    await expect(nameSort).toBeFocused();
    await nameSort.press("Space");
    await expect(nameHeader).toHaveAttribute("aria-sort", "descending");
    await page.reload();
    await expect(nameHeader).toHaveAttribute("aria-sort", "descending");
    await expect(variantRow).toBeVisible();
    await search.fill(`${marker}-missing`);
    await expect(page).toHaveURL(new RegExp(`q=${marker}-missing`));
    await expect(page.getByText("沒有資料")).toBeVisible();
    await page.reload();
    await expect(search).toHaveValue(`${marker}-missing`);
  });

  test("UAT-002 audit history shows actor, target, reason and change detail", async () => {
    await page.goto("/items/audit");
    await expect(page.getByRole("heading", { name: "商品變更紀錄" })).toBeVisible();
    await page.getByLabel("操作者").fill(username);
    const fixtureRow = page.getByRole("row").filter({
      has: page.getByRole("cell", { name: `brand/${marker}`, exact: true })
    });
    await expect(fixtureRow.getByText("UAT fixture", { exact: true })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "請求編號" })).toBeVisible();
    const headers = await page.getByRole("columnheader").allTextContents();
    const actorColumn = headers.indexOf("操作者");
    expect(actorColumn).toBeGreaterThan(-1);
    const actor = fixtureRow.getByRole("cell").nth(actorColumn);
    await expect(actor).toBeVisible();
    await expect(actor).toHaveText(username);
    const requestIdColumn = headers.indexOf("請求編號");
    expect(requestIdColumn).toBeGreaterThan(-1);
    await expect(fixtureRow.getByRole("cell").nth(requestIdColumn)).toHaveText(marker);
  });

  test("UAT-003 invalid Standard Item create is rejected with focused actionable errors", async () => {
    await page.goto("/items/new");
    const response = page.waitForResponse(
      (candidate) => candidate.url().endsWith("/api/v1/items/create") && candidate.request().method() === "POST"
    );
    await page.getByRole("button", { name: "儲存草稿" }).click();
    expect((await response).status()).toBe(400);
    const alert = page.getByRole("alert").first();
    await expect(alert).toBeVisible();
    await expect(alert).toBeFocused();
  });

  test("FR-020 generating new Variant combinations writes nothing until saving the Item draft", async () => {
    const name = `${marker}-new-variant`;
    const codes = [`M-${marker.slice(-8)}-R`, `M-${marker.slice(-8)}-B`];
    const labels = [existingOptionLabel, newOptionLabel];
    const isCreate = request => request.method() === "POST" && /\/api\/v1\/(items|skus)\/create$/u.test(request.url());
    const writes = [];
    const trackCreate = request => { if (isCreate(request)) writes.push(request); };
    page.on("request", trackCreate);
    try {
      async function openAndGenerate() {
        await page.goto("/items/new");
        await page.getByLabel("商品名稱 *").fill(name);
        await page.getByRole("button", { name: "多規格（Variant）" }).click();
        await page.getByLabel(variantAttributeName, { exact: true }).check();
        for (const label of labels) await page.getByLabel(label, { exact: true }).check();
        await page.getByRole("button", { name: "產生組合" }).click();
        for (const [index, label] of labels.entries()) {
          const row = page.getByRole("row").filter({ hasText: label });
          await expect(row).toBeVisible();
          await expect(row.getByRole("textbox").first()).toHaveValue("");
          await row.getByRole("textbox").first().fill(codes[index]);
        }
      }

      const readDraft = async () => {
        const [rows] = await database.execute(
          `SELECT i.status, i.product_type, s.sku_code, s.status AS sku_status, o.label AS option_label
             FROM items i
             LEFT JOIN item_skus s ON s.item_id = i.id
             LEFT JOIN item_sku_attribute_values v ON v.sku_id = s.id AND v.attribute_id = ?
             LEFT JOIN item_attribute_options o ON o.id = v.option_id
            WHERE i.name = ? AND i.created_by = ?
            ORDER BY s.sku_code`,
          [variantAttributeId, name, userId]
        );
        return rows;
      };

      await openAndGenerate();
      expect(await readDraft()).toEqual([]);
      page.once("dialog", dialog => dialog.accept());
      await page.getByRole("link", { name: "商品與 SKU" }).click();
      await expect(page).toHaveURL(/\/items(?:\?|$)/u);
      expect(writes).toHaveLength(0);
      expect(await readDraft()).toEqual([]);

      await openAndGenerate();
      expect(writes).toHaveLength(0);
      const saved = page.waitForResponse(response => isCreate(response.request()));
      await page.getByRole("button", { name: "儲存草稿" }).click();
      expect((await saved).status()).toBe(201);
      await expect(page).toHaveURL(/\/items(?:\?|$)/u);
      expect(writes).toHaveLength(1);
      expect(await readDraft()).toEqual([
        { status: "draft", product_type: "variant", sku_code: codes[1], sku_status: "draft", option_label: labels[1] },
        { status: "draft", product_type: "variant", sku_code: codes[0], sku_status: "draft", option_label: labels[0] }
      ]);
    } finally {
      page.off("request", trackCreate);
      await database.execute("DELETE FROM items WHERE name = ? AND created_by = ?", [name, userId]);
    }
  });

  test("UAT-004 existing Variant Item can add one unique SKU and reject duplicates", async () => {
    async function selectVariantAndUom() {
      await page.getByLabel(variantAttributeName, { exact: true }).check();
      await page.getByLabel(newOptionLabel, { exact: true }).check();
      await page.getByRole("button", { name: "產生組合" }).click();
      const row = page.getByRole("row").filter({ hasText: newOptionLabel });
      await expect(row).toBeVisible();
      const code = row.getByRole("textbox").first();
      await expect(code).toHaveValue("");
      await code.fill(manualSkuCode);
      await page.getByRole("button", { name: "產生組合" }).click();
      await expect(code).toHaveValue(manualSkuCode);
      await page.getByRole("button", { name: "新增單位" }).click();
      await page.getByLabel("單位 *").click();
      await page.getByRole("option", { name: `${variantUomName}（${variantUomCode}）` }).click();
      return row;
    }

    await page.goto(`/items/${variantItemId}`);
    await page.getByRole("button", { name: "新增 SKU" }).click();
    await expect(page).toHaveURL(`/items/${variantItemId}/skus/new`);
    await selectVariantAndUom();

    const createdResponse = page.waitForResponse(
      (candidate) => candidate.url().endsWith("/api/v1/skus/create") && candidate.request().method() === "POST"
    );
    const skuDetailResponse = page.waitForResponse(
      (candidate) => /\/api\/v1\/skus\/\d+$/.test(candidate.url()) && candidate.request().method() === "GET"
    );
    await page.getByRole("button", { name: "新增 SKU" }).last().click();
    expect((await createdResponse).status()).toBe(201);
    await expect(page).toHaveURL(new RegExp(`/items/${variantItemId}/skus/\\d+$`));
    const { data: { createdAt, updatedAt } } = await (await skuDetailResponse).json();
    const hkFormatter = new Intl.DateTimeFormat("zh-HK", {
      timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
    });
    await expect(page.locator("time").nth(0)).toHaveText(hkFormatter.format(createdAt));
    await expect(page.locator("time").nth(1)).toHaveText(hkFormatter.format(updatedAt));
    await expect(page.getByText(manualSkuCode, { exact: true }).first()).toBeVisible();

    await page.goto(`/items/${variantItemId}/skus/new`);
    const duplicateRow = await selectVariantAndUom();
    await duplicateRow.getByRole("textbox").nth(0).fill(`E2E-DUP-${marker.slice(-8)}`);
    const duplicateResponse = page.waitForResponse(
      (candidate) => candidate.url().endsWith("/api/v1/skus/create") && candidate.request().method() === "POST"
    );
    await page.getByRole("button", { name: "新增 SKU" }).last().click();
    expect((await duplicateResponse).status()).toBe(409);
    await expect(page.getByRole("alert").first()).toContainText("規格組合");
    await expect(page).toHaveURL(`/items/${variantItemId}/skus/new`);
  });

  test("FR-028 Item and SKU conflicts require a fresh read before saving and log the new price", async () => {
    const now = Date.now();
    const [item] = await database.execute(
      "INSERT INTO items (name, product_type, status, created_at, updated_at) VALUES (?, 'standard', 'draft', ?, ?)",
      [`${marker}-draft`, now, now]
    );
    try {
      const [sku] = await database.execute(
        "INSERT INTO item_skus (item_id, sku_code, sku_name, status, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?)",
        [item.insertId, `S-${marker}`, marker, now, now]
      );
      const path = `/items/${item.insertId}`;
      const save = page.getByRole("button", { name: "儲存", exact: true });
      const latest = `${marker}-latest`;
      for (const [route, label, sql, id, api] of [
        [path, "商品名稱 *", "UPDATE items SET name = ?, version = version + 1 WHERE id = ?", item.insertId, "items"],
        [`${path}/skus/${sku.insertId}`, "SKU 名稱 *", "UPDATE item_skus SET sku_name = ?, version = version + 1 WHERE id = ?", sku.insertId, "skus"]
      ]) {
        await page.goto(route);
        await page.getByRole("button", { name: "編輯", exact: true }).click();
        const name = page.getByLabel(label);
        await name.fill("保留編輯內容");
        await database.execute(sql, [latest, id]);
        const response = page.waitForResponse(r => r.url().endsWith(`/${api}/${id}/update`) && r.request().method() === "POST");
        await save.click();
        const conflict = await response;
        expect(conflict.status()).toBe(409);
        expect((await conflict.json()).error.code).toBe("VERSION_CONFLICT");
        await expect(name).toHaveValue("保留編輯內容");
        await expect(save).toBeDisabled();
        await page.getByRole("button", { name: /重新載入最新資料/ }).click();
        await expect(name).toHaveValue(latest);
        await expect(save).toBeEnabled();
      }
      await page.getByLabel("建議零售價").fill("123.4500");
      const updated = page.waitForResponse(r => r.url().endsWith(`/skus/${sku.insertId}/update`) && r.request().method() === "POST");
      await save.click();
      expect((await updated).status()).toBe(200);
      await expect(save).toBeHidden();
      await page.goto("/items/audit");
      await page.getByLabel("對象", { exact: true }).fill(latest);
      const row = page.getByRole("row").filter({ hasText: latest });
      await expect(row).toContainText("（空） → HKD 123.4500（不適用稅務口徑）");
      const [[log]] = await database.execute(
        "SELECT occurred_at FROM item_audit_logs WHERE target_type = 'sku' AND target_id = ? AND action = 'sku.update'",
        [sku.insertId]
      );
      const hkTime = new Intl.DateTimeFormat("zh-HK", {
        timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
      });
      await expect(row).toContainText(hkTime.format(Number(log.occurred_at)));
    } finally {
      await database.execute("DELETE FROM items WHERE id = ?", [item.insertId]);
    }
  });

  test.skip("UAT-005 concurrent editors and real downstream SKU references protect history", async () => {
    // TASK-043 intentionally remains pending until a real downstream consumer owns the reference contract.
  });

  test("TASK-043 developer: referenced Item delete/archive show 409 without losing state, then zero-stock archive succeeds", async () => {
    const now = Date.now();
    const [[sku]] = await database.execute("SELECT id FROM item_skus WHERE item_id = ? ORDER BY id LIMIT 1", [variantItemId]);
    const [warehouse] = await database.execute("INSERT INTO inventory_warehouses (warehouse_code, normalized_code, warehouse_name, created_at, updated_at) VALUES (?, ?, 'Item browser guard', ?, ?)",
      [`IR-${marker.slice(-8)}`, `ir-${marker.slice(-8)}`, now, now]);
    const [bin] = await database.execute("INSERT INTO inventory_bins (warehouse_id, bin_code, normalized_code, created_at, updated_at) VALUES (?, 'A', 'a', ?, ?)", [warehouse.insertId, now, now]);
    await database.execute(`INSERT INTO inventory_stock_balances (warehouse_id, bin_id, sku_id, stock_status, on_hand_quantity, created_at, updated_at)
      VALUES (?, ?, ?, 'AVAILABLE', 1, ?, ?)`, [warehouse.insertId, bin.insertId, sku.id, now, now]);
    const snapshot = async () => {
      const [items] = await database.execute("SELECT * FROM items WHERE id = ?", [variantItemId]);
      const [skus] = await database.execute("SELECT * FROM item_skus WHERE item_id = ? ORDER BY id", [variantItemId]);
      const [audits] = await database.execute("SELECT id FROM item_audit_logs WHERE actor_user_id = ? ORDER BY id", [userId]);
      return { items, skus, audits };
    };
    try {
      const setFixtureStatus = status => database.execute(
        "UPDATE items i JOIN item_skus s ON s.item_id = i.id SET i.status = ?, s.status = ? WHERE i.id = ? AND s.id = ?",
        [status, status, variantItemId, sku.id]
      );
      await setFixtureStatus("active");
      try {
        const beforeCancel = await snapshot();
        await page.goto(`/items/${variantItemId}`);
        await page.getByRole("button", { name: "停用", exact: true }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText("目前有 1 個啟用中的 SKU");
        await dialog.getByRole("button", { name: "取消", exact: true }).click();
        await expect(dialog).toBeHidden();
        expect(await snapshot()).toEqual(beforeCancel);
      } finally {
        await setFixtureStatus("draft");
      }

      const beforeRejected = await snapshot();
      for (const [label, action] of [["刪除", "delete"], ["封存", "archive"]]) {
        await page.goto(`/items/${variantItemId}`);
        await page.getByRole("button", { name: label, exact: true }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText(`${beforeRejected.skus.length} 個 SKU`);
        await dialog.getByLabel("你的密碼", { exact: true }).fill(password);
        await dialog.getByLabel("原因", { exact: true }).fill("TASK-043 developer reference guard");
        const response = page.waitForResponse(candidate => candidate.url().endsWith(`/items/${variantItemId}/${action}`) && candidate.request().method() === "POST");
        await dialog.getByRole("button", { name: label, exact: true }).click();
        const rejected = await response;
        expect(rejected.status()).toBe(409);
        expect((await rejected.json()).error.details.referenceTypes).toEqual(["inventory_stock_balances"]);
        await expect(page.getByText("這個商品仍有相依資料，無法刪除或封存", { exact: true }).last()).toBeVisible();
        await expect(page).toHaveURL(`/items/${variantItemId}`);
        const [[item]] = await database.execute("SELECT status, version FROM items WHERE id = ?", [variantItemId]);
        expect(item).toMatchObject({ status: "draft", version: 1 });
        expect(await snapshot()).toEqual(beforeRejected);
      }
      await database.execute("UPDATE inventory_stock_balances SET on_hand_quantity = 0 WHERE warehouse_id = ?", [warehouse.insertId]);
      await page.reload();
      await page.getByRole("button", { name: "封存", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("你的密碼", { exact: true }).fill(password);
      await dialog.getByLabel("原因", { exact: true }).fill("TASK-043 zero-stock archive");
      const response = page.waitForResponse(candidate => candidate.url().endsWith(`/items/${variantItemId}/archive`) && candidate.request().method() === "POST");
      await dialog.getByRole("button", { name: "封存", exact: true }).click();
      expect((await response).status()).toBe(200);
      await page.reload();
      await expect(page.getByRole("button", { name: "從封存恢復", exact: true })).toBeVisible();
      expect(unexpectedConsoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      expect(serverErrors).toEqual([]);
    } finally {
      await database.execute("DELETE FROM inventory_stock_balances WHERE warehouse_id = ?", [warehouse.insertId]);
      await database.execute("DELETE FROM inventory_bins WHERE id = ?", [bin.insertId]);
      await database.execute("DELETE FROM inventory_warehouses WHERE id = ?", [warehouse.insertId]);
    }
  });

  test("UAT-006 unreferenced Brand can be created and permanently deleted with audit reason", async () => {
    await page.goto("/items/brands");
    await page.getByRole("button", { name: "新增品牌" }).click();
    await page.getByLabel("品牌名稱").fill(brandName);
    await page.getByRole("dialog").getByRole("button", { name: "新增" }).click();
    await expect(page.getByText(brandName, { exact: true })).toBeVisible();

    await page.getByLabel(`「${brandName}」的操作`).click();
    await page.getByText("刪除", { exact: true }).last().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("原因").fill("Automated UAT cleanup");
    await dialog.getByLabel("你的密碼").fill(password);
    await dialog.getByRole("button", { name: "刪除" }).click();
    await expect(page.getByText(brandName, { exact: true })).toHaveCount(0);
  });

  test("UAT-007 UOM entry enforces code, name and symbol fields in a usable catalogue flow", async () => {
    const suffix = marker.slice(-4).toUpperCase();
    const code = `E2E${suffix}`;
    const name = `${marker}-unit`;
    await page.goto("/items/uoms");
    await page.getByRole("button", { name: "新增單位" }).click();
    await page.getByLabel("代碼").fill(code);
    await page.getByLabel("名稱").fill(name);
    await page.getByLabel("簡寫").fill("ea");
    await page.getByRole("dialog").getByRole("button", { name: "新增" }).click();
    await expect(page.getByText(code, { exact: true })).toBeVisible();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
  });

  test("UAT-008 price entry communicates fixed HKD and tax-not-applicable semantics", async () => {
    await page.goto("/items/new");
    const price = page.getByLabel("建議零售價");
    await expect(price).toBeVisible();
    await price.fill("123.4500");
    await expect(price).toHaveValue("123.4500");
    await expect(page.getByText("HK$")).toBeVisible();
    await expect(page.getByText("（不適用稅務口徑）", { exact: true })).toBeVisible();
    await expect(page.getByText("（未稅）")).toHaveCount(0);
  });

  test("UAT-009 template and filtered SKU export complete as browser downloads", async () => {
    await page.goto("/items/imports");
    const templateHelp = page.getByText("CSV 範本 v1 欄位說明與範例", { exact: true });
    await templateHelp.focus();
    await templateHelp.press("Enter");
    await expect(page.locator("details[open]")).toContainText("expectedSkuVersion");
    await expect(page.locator("details[open] pre")).toContainText(",,CAN01,");
    const templateDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "下載範本" }).click();
    expect((await templateDownload).suggestedFilename()).toBe("item-import-template-v1.csv");

    const exportDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "匯出 CSV" }).click();
    await expect((await exportDownload).suggestedFilename()).toMatch(/^sku-export-\d+\.csv$/);
  });

  test("UAT-010 audit search exposes the Item manager's catalog changes", async () => {
    await page.goto("/items/audit");
    await page.getByLabel("操作者").fill(username);
    const brandRows = page.getByRole("row").filter({
      has: page.getByRole("cell", { name: `brand/${brandName}`, exact: true })
    });
    await expect(brandRows.getByText("新增品牌", { exact: true })).toBeVisible();
    const deleted = brandRows.filter({ has: page.getByText("刪除品牌", { exact: true }) });
    await expect(deleted.getByText("刪除品牌", { exact: true })).toBeVisible();
    await expect(deleted.getByText("Automated UAT cleanup", { exact: true })).toBeVisible();
  });

  test("UAT-011 item.mgmt-only role can reach every Item surface and no User Management surface", async ({ browser, baseURL }) => {
    const anonymous = await browser.newContext({ baseURL });
    try {
      const visitor = await anonymous.newPage();
      for (const path of ["/items", "/items/audit"]) {
        await visitor.goto(path);
        await expect(visitor).toHaveURL(/\/login(?:[?#]|$)/u);
        await expect(visitor.getByRole("button", { name: "登入" })).toBeVisible();
      }
    } finally {
      await anonymous.close();
    }

    for (const label of ["商品與 SKU", "分類", "品牌", "計量單位", "商品屬性", "匯入／匯出", "商品變更紀錄"]) {
      await expect(page.getByRole("link", { name: label })).toBeVisible();
    }
    await expect(page.getByRole("link", { name: "使用者" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "角色" })).toHaveCount(0);
  });

  test("UAT-012 keyboard focus, dirty-state protection, console and network remain usable", async () => {
    await page.goto("/items/new");
    const name = page.getByLabel("商品名稱 *");
    await name.focus();
    await expect(name).toBeFocused();
    await name.fill(`${marker}-dirty`);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("link", { name: "商品與 SKU" }).click();
    await expect(page).toHaveURL(/\/items(?:\?|$)/);
    expect(failedRequests).toEqual([]);
    expect(serverErrors).toEqual([]);
    expect(unexpectedConsoleErrors).toEqual([]);
  });

  test.skip("UAT-015 staging release journey and owner sign-off", async () => {
    // Local MySQL is not the approved staging-like DR/release environment, and automation cannot grant business sign-off.
  });
});
