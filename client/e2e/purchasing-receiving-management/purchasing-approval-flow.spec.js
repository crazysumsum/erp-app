// Purchase-order approval flow through the real UI (the former C3 scenario as an ordinary spec):
// U3 turns approval on, U1 creates/submits two POs and withdraws + resubmits one, U2 approves A through a lost
// response and an idempotent replay, then rejects B. U1 receives A and confirms the stock increase.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import mysql from "mysql2/promise";
import { createApplication } from "../../../server/src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../../server/src/framework/configuration/applicationConfiguration.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../server");
const run = Date.now().toString(36);
const PASSWORD_INVALID = "請確認你目前的密碼";
const orderDate = "2025-10-01";
const supplierCode = `PW-SUP-${run}`.toUpperCase();
const packBarcode = `00PW${run}`;
const packCode = `BOX${run.toUpperCase()}`;
const skuCode = `PW-SKU-${run}`.toUpperCase();
const warehouseCode = `PW-WH-${run}`.toUpperCase();
const binCode = "PW-01";
const secondWarehouseCode = warehouseCode + "-2";
const secondBinCode = "PW-02";
const inactiveBinCode = "PW-OLD";
const paymentTermCode = "PW" + run.toUpperCase();
const paymentTermName = "PW Net 30";
const notesLiteral = "<em>採購備註應為純文字</em>";
const lotNumber = `PW-LOT-${run}`;
const users = Object.fromEntries(["U1", "U2", "U3"].map((k) => [k, {
  username: `pw-${k.toLowerCase()}-${run}`, name: `PW ${k} ${run}`, password: `Pw-${k}-${run}-Aa1!`, wrongPassword: `Wrong-${k}-${run}-Aa1!`
}]));
const R = { R1: "E2E 開啟採購審批", R5: "E2E 撤回重交", R11: "E2E 拒絕測試" };

let db, app, skuId, originalApproval;
const po = {};

const createUser = (username, name, password) =>
  execFileSync(process.execPath, ["scripts/createUser.js", username, "--name", name], { cwd: serverDir, input: `${password}\n`, stdio: ["pipe", "ignore", "inherit"] });

test.beforeAll(async () => {
  db = await mysql.createConnection({
    host: process.env.DB_HOST || "127.0.0.1", port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || "erp_user",
    password: process.env.DB_PASSWORD || "", database: process.env.DB_NAME || "erp_dev", socketPath: process.env.DB_SOCKET_PATH || undefined
  });
  const now = Date.now();
  // The first account on an empty database becomes system-admin; keep that away from the three actors.
  createUser(`pw-boot-${run}`, `PW Boot ${run}`, `Pw-boot-${run}-Aa1!`);
  await db.execute("UPDATE users SET status = 'disabled' WHERE username = ?", [`pw-boot-${run}`]);
  for (const u of Object.values(users)) createUser(u.username, u.name, u.password);
  for (const [key, perms] of [["U1", ["purchasing.view", "purchasing.mgmt", "receiving.operation", "inventory.view", "inventory.adjust"]], ["U2", ["purchasing.view", "purchasing.approval"]], ["U3", ["purchasing.settings"]]]) {
    const [role] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [`pw-${key.toLowerCase()}-${run}`, now]);
    await db.query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name IN (?)", [role.insertId, perms]);
    await db.execute("INSERT INTO user_roles (user_id, role_id) SELECT id, ? FROM users WHERE username = ?", [role.insertId, users[key].username]);
  }
  // U3 turns approval on. Preserve the original switch for other suites sharing this test database.
  const [[settings]] = await db.execute("SELECT require_po_approval FROM purchasing_settings WHERE id = 1");
  originalApproval = settings.require_po_approval;
  await db.execute("UPDATE purchasing_settings SET require_po_approval = 0 WHERE id = 1");
  const ins = async (table, row) => (await db.query(`INSERT INTO ${table} SET ?`, [row]))[0].insertId;
  const paymentTermId = await ins("payment_terms", { code: paymentTermCode, code_key: paymentTermCode.toLowerCase(), name: paymentTermName,
    calculation_type: "NET_DAYS", due_days: 30, status: "ACTIVE", version: 1, created_at: now, updated_at: now });
  const vendorId = await ins("suppliers", { supplier_code: supplierCode, supplier_code_key: supplierCode.toLowerCase(), supplier_name: `PW Supplier ${run}`,
    display_name: `PW Supplier ${run}`, supplier_name_key: `pw supplier ${run}`, default_currency_code: "HKD", default_payment_term_id: paymentTermId, status: "active", created_at: now, updated_at: now });
  for (const [street, primary] of [["1 Main Road", 1], ["2 Side Road", 0]]) {
    const addressId = await ins("supplier_addresses", { supplier_id: vendorId, label: street, address_line1: street, city: "Hong Kong",
      country_code: "HK", created_at: now, updated_at: now });
    await ins("supplier_address_purposes", { supplier_id: vendorId, address_id: addressId, purpose_code: "ordering", is_primary: primary,
      created_at: now, updated_at: now });
  }
  const [[each]] = await db.execute("SELECT id FROM item_uoms WHERE code = 'EA' AND status = 'active'");
  const eachId = each?.id ?? await ins("item_uoms", { code: "EA", name: "Each", status: "active", created_at: now, updated_at: now });
  const packId = await ins("item_uoms", { code: packCode, name: "Box", status: "active", created_at: now, updated_at: now });
  const itemId = await ins("items", { name: `PW Item ${run}`, status: "active", created_at: now, updated_at: now });
  const uomId = await ins("item_uoms", { code: `PW${run}`.toUpperCase().slice(0, 20), name: "EA", status: "active", created_at: now, updated_at: now });
  skuId = await ins("item_skus", { item_id: itemId, sku_code: skuCode, sku_name: `PW SKU ${run}`, status: "active", tracking_policy: "batch",
    purchasable: 1, inventory_tracked: 1, min_receipt_life_days: 30, created_at: now, updated_at: now });
  await ins("item_sku_uoms", { sku_id: skuId, uom_id: eachId, to_base_factor: 1, is_base: 1, created_at: now, updated_at: now });
  await ins("item_sku_uoms", { sku_id: skuId, uom_id: uomId, to_base_factor: 1, is_default_purchase: 1, created_at: now, updated_at: now });
  const packMapping = await ins("item_sku_uoms", { sku_id: skuId, uom_id: packId, to_base_factor: 100, created_at: now, updated_at: now });
  await ins("item_sku_barcodes", { sku_id: skuId, sku_uom_id: packMapping, barcode: packBarcode, normalized_barcode: packBarcode,
    barcode_type: "internal", is_primary: 1, created_at: now, updated_at: now });
  const warehouseId = await ins("inventory_warehouses", { warehouse_code: warehouseCode, normalized_code: warehouseCode.toLowerCase(), warehouse_name: `PW Warehouse ${run}`, created_at: now, updated_at: now });
  await ins("inventory_bins", { warehouse_id: warehouseId, bin_code: binCode, normalized_code: binCode.toLowerCase(), created_at: now, updated_at: now });
  const secondWarehouseId = await ins("inventory_warehouses", { warehouse_code: secondWarehouseCode,
    normalized_code: secondWarehouseCode.toLowerCase(), warehouse_name: "PW Second Warehouse", created_at: now, updated_at: now });
  await ins("inventory_bins", { warehouse_id: secondWarehouseId, bin_code: secondBinCode, normalized_code: secondBinCode.toLowerCase(), created_at: now, updated_at: now });
  await ins("inventory_bins", { warehouse_id: secondWarehouseId, bin_code: inactiveBinCode, normalized_code: inactiveBinCode.toLowerCase(),
    status: "INACTIVE", created_at: now, updated_at: now });


  // The real API in-process (fulfillment p1 style); its database settings come from DB_* through the default source.
  const source = defaultConfigurationSource();
  app = await createApplication({ serviceDiscoveryOptions: { additionalModuleUrls: [
    new URL("../../../server/src/modules/businessMaster/BusinessMasterService.js", import.meta.url).href,
    new URL("../../../server/src/modules/supplier/SupplierProviderServices.js", import.meta.url).href
  ] }, configurationSource: { ...source,
    application: { ...source.application, host: "127.0.0.1", port: Number(process.env.PURCHASING_TEST_API_PORT) },
    security: { ...source.security, cors: { ...source.security.cors, allowedOrigins: `http://127.0.0.1:${process.env.PURCHASING_TEST_CLIENT_PORT}` } },
    scheduler: { ...source.scheduler, jobs: { ...source.scheduler.jobs, "sales.backorderAllocate": { enabled: false }, "sales.importWorker": { enabled: false },
      "sales.quotationExpire": { enabled: false }, "sales.confirmationRecovery": { enabled: false } } } } });
  await app.start();
});

test.afterAll(async () => {
  try {
    await app?.shutdown("purchasing_approval_browser_complete");
  } finally {
    try {
      if (originalApproval !== undefined) {
        await db.execute("UPDATE purchasing_settings SET require_po_approval = ? WHERE id = 1", [originalApproval]);
      }
    } finally {
      await db?.end();
    }
  }
});

/** A fresh context per actor; uncaught errors and console errors are collected. The expected 403s and the deliberately
 * aborted approve log only "Failed to load resource", which is excluded. */
const browserErrors = [];
async function actorPage(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) browserErrors.push(`console: ${m.text()}`); });
  return { context, page };
}

async function expectResponsiveWidths(page, content, label) {
  const original = page.viewportSize();
  try {
    for (const width of [375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: original.height });
      await expect(content).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        { message: `${label} at ${width}px` }).toBeLessThanOrEqual(0);
    }
  } finally {
    await page.setViewportSize(original);
  }
}

/** Each actor uses its own context; the first login lands on the device-pending page, approveDevice.js approves it. */
async function login(page, u) {
  await page.goto("/login");
  for (const pending of [true, false]) {
    await page.getByLabel("帳號", { exact: true }).fill(u.username);
    await page.getByLabel("密碼", { exact: true }).fill(u.password);
    await page.getByRole("button", { name: "登入", exact: true }).click();
    if (!pending) break;
    await page.waitForURL("**/device/pending");
    const [rows] = await db.execute("SELECT d.id FROM user_devices d JOIN users u ON u.id = d.user_id WHERE u.username = ? AND d.status = 'pending'", [u.username]);
    expect(rows).toHaveLength(1);
    execFileSync(process.execPath, ["scripts/approveDevice.js", String(rows[0].id)], { cwd: serverDir, stdio: ["ignore", "ignore", "inherit"] });
    await page.getByRole("button", { name: "返回登入", exact: true }).click();
    await page.waitForURL("**/login");
  }
  await page.waitForURL((url) => url.pathname === "/");
}

const menu = (page, title) => page.getByRole("link", { name: title, exact: true });
const response = (page, method, pathname) => page.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname === pathname);
const lookupFilled = (page, kind, q) => page.waitForResponse((r) => {
  const u = new URL(r.url());
  return u.pathname === `/api/v1/purchasing-lookups/${kind}` && u.searchParams.get("q") === q;
});
/** The field carrying this aria-label shows no loading spinner (QSelect has applied its latest result). */
const fieldSettled = (page, label) => page.waitForFunction((l) => {
  const field = document.querySelector(`[aria-label="${CSS.escape(l)}"]`)?.closest(".q-field");
  return !!field && !field.querySelector(".q-spinner");
}, label);

async function pickLookup(page, { label, kind, text, optionPrefix, defaults }) {
  const select = page.getByLabel(label, { exact: true });
  const opened = lookupFilled(page, kind, "");
  await select.click();
  await opened;
  await fieldSettled(page, label);
  const filled = lookupFilled(page, kind, text);
  await select.fill(text);
  const body = await (await filled).json();
  expect(body?.data?.items?.length ?? body?.data?.length).toBe(1);
  await fieldSettled(page, label);
  const option = page.getByRole("option", { name: new RegExp(`^${optionPrefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u") });
  await expect(option).toHaveCount(1);
  await option.click();
  if (defaults) await expect(page.getByText(/^HKD — /u).first()).toBeVisible();   // supplier defaults applied
}

async function createPo(page, key) {
  await menu(page, "採購單").click();
  const add = page.getByRole("link", { name: "新增採購單" }).or(page.getByRole("button", { name: "新增採購單" }));
  await add.click();
  await page.waitForURL("**/purchasing/purchase-orders/new");
  await pickLookup(page, { label: "供應商 *", kind: "suppliers", text: supplierCode, optionPrefix: `${supplierCode} — `, defaults: true });
  if (key === "A") {
    await expect(page.getByTestId("ordering-address")).toContainText("1 Main Road");
    const lookup = page.waitForResponse((result) => result.request().method() === "GET"
      && /^\/api\/v1\/purchasing-lookups\/suppliers\/\d+\/ordering-addresses$/u.test(new URL(result.url()).pathname));
    await page.getByRole("button", { name: "選擇訂購地址" }).click();
    expect((await lookup).status()).toBe(200);
    await page.getByRole("button", { name: /2 Side Road/u }).click();
    await expect(page.getByTestId("ordering-address")).toContainText("2 Side Road");
  }
  const date = page.getByLabel("訂單日期 *", { exact: true });
  await date.fill(orderDate);
  await expect(date).toHaveValue(orderDate);
  if (key === "A") await page.getByLabel("預計交期（選填）", { exact: true }).fill(orderDate);
  else await page.locator("label.q-field").filter({ hasText: "付款條款（選填）" })
    .getByRole("button", { name: "清除", exact: true }).click();
  await pickLookup(page, { label: "搜尋貨品", kind: "skus", text: skuCode, optionPrefix: `${skuCode} — ` });
  await page.getByRole("button", { name: "新增明細", exact: true }).click();
  await page.getByLabel("數量 1 *", { exact: true }).fill(key === "A" ? "2" : "1");
  await page.getByLabel("單價 1 *", { exact: true }).fill(key === "A" ? "2.5025" : "2.50");
  if (key === "A") {
    await pickLookup(page, { label: "搜尋貨品", kind: "skus", text: skuCode, optionPrefix: `${skuCode} — ` });
    await page.getByLabel("採購單位", { exact: true }).click();
    await page.getByRole("option", { name: `${packCode} — Box（1 = 100 EA）`, exact: true }).click();
    await page.getByRole("button", { name: "新增明細", exact: true }).click();
    await page.getByLabel("數量 2 *", { exact: true }).fill("0.07");
    await page.getByLabel("單價 2 *", { exact: true }).fill("0");
    await page.getByLabel("零價原因 2 *", { exact: true }).fill("供應商免費提供樣品");
    await page.getByLabel("備註", { exact: true }).fill(notesLiteral);
  }
  const created = response(page, "POST", "/api/v1/purchase-orders/create");
  await page.getByRole("button", { name: "儲存草稿", exact: true }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  const { data } = await res.json();
  expect(data).toMatchObject({ status: "DRAFT", version: 1, replayed: false });
  po[key] = { id: data.id, number: data.number };
  await page.waitForURL(`**/purchasing/purchase-orders/${data.id}/edit`);
  await expect(page.getByTestId("ordering-address")).toContainText(key === "A" ? "2 Side Road" : "1 Main Road");
}

const inactiveBanner = (page, count) => page.getByRole("alert").filter({ hasText: `本單有 ${count} 行 SKU 已停用，詳見下方標示。` });
const draftWarning = "此 SKU 已停用：請移除此行，或取消整張單據。";
const receiptWarning = "此 SKU 已停用：如仍要收貨，須填寫貨品例外原因";

async function withInactiveSku(page, check, parent = false) {
  const sql = parent ? "UPDATE items SET status = ? WHERE id = (SELECT item_id FROM item_skus WHERE id = ?)"
    : "UPDATE item_skus SET status = ? WHERE id = ?";
  await db.execute(sql, [parent ? "draft" : "inactive", skuId]);
  try {
    await page.reload();
    await check();
  } finally {
    await db.execute(sql, ["active", skuId]);
  }
  await page.reload();
}

async function submitPo(page, key) {
  const { id } = po[key];
  await page.getByRole("button", { name: "提交", exact: true }).click();
  await page.getByLabel("審批人 *", { exact: true }).click();
  await page.getByRole("option", { name: users.U2.name, exact: true }).click();
  const submitted = response(page, "POST", `/api/v1/purchase-orders/${id}/submit`);
  await page.getByRole("button", { name: "提交審批", exact: true }).click();
  const res = await submitted;
  expect(res.status()).toBe(200);
  expect((await res.json()).data).toMatchObject({ status: "PENDING_APPROVAL", outcome: "PENDING_APPROVAL", replayed: false });
  await page.waitForURL(`**/purchasing/purchase-orders/${id}`);
}

/** A rejected command renders the server's message and the button is usable again. */
async function failedSettled(page, alertText, button) {
  await expect(page.getByRole("alert").filter({ hasText: alertText }).first()).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(button.locator(".q-spinner")).toHaveCount(0);
}

test("PO approval and receipt: settings, submit, withdraw/resubmit, approve through a lost response, reject, post stock", async ({ browser }) => {
  // U3: a wrong password is rejected and the reason is kept; the right password turns approval on.
  let { context, page } = await actorPage(browser);
  await login(page, users.U3);
  await menu(page, "採購設定").click();
  await expect(page.getByRole("heading", { level: 2, name: "採購單審批", exact: true })).toBeVisible();
  const save = page.getByRole("button", { name: "儲存設定" });
  await page.getByRole("switch", { name: "提交採購單時需要審批" }).click();
  await page.getByLabel("變更原因 *", { exact: true }).fill(R.R1);
  await page.getByLabel("密碼 *", { exact: true }).fill(users.U3.wrongPassword);
  let pending = response(page, "POST", "/api/v1/purchasing-settings/update");
  await save.click();
  expect((await pending).status()).toBe(403);
  await failedSettled(page, PASSWORD_INVALID, save);
  await expect(page.getByLabel("變更原因 *", { exact: true })).toHaveValue(R.R1);
  await page.getByLabel("密碼 *", { exact: true }).fill(users.U3.password);
  pending = response(page, "POST", "/api/v1/purchasing-settings/update");
  await save.click();
  let res = await pending;
  expect(res.status()).toBe(200);
  expect((await res.json()).data).toMatchObject({ requirePoApproval: true, replayed: false });
  await context.close();

  // U1: create and submit A and B, withdraw B back to draft, resubmit B.
  ({ context, page } = await actorPage(browser));
  await login(page, users.U1);
  await createPo(page, "A");
  await test.step("FR-035: count draft lines, allow removal and prevent submission until active", async () => {
    const submit = page.getByRole("button", { name: "提交", exact: true });
    await expect(submit).toBeEnabled();
    await withInactiveSku(page, async () => {
      await expect(inactiveBanner(page, 2)).toBeVisible();
      await expect(page.getByTestId("po-line").filter({ hasText: draftWarning })).toHaveCount(2);
      await expect(submit).toBeDisabled();
      await expect(page.getByText("有不可用的 SKU，無法提交。")).toBeVisible();
      await expect(page.getByRole("button", { name: "儲存草稿" })).toBeEnabled();
      await page.getByRole("button", { name: "刪除明細 1" }).click();
      await expect(inactiveBanner(page, 1)).toBeVisible();
      await page.getByRole("button", { name: "刪除明細 1" }).click();
      await expect(inactiveBanner(page, 1)).toHaveCount(0);
      await expect(submit).toBeDisabled();
    });
    await expect(submit).toBeEnabled();
    await expect(inactiveBanner(page, 2)).toHaveCount(0);
    await expect(page.getByText(draftWarning)).toHaveCount(0);
  });
  await submitPo(page, "A");
  await createPo(page, "B");
  await submitPo(page, "B");
  await page.getByRole("button", { name: "撤回審批", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill(R.R5);
  pending = response(page, "POST", `/api/v1/purchase-orders/${po.B.id}/approval/withdraw`);
  await dialog.getByRole("button", { name: "撤回", exact: true }).click();
  res = await pending;
  expect(res.status()).toBe(200);
  expect((await res.json()).data).toMatchObject({ status: "DRAFT", replayed: false });
  await page.getByRole("button", { name: "編輯草稿" }).or(page.getByRole("link", { name: "編輯草稿" })).click();
  await page.waitForURL(`**/purchasing/purchase-orders/${po.B.id}/edit`);
  await submitPo(page, "B");
  const buyer = { context, page };

  // U2: approve A. #7 wrong password; #8 the server commits but the response is lost; #9 wrong password while
  // uncertain; #10 the same request replays the committed decision. Then reject B.
  ({ context, page } = await actorPage(browser));
  await login(page, users.U2);
  await menu(page, "待我審批").click();
  await page.getByRole("link", { name: `處理 ${po.A.number}`, exact: true }).or(page.getByRole("button", { name: `處理 ${po.A.number}`, exact: true })).click();
  await expect(page.getByRole("heading", { level: 2, name: "審批快照", exact: true })).toBeVisible();
  const approvalSnapshot = page.getByTestId("po-approval-snapshot");
  await expect(approvalSnapshot.getByText(`${paymentTermCode} — ${paymentTermName}`, { exact: true })).toBeVisible();
  await expect(approvalSnapshot.getByText("HKD 5.01／5.01", { exact: true })).toBeVisible();
  await expect(approvalSnapshot.getByText("2.5025", { exact: true })).toBeVisible();
  await expect(approvalSnapshot.getByText(orderDate, { exact: true })).toHaveCount(2);
  await expect(approvalSnapshot.getByRole("listitem").filter({ hasText: "有零價明細" })).toBeVisible();
  await expect(approvalSnapshot.getByText("零價：供應商免費提供樣品", { exact: true })).toBeVisible();
  await expect(approvalSnapshot.getByText(`2 PW${run.toUpperCase()}`, { exact: true }).first()).toBeVisible();
  await expect(approvalSnapshot.getByText(notesLiteral, { exact: true })).toBeVisible();
  await expect(approvalSnapshot.locator("em")).toHaveCount(0);

  await expect(page.getByRole("heading", { level: 2, name: "審批決定", exact: true })).toBeVisible();

  // Focus order through the decision form: reason, password, 批准, 拒絕.
  const reason = page.getByLabel("原因（批准選填，拒絕必填）", { exact: true });
  await reason.focus();
  const focused = [];
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press("Tab");
    focused.push(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim() || ""));
  }
  expect(focused[0]).toMatch(/密碼/u);
  expect(focused[1]).toMatch(/批准/u);
  expect(focused[2]).toMatch(/拒絕/u);

  const approveButton = page.getByRole("button", { name: "批准", exact: true });
  const rejectButton = page.getByRole("button", { name: "拒絕", exact: true });
  await test.step("FR-035: inactive parent item prevents approval but allows rejection", async () => {
    await withInactiveSku(page, async () => {
      await expect(inactiveBanner(page, 2)).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: draftWarning })).toHaveCount(2);
      await expect(approveButton).toBeDisabled();
      await expect(page.getByText("有不可用的 SKU，無法批准。")).toBeVisible();
      await expect(rejectButton).toBeEnabled();
    }, true);
    await expect(approveButton).toBeEnabled();
  });
  const approvePath = `/api/v1/purchase-orders/${po.A.id}/approval/approve`;
  const password = page.getByLabel("密碼 *", { exact: true });

  await password.fill(users.U2.wrongPassword);                                         // #7
  pending = response(page, "POST", approvePath);
  await approveButton.click();
  expect((await pending).status()).toBe(403);
  await failedSettled(page, PASSWORD_INVALID, approveButton);

  let committed;                                                                       // #8
  await page.route((url) => url.pathname === approvePath, async (route) => {
    const real = await route.fetch();
    committed = { status: real.status(), body: await real.json() };
    await route.abort("failed");
  }, { times: 1 });
  await password.fill(users.U2.password);
  const lost = page.waitForEvent("requestfailed", (r) => new URL(r.url()).pathname === approvePath);
  await approveButton.click();
  await lost;
  expect(committed.status).toBe(200);
  expect(committed.body.data).toMatchObject({ id: po.A.id, status: "CONFIRMED", replayed: false });
  await expect(page.getByRole("alert").first()).toBeVisible();                       // rendered as uncertain
  await expect(rejectButton).toBeDisabled();                                           // reject locked to the uncertain approve

  await password.fill(users.U2.wrongPassword);                                         // #9
  pending = response(page, "POST", approvePath);
  await approveButton.click();
  expect((await pending).status()).toBe(403);
  await failedSettled(page, PASSWORD_INVALID, approveButton);

  await password.fill(users.U2.password);                                              // #10
  pending = response(page, "POST", approvePath);
  await approveButton.click();
  res = await pending;
  expect(res.status()).toBe(200);
  // The HTTP idempotency layer resends the stored response unchanged (body replayed:false included) and marks the
  // replay with a header (IdempotencyService.sendReplay); the service-level replayed:true never reaches HTTP here.
  expect(res.headers()["idempotency-replayed"]).toBe("true");
  expect((await res.json()).data).toEqual(committed.body.data);
  // Uncertainty resolved. On success the page reloads; the PO is now CONFIRMED, so the approval panel (and its reject
  // button) is removed by design. Waiting for that button to become enabled raced the reload, so assert the settled result.
  await expect(page.getByText("已確認", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "審批決定", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("po-detached-decision")).toHaveCount(0);

  await menu(page, "待我審批").click();                                               // #11
  await page.getByRole("link", { name: `處理 ${po.B.number}`, exact: true }).or(page.getByRole("button", { name: `處理 ${po.B.number}`, exact: true })).click();
  await expect(page.getByTestId("po-approval-snapshot").getByRole("listitem")
    .filter({ hasText: "未選擇付款條款" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "審批決定", exact: true })).toBeVisible();
  await reason.fill(R.R11);
  await password.fill(users.U2.password);
  pending = response(page, "POST", `/api/v1/purchase-orders/${po.B.id}/approval/reject`);
  await rejectButton.click();
  res = await pending;
  expect(res.status()).toBe(200);
  expect((await res.json()).data).toMatchObject({ status: "DRAFT", replayed: false });

  await menu(page, "採購單").click();
  const outstandingPath = "/api/v1/purchase-orders/outstanding";
  pending = response(page, "GET", outstandingPath);
  await page.getByRole("link", { name: "未收採購單", exact: true }).click();
  expect((await pending).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "未收採購單", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "新增採購單" })).toHaveCount(0);
  const approvedOrder = page.getByRole("row").filter({ hasText: po.A.number });
  const sku = page.getByRole("combobox", { name: "SKU ID" });
  await sku.fill(String(skuId));
  await sku.press("Enter");

  for (const [label, value] of [["已逾期", "true"], ["未逾期", "false"]]) {
    await page.getByRole("combobox", { name: "逾期狀態" }).click();
    await page.getByRole("option", { name: label, exact: true }).click();
    pending = page.waitForResponse((result) => {
      const url = new URL(result.url());
      return url.pathname === outstandingPath && url.searchParams.get("overdue") === value && url.searchParams.get("skuId") === String(skuId);
    });
    await page.getByRole("button", { name: "搜尋", exact: true }).click();
    expect((await pending).status()).toBe(200);
    if (value === "true") {
      await expect(approvedOrder).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: po.B.number })).toHaveCount(0);
    }
  }
  await expect(page.getByText("沒有符合條件的採購單；請調整搜尋條件。", { exact: true })).toBeVisible();
  await context.close();

  // U1: receipt of the approved PO must post the base quantity exactly once.
  ({ context, page } = buyer);
  const unexpectedResponses = [], unsafeUrls = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if ([...url.searchParams.keys()].some((key) => /password|token|internalpath/iu.test(key))) unsafeUrls.push(url.pathname);
  });
  page.on("response", (result) => {
    const route = new URL(result.url()).pathname;
    if (route.startsWith("/api/") && result.status() >= 400) unexpectedResponses.push(`${result.status()} ${route}`);
  });
  const onHand = async () => {
    const [[{ quantity }]] = await db.execute("SELECT COALESCE(SUM(on_hand_quantity), 0) AS quantity FROM inventory_stock_balances WHERE sku_id = ?", [skuId]);
    return Number(quantity);
  };
  const movementCount = async () => {
    const [[{ count }]] = await db.execute("SELECT COUNT(*) AS count FROM inventory_movements WHERE sku_id = ?", [skuId]);
    return Number(count);
  };
  expect(await onHand()).toBe(0);
  const orderPath = `/purchasing/purchase-orders/${po.A.id}`;
  await page.goto(orderPath);
  const orderReceipts = page.getByTestId("po-receipts");
  await expect(orderReceipts.getByText(/^批准：/u)).toBeVisible();
  await expect(page.getByRole("region", { name: "審批歷程" }).getByText("已批准", { exact: true })).toBeVisible();
  await expectResponsiveWidths(page, orderReceipts, "Purchase order details");
  await test.step("FR-035: confirmed order keeps receipt, withdrawal and cancellation available", async () => {
    await withInactiveSku(page, async () => {
      await expect(inactiveBanner(page, 2)).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: receiptWarning + "；不再收貨請撤回確認或取消採購單。" })).toHaveCount(2);
      await expect(orderReceipts.getByRole("link", { name: "建立收貨單" })).toBeEnabled();
      for (const name of ["撤回確認", "取消採購單"]) await expect(page.getByRole("button", { name, exact: true })).toBeEnabled();
    });
  });
  const deliveryNote = `PW-DN-${run}`;
  const createReceipt = async () => {
    await orderReceipts.getByRole("link", { name: "建立收貨單" }).click();
    await expect(page.getByLabel("採購單 *", { exact: true })).toHaveValue(`${po.A.number} — PW Supplier ${run}`);
    await page.getByLabel(/送貨單號/u).fill(deliveryNote);
    const created = response(page, "POST", "/api/v1/goods-receipts/create");
    const edited = page.waitForResponse((result) => result.request().method() === "GET" &&
      /^\/api\/v1\/goods-receipts\/\d+$/u.test(new URL(result.url()).pathname));
    await page.getByRole("button", { name: "建立收貨單", exact: true }).click();
    const received = await created;
    expect(received.status()).toBe(201);
    const { data } = await received.json();
    await page.waitForURL(`**/purchasing/goods-receipts/${data.id}/edit`);
    return { ...data, expiryPreview: (await (await edited).json()).data.expiryPreview };
  };
  const firstDraft = await createReceipt();
  const history = await page.goBack();
  expect(history?.ok() ?? true).toBe(true);
  await page.waitForURL(`**${orderPath}`);
  const receipt = await createReceipt();
  const receiptPath = `/purchasing/goods-receipts/${receipt.id}`;
  const duplicateWarning = "同一供應商近 90 天已有 1 張收貨單使用相同送貨單號。";
  const warning = page.getByRole("alert").filter({ hasText: duplicateWarning });
  await expect(warning).toBeVisible();
  await warning.getByRole("button", { name: "關閉", exact: true }).click();
  await expect(warning).toHaveCount(0);

  const scan = async (code) => {
    const barcode = page.getByRole("textbox", { name: "掃描條碼" });
    await barcode.fill(code);
    const lookup = response(page, "GET", `/api/v1/receiving-lookups/purchase-orders/${po.A.id}/barcode`);
    await barcode.press("Enter");
    const result = await lookup;
    expect(result.status()).toBe(200);
    expect(new URL(result.url()).searchParams.get("barcode")).toBe(code);
  };
  await test.step("FR-065: require a choice for the same SKU, use the scanned pack and leave quantity blank", async () => {
    await scan(packBarcode.slice(1));
    await expect(page.getByRole("status").filter({ hasText: "找不到條碼" })).toBeVisible();
    await scan(packBarcode);
    const choose = page.getByRole("button", { name: /選取第 2 行/u });
    await expect(choose).toBeVisible();
    const scanned = page.getByTestId("receipt-line-0");
    await expect(scanned).toHaveCount(0);
    await choose.click();
    await expect(scanned.getByText(`${packCode}（× 100）`, { exact: true })).toBeVisible();
    await expect(scanned.getByLabel("數量 *", { exact: true })).toHaveValue("");
    await scanned.getByRole("button", { name: "移除此行" }).click();
  });
  const lineSearch = page.getByRole("textbox", { name: "搜尋 SKU Code 或行號" });
  await lineSearch.fill("UNKNOWN-SKU");
  await lineSearch.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "找不到符合條件的可收貨採購單行" })).toBeVisible();
  await expect(page.getByTestId("receipt-line-0")).toHaveCount(0);
  await lineSearch.fill(skuCode);
  await lineSearch.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "找到 2 個可收貨採購單行，請手動選擇" })).toBeVisible();
  await expect(page.getByTestId("receipt-line-0")).toHaveCount(0);
  await page.getByLabel("加入採購單行", { exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.getByRole("option", { name: /第 2 行/u }).click();
  const selected = page.getByTestId("receipt-line-0");
  await expect(selected.getByRole("heading", { name: /^第 2 行/u })).toBeVisible();
  const confirmPath = `/api/v1/goods-receipts/${receipt.id}/confirm`;
  const openConfirmation = page.getByRole("button", { name: "確認收貨並入庫", exact: true });
  const receiptSummary = page.getByRole("dialog", { name: "確認收貨並入庫", exact: true });
  const dateAfter = (days) => new Date(Date.parse(receipt.expiryPreview.date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
  const reviewAndCancel = async (checkSummary) => {
    const writes = [];
    const recordWrite = (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && [confirmPath, `/api/v1/goods-receipts/${receipt.id}/update`].includes(path)) writes.push(path);
    };
    page.on("request", recordWrite);
    try {
      // A closing Quasar menu can still focus its field after the listbox disappears.
      // Wait for portal teardown so that queued focus cannot steal focus after Cancel.
      await expect(page.locator('[id^="q-portal--menu--"]')).toHaveCount(0);
      await openConfirmation.click();
      await expect(receiptSummary).toBeVisible();
      await checkSummary();
      const cancel = receiptSummary.getByRole("button", { name: "取消" });
      await expect(cancel).toBeFocused();
      await cancel.click();
      await expect(receiptSummary).toBeHidden();
      await expect(openConfirmation).toBeEnabled();
      await expect(openConfirmation).toBeFocused();
      expect(writes).toEqual([]);
      expect([await onHand(), await movementCount()]).toEqual([0, 0]);
    } finally {
      page.off("request", recordWrite);
    }
  };
  await test.step("NFR-016: preview and summary show 7 EA for 0.07 × 100 without over-receipt, cancel without posting", async () => {
    await expect(selected.getByText(`${packCode}（× 100）`, { exact: true })).toBeVisible();
    const input = selected.getByLabel("數量 *", { exact: true });
    await input.fill("0.07");
    await selected.getByLabel("倉庫 *", { exact: true }).click();
    await page.getByRole("option", { name: `${warehouseCode} — PW Warehouse ${run}`, exact: true }).click();
    await selected.getByLabel("庫位 *", { exact: true }).click();
    await page.getByRole("option", { name: binCode, exact: true }).click();
    await selected.getByLabel("批號 *", { exact: true }).fill(lotNumber);
    await selected.getByLabel(/^到期日/u).fill(dateAfter(30));
    await expect(selected.getByText("基本單位 7", { exact: true })).toBeVisible();
    await expect(selected).toContainText("未收 7・本次 7（EA）");
    const invalidPreview = /預計超收|非整數|不是整數|7\.\d+ EA/u;
    await expect(selected).not.toContainText(invalidPreview);
    await expect(input).not.toHaveAttribute("aria-invalid", "true");
    await reviewAndCancel(async () => {
      await expect(receiptSummary).toContainText(/基本單位數量[：\s]*7 EA/u);
      await expect(receiptSummary.getByText("7 EA", { exact: true })).toBeVisible();
      await expect(receiptSummary).not.toContainText(invalidPreview);
    });
    await expect(input).toHaveValue("0.07");
  });
  await selected.getByRole("button", { name: "移除此行" }).click();
  await lineSearch.fill("1");
  await lineSearch.press("Enter");
  await expect(selected.getByRole("heading", { name: /^第 1 行/u })).toBeVisible();
  const quantity = page.getByLabel("數量 *", { exact: true });
  await quantity.fill("3");
  await page.getByLabel("倉庫 *", { exact: true }).click();
  await page.getByRole("option", { name: `${warehouseCode} — PW Warehouse ${run}`, exact: true }).click();
  await page.getByLabel("庫位 *", { exact: true }).click();
  await page.getByRole("option", { name: binCode, exact: true }).click();
  await page.getByLabel("倉庫 *", { exact: true }).click();
  await page.getByRole("option", { name: `${secondWarehouseCode} — PW Second Warehouse`, exact: true }).click();
  const bin = page.getByLabel("庫位 *", { exact: true });
  await expect(bin).not.toContainText(binCode);
  await bin.click();
  await expect(page.getByRole("option")).toHaveText([secondBinCode]);
  await page.getByRole("option", { name: secondBinCode, exact: true }).click();
  await page.getByLabel("倉庫 *", { exact: true }).click();
  await page.getByRole("option", { name: `${warehouseCode} — PW Warehouse ${run}`, exact: true }).click();
  await bin.click();
  await page.getByRole("option", { name: binCode, exact: true }).click();

  await page.getByLabel("批號 *", { exact: true }).fill(lotNumber);
  const expiry = page.getByLabel(/^到期日/u);
  const remainingText = (days, qualified) => `最低收貨效期：30 天・實際剩餘：${days} 天・${qualified ? "合格" : "不合格"}`;
  for (const days of [31, 29, 30]) {
    await expiry.fill(dateAfter(days));
    await expect(page.getByRole("status").filter({ hasText: remainingText(days, days >= 30) })).toBeVisible();
  }
  // The same delivery note warns when saving a draft but does not block it.
  const saved = response(page, "POST", `/api/v1/goods-receipts/${receipt.id}/update`);
  await page.getByRole("button", { name: "儲存草稿", exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(warning).toBeVisible();
  await warning.getByRole("button", { name: "關閉", exact: true }).click();
  await expect(warning).toHaveCount(0);
  await expect(quantity).toHaveValue("3.000000");

  await test.step("cancels the unused duplicate draft without affecting stock or PO progress", async () => {
    const progress = async () => (await db.query(`SELECT gross_received_base_quantity, net_received_base_quantity
      FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY line_number`, [po.A.id]))[0];
    const before = [await onHand(), await movementCount(), await progress()];
    const unused = await context.newPage();
    try {
      await unused.goto(`/purchasing/goods-receipts/${firstDraft.id}`);
      await unused.getByRole("button", { name: "取消收貨單", exact: true }).click();
      const dialog = unused.getByRole("dialog", { name: "取消收貨單", exact: true });
      await dialog.getByRole("textbox").fill("取消用於送貨單號提示的測試草稿");
      const cancelled = response(unused, "POST", `/api/v1/goods-receipts/${firstDraft.id}/cancel`);
      await dialog.getByRole("button", { name: "取消收貨單", exact: true }).click();
      expect((await cancelled).status()).toBe(200);
      await expect(unused.getByText("已取消", { exact: true })).toBeVisible();
    } finally {
      await unused.close();
    }
    expect([await onHand(), await movementCount(), await progress()]).toEqual(before);
  });

  await test.step("FR-035: receipt line identifies the exception reason", async () => {
    await withInactiveSku(page, async () => {
      await expect(selected.getByText(receiptWarning + "。")).toBeVisible();
      await expect(selected.getByLabel(/^貨品例外原因/u)).toBeEditable();
      await scan(packBarcode);
      await page.getByRole("button", { name: /選取第 2 行/u }).click();
      const exception = page.getByTestId("receipt-line-1");
      await expect(exception.getByText(receiptWarning + "。")).toBeVisible();
      await expect(exception.getByLabel(/^貨品例外原因/u)).toBeEditable();
      await exception.getByRole("button", { name: "移除此行" }).click();
      await expect(openConfirmation).toBeEnabled();
    });
  });
  await expectResponsiveWidths(page, quantity, "Goods receipt editor");
  await test.step("reviews the submitted receipt snapshot and cancels without posting", async () => {
    const overReason = page.getByLabel("超收原因（超收時必填）");
    await overReason.fill("超收例外核對");
    await page.getByLabel(/^低效期放行原因/u).fill("低效期例外核對");
    await page.getByLabel(/^供應商例外原因/u).fill("供應商例外核對");
    await page.getByLabel(/^貨品例外原因/u).fill("貨品例外核對");

    for (const days of [30, 29]) {
      await test.step(`FR-091: confirmation shows ${days}/30 days and the exception reasons before cancellation`, async () => {
        await expiry.fill(dateAfter(days));
        await reviewAndCancel(async () => {
          for (const text of [po.A.number, supplierCode, `PW Supplier ${run}`, skuCode, lotNumber, warehouseCode, binCode, "可用",
            dateAfter(days), "超收例外核對", "供應商例外核對", "貨品例外核對"]) {
            await expect(receiptSummary).toContainText(text);
          }
          await expect(receiptSummary.getByText(remainingText(days, days >= 30), { exact: true })).toBeVisible();
          await expect(receiptSummary).toContainText(/低效期放行原因[：\s]*低效期例外核對/u);
          await expect(receiptSummary).toContainText(/基本單位數量[：\s]*3/u);
          await expect(receiptSummary).toContainText(/預計超收\s+1/u);
        });
        await expect(quantity).toHaveValue("3.000000");
      });
    }
    await overReason.clear();
    await expiry.fill(dateAfter(30));
    await page.getByLabel(/^低效期放行原因/u).clear();
    await page.getByLabel(/^供應商例外原因/u).clear();
    await page.getByLabel(/^貨品例外原因/u).clear();
  });
  const confirmReceipt = async ({ checkWidths = false } = {}) => {
    const correctionMessage = /日後如需更正，請另開沖銷單/u;
    const dialog = page.getByRole("dialog").filter({ hasText: "確認收貨並入庫" });
    await page.getByRole("button", { name: "確認收貨並入庫", exact: true }).click();
    await expect(dialog.getByText(correctionMessage)).toBeVisible();
    if (checkWidths) await expectResponsiveWidths(page, dialog.getByRole("button", { name: "確認入庫", exact: true }), "Goods receipt confirmation");
    const confirmation = response(page, "POST", confirmPath);
    await dialog.getByRole("button", { name: "確認入庫", exact: true }).click();
    await expect(dialog).toBeHidden();
    return confirmation;
  };
  await expect(page.getByText(/預計超收 1/u)).toBeVisible();
  res = await confirmReceipt({ checkWidths: true });
  expect(res.status()).toBe(409);
  expect((await res.json()).error.code).toBe("OVER_RECEIPT_REASON_REQUIRED");
  await expect(page.getByLabel("超收原因（超收時必填）")).toHaveAttribute("aria-invalid", "true");
  await expect(page).toHaveURL(new RegExp(`${receiptPath}/edit$`, "u"));
  expect([await onHand(), await movementCount()]).toEqual([0, 0]);

  await quantity.fill("1");
  const confirmedRead = response(page, "GET", `/api/v1/goods-receipts/${receipt.id}`);
  res = await confirmReceipt();
  expect(res.status()).toBe(200);
  await page.waitForURL(`**${receiptPath}`);
  await expect(page.getByText("已確認", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(remainingText(30, true), { exact: true })).toBeVisible();
  const originalConfirmer = page.getByText(`確認人：${users.U1.username}`, { exact: true });
  const originalConfirmationTime = page.getByText(/^確認時間：/u);
  await expect(originalConfirmer).toBeVisible();
  await expect(originalConfirmationTime).toContainText(/\d{2}:\d{2}/u);
  const { data: confirmedReceipt } = await (await confirmedRead).json();
  expect(confirmedReceipt.status).toBe("CONFIRMED");
  const confirmedTime = await page.evaluate((confirmedAt) => new Date(confirmedAt).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }),
    confirmedReceipt.confirmedAt);
  await expect(originalConfirmationTime).toHaveText(`確認時間：${confirmedTime}`);
  const confirmationTime = await originalConfirmationTime.innerText();
  const movementLabel = page.getByText(/^庫存異動 #\d+$/u);
  await expect(movementLabel).toBeVisible();
  const movementId = (await movementLabel.innerText()).split("#")[1];
  expect([await onHand(), await movementCount()]).toEqual([1, 1]);
  await page.goBack();
  await page.waitForURL(`**${orderPath}`);
  await expect(orderReceipts.getByRole("link", { name: new RegExp(receipt.number, "u") })).toHaveAttribute("href", receiptPath);
  await expect(orderReceipts.getByText(/^收貨：.*部分收貨/u)).toBeVisible();
  await test.step("FR-035: partially received order offers closure or receipt with a reason", async () => {
    await withInactiveSku(page, async () => {
      await expect(inactiveBanner(page, 2)).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: receiptWarning + "；不再收貨請按「結清餘量」。" })).toHaveCount(2);
      await expect(page.getByRole("button", { name: "結清餘量", exact: true })).toBeEnabled();
      await expect(orderReceipts.getByRole("link", { name: "建立收貨單" })).toBeEnabled();
    });
  });

  await page.goto(`/inventory/stocks?q=${encodeURIComponent(skuCode)}&skuId=${skuId}`);
  const stockSummary = page.locator('[aria-label="SKU 數量摘要"]');
  await expect(stockSummary).toContainText(/在庫數量\s*1/u);
  await expect(page.getByRole("row").filter({ hasText: lotNumber })).toBeVisible();
  await page.goto(`/inventory/movements?skuId=${skuId}&movementId=${movementId}`);
  await expect(page.getByRole("heading", { name: `異動 ${movementId} 詳情` })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: skuCode }).getByText("入 1", { exact: true })).toBeVisible();

  await page.goto(receiptPath);
  const openReversal = page.getByRole("button", { name: "沖銷收貨", exact: true });
  await openReversal.click();
  const correction = page.getByRole("dialog", { name: `沖銷收貨 ${receipt.number}` });
  await expect(correction).toBeVisible();
  await expect(correction.getByRole("button", { name: "關閉" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(openReversal).toBeFocused();
  await openReversal.click();
  const reversalQuantity = correction.getByRole("textbox", { name: /^沖銷數量/u });
  const reversalReason = correction.getByRole("textbox", { name: "沖銷原因" });
  const reversalPassword = correction.getByLabel("登入密碼");
  const postReversal = correction.getByRole("button", { name: "確認沖銷" });
  const reversePath = `/api/v1/goods-receipts/${receipt.id}/reversals/create`;
  await expect(correction.getByText("最多 1", { exact: true })).toBeVisible();
  await expect(reversalQuantity).toHaveAccessibleDescription("最多 1");
  await reversalQuantity.fill("2");
  await reversalReason.fill("E2E 更正錯誤收貨");
  await reversalPassword.fill(users.U1.password);
  await postReversal.click();
  await expect(correction.getByRole("alert")).toContainText("須為 1 至 1 的整數");
  await reversalQuantity.fill("1");
  await reversalPassword.fill(users.U1.wrongPassword);
  pending = response(page, "POST", reversePath);
  await postReversal.click();
  res = await pending;
  expect(res.status()).toBe(403);
  expect((await res.json()).error.code).toBe("PASSWORD_INVALID");
  await expect(correction.getByRole("alert")).toContainText(PASSWORD_INVALID);
  await expect(reversalQuantity).toHaveValue("1");
  expect([await onHand(), await movementCount()]).toEqual([1, 1]);

  let actualResult;
  await page.route(`**${reversePath}`, async route => {
    actualResult = await route.fetch();
    await route.abort("failed");
  }, { times: 1 });
  await reversalPassword.fill(users.U1.password);
  await postReversal.click();
  await expect(correction.getByRole("alert")).toContainText("沖銷結果尚未確認");
  expect(actualResult?.status()).toBe(200);
  await expect(reversalQuantity).toHaveAttribute("readonly", "");
  let replayedResult;
  await page.route(`**${reversePath}`, async route => {
    replayedResult = await route.fetch();
    await route.abort("failed");
  }, { times: 1 });
  await reversalPassword.fill(users.U1.password);
  const retryFailed = page.waitForEvent("requestfailed", request => new URL(request.url()).pathname === reversePath);
  await correction.getByRole("button", { name: "重試原沖銷" }).click();
  await retryFailed;
  expect(replayedResult?.headers()["idempotency-replayed"]).toBe("true");
  await correction.getByRole("button", { name: "查詢處理結果" }).click();
  await expect(correction).toBeHidden();
  await expect(page.getByText("已沖銷", { exact: true })).toBeVisible();
  await expect(page.getByText(`${receipt.number}-R01 · 基本數量 1`, { exact: true })).toBeVisible();
  expect([await onHand(), await movementCount()]).toEqual([0, 2]);
  await page.reload();
  await expect(page.getByRole("heading", { name: "沖銷紀錄" })).toBeVisible();
  await expect(page.getByText(`沖銷人：${users.U1.username}`, { exact: true })).toBeVisible();
  await expect(page.getByText(/^沖銷時間：/u)).toContainText(/\d{2}:\d{2}/u);
  await expect(originalConfirmer).toBeVisible();
  await expect(originalConfirmationTime).toHaveText(confirmationTime);
  await expect(openReversal).toHaveCount(0);
  await test.step("loads older Purchase Order audit entries on the real details page", async () => {
    await db.query("INSERT INTO purchasing_audit_logs (occurred_at, actor_label, action, outcome, target_type, purchase_order_id, reason) VALUES ?",
      [Array.from({ length: 25 }, (_, index) => [Date.now(), "Synthetic audit actor", "purchase_order.updated", "SUCCEEDED", "PO",
        po.A.id, "Synthetic audit row " + (index + 1)])]);
    const [[{ total }]] = await db.query("SELECT COUNT(*) AS total FROM purchasing_audit_logs WHERE purchase_order_id = ?", [po.A.id]);
    await page.goto(orderPath);
    const audit = page.getByRole("region", { name: "稽核摘要" });
    const older = audit.getByRole("button", { name: "載入較早紀錄", exact: true });
    const entries = audit.getByRole("listitem");
    await expect(entries).toHaveCount(20);
    await older.press("Enter");
    await expect(entries).toHaveCount(Number(total));
    await expect(audit.getByText("原因：Synthetic audit row 1", { exact: true })).toBeVisible();
    await expect(older).toBeHidden();
  });
  await test.step("keeps the confirmed purchase order snapshot usable at each viewport", async () => {
    await page.goto(orderPath + "/print");
    const sheet = page.getByTestId("po-sheet");
    await expect(sheet).toContainText("PW Supplier " + run);
    await expect(sheet).toContainText("PW SKU " + run);
    await expect(sheet).toContainText(orderDate);
    await expect(sheet).toContainText("HKD 5.01");

    await expectResponsiveWidths(page, sheet, "Purchase order print preview");
    await page.emulateMedia({ media: "print" });
    try {
      await expect(sheet).toBeVisible();
      await expect(page.getByRole("button", { name: "列印 A4", exact: true })).toBeHidden();
    } finally {
      await page.emulateMedia({ media: null });
    }
  });
  await test.step("exports the same confirmed order currency, date and rounded value", async () => {
    await page.goto("/purchasing/purchase-orders");
    const webOrder = page.getByRole("row").filter({ hasText: po.A.number });
    await expect(webOrder).toContainText("HKD 5.01");
    await expect(webOrder).toContainText("已確認");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "匯出 CSV", exact: true }).click();
    const csv = await readFile(await (await download).path(), "utf8");
    const row = csv.split(/\r?\n/u).find((line) => line.startsWith(po.A.number + ","));
    expect(row).toContain(orderDate);
    expect(row).toMatch(new RegExp(`,CONFIRMED,HKD,5\\.01,PW${run.toUpperCase()}; ${packCode},EA; EA$`, "u"));
  });
  expect(unsafeUrls).toEqual([]);
  expect(unexpectedResponses).toEqual([`409 ${confirmPath}`, `403 ${reversePath}`]);
  await context.close();
  expect(browserErrors).toEqual([]);
  await test.step("preferred supplier rank after selecting SKU, with alternative still selectable", async () => {
    const buyer = { username: `pw-rank-${run}`, name: `PW Rank ${run}`, password: `Pw-rank-${run}-Aa1!` };
    createUser(buyer.username, buyer.name, buyer.password);
    const now = Date.now();
    const [role] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [buyer.username, now]);
    await db.query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name IN (?)",
      [role.insertId, ["purchasing.view", "purchasing.mgmt", "supplier.view"]]);
    await db.execute("INSERT INTO user_roles (user_id, role_id) SELECT id, ? FROM users WHERE username = ?", [role.insertId, buyer.username]);
    await db.execute(`INSERT INTO supplier_sku_refs (supplier_id, sku_id, relationship_status, created_at, updated_at)
      SELECT id, ?, 'preferred', ?, ? FROM suppliers WHERE supplier_code = ?
      ON DUPLICATE KEY UPDATE relationship_status = 'preferred', updated_at = ?`, [skuId, now, now, supplierCode, now]);
    await db.query("INSERT INTO suppliers SET ?", [{ supplier_code: supplierCode + "-ALT", supplier_code_key: supplierCode.toLowerCase() + "-alt",
      supplier_name: "Alternate " + run, display_name: "Alternate " + run, supplier_name_key: "alternate " + run,
      default_currency_code: "HKD", status: "active", created_at: now, updated_at: now }]);

    const { context, page } = await actorPage(browser);
    try {
      await login(page, buyer);
      await page.goto("/purchasing/purchase-orders/new");
      const select = page.getByLabel("供應商 *", { exact: true });
      const generic = lookupFilled(page, "suppliers", "");
      await select.click();
      expect((await generic).status()).toBe(200);
      await select.press("Escape");

      await pickLookup(page, { label: "搜尋貨品", kind: "skus", text: skuCode, optionPrefix: `${skuCode} — ` });
      await expect(page.getByText(`排序依第一個已選商品（${skuCode}）`)).toBeVisible();
      const ranked = response(page, "GET", `/api/v1/supplier-lookups/for-sku/${skuId}`);
      await select.click();
      const result = await ranked;
      expect(result.status()).toBe(200);
      expect((await result.json()).data.items[0]).toMatchObject({ supplierCode, rankReason: "preferred" });
      await fieldSettled(page, "供應商 *");
      await expect(page.getByRole("option").first()).toContainText("首選供應商");
      await select.fill(supplierCode + "-ALT");
      const alternate = page.getByRole("option", { name: new RegExp(`^${supplierCode}-ALT`) });
      await expect(alternate).toBeVisible();
      await select.press("ArrowDown");
      await select.press("Enter");
      await expect(page.getByText(new RegExp(`^${supplierCode}-ALT —`)).first()).toBeVisible();
    } finally { await context.close(); }
    expect(browserErrors).toEqual([]);
  });
});

test("FR-024: buyer applies or overrides the suggested unit without changing quantity or delivery date", async ({ browser }) => {
  const code = `FR024-${run}`.toUpperCase(), now = Date.now();
  const [vendor] = await db.query("INSERT INTO suppliers SET ?", [{ supplier_code: code, supplier_code_key: code.toLowerCase(),
    supplier_name: code, display_name: code, supplier_name_key: code.toLowerCase(), default_currency_code: "HKD",
    status: "active", created_at: now, updated_at: now }]);
  await db.execute(`INSERT INTO supplier_sku_refs (supplier_id, sku_id, supplier_item_code, supplier_item_code_key,
      purchase_sku_uom_id, minimum_order_qty, standard_lead_time_days, created_at, updated_at)
    SELECT ?, sku_id, 'SUP-BOX', 'sup-box', sku_uom_id, 10, 0, ?, ? FROM item_sku_barcodes WHERE sku_id = ? AND barcode = ?`,
    [vendor.insertId, now, now, skuId, packBarcode]);
  const { context, page } = await actorPage(browser);
  try {
    await login(page, users.U1);
    await page.goto("/purchasing/purchase-orders/new");
    const chooseVendor = () => pickLookup(page, { label: "供應商 *", kind: "suppliers", text: code, optionPrefix: `${code} — `, defaults: true });
    await chooseVendor();
    const path = `/api/v1/purchasing-lookups/suppliers/${vendor.insertId}/suggestion`;
    const lookup = response(page, "GET", path);
    await pickLookup(page, { label: "搜尋貨品", kind: "skus", text: skuCode, optionPrefix: `${skuCode} — ` });
    expect((await lookup).status()).toBe(200);
    const hint = page.getByRole("group", { name: "供應商建議" });
    await expect(hint).toContainText("供應商貨號 SUP-BOX");
    await expect(hint).toContainText(`採購單位 ${packCode} — Box（1 = 100 EA）`);
    await expect(hint).toContainText(`最低訂購量 10 ${packCode}`);
    await expect(hint).toContainText("一般交期 0 天");
    const apply = hint.getByRole("button", { name: "套用建議單位" });
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(apply).toBeDisabled();
    const addLine = page.getByRole("button", { name: "新增明細", exact: true });
    await addLine.click();
    await expect(hint).toHaveCount(0);
    await expect(page.getByTestId("po-line")).toContainText(`${packCode} ＝ 100 EA`);
    await expect(page.getByLabel("數量 1 *", { exact: true })).toHaveValue("1");
    await expect(page.getByLabel("交期 1", { exact: true })).toHaveValue("");
    await page.getByLabel("單價 1 *", { exact: true }).fill("2");

    await page.getByLabel("條碼（精確搜尋）", { exact: true }).fill(packBarcode);
    await page.getByRole("button", { name: "搜尋條碼" }).click();
    await expect(apply).toBeEnabled();
    await apply.click();
    await page.getByLabel("採購單位", { exact: true }).click();
    await page.getByRole("option", { name: /^EA — /u }).click();
    await expect(apply).toBeEnabled();

    const supplier = page.getByLabel("供應商 *", { exact: true });
    await supplier.click();
    await supplier.fill(supplierCode);
    await page.getByRole("option", { name: new RegExp(`^${supplierCode} — `) }).click();
    await expect(hint).toHaveCount(0);
    await page.route(`**${path}?*`, (route) => route.abort(), { times: 1 });
    await chooseVendor();
    await expect(page.getByText(/未能載入供應商建議/u)).toBeVisible();
    await expect(hint).toHaveCount(0);
    await addLine.click();
    await expect(page.getByText(/未能載入供應商建議/u)).toHaveCount(0);
    await page.getByLabel("單價 2 *", { exact: true }).fill("1");
    const saved = response(page, "POST", "/api/v1/purchase-orders/create");
    await page.getByRole("button", { name: "儲存草稿", exact: true }).click();
    expect((await saved).status()).toBe(201);
    await page.waitForURL("**/purchasing/purchase-orders/*/edit");
    await expect(page.getByTestId("po-line")).toHaveCount(2);
    await page.reload();
    await expect(page.getByTestId("po-line")).toContainText([`${packCode} ＝ 100 EA`, "EA ＝ 1 EA"]);
    await expect(hint).toHaveCount(0);
    expect(browserErrors).toEqual([]);
  } finally { await context.close(); }
});
