import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import process from "node:process";
import { expect, test } from "@playwright/test";
import "../../../server/test-support/testEnv.js";
import { hashPassword } from "../../../server/src/modules/user/passwordHash.js";
import { createApplication } from "../../../server/src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../../server/src/framework/configuration/applicationConfiguration.js";
import { migrateArShipmentFixture } from "../../../server/test/ar/arShipmentFixture.js";
import { ShipmentReversalService } from "../../../server/src/modules/fulfillment/ShipmentReversalService.js";
import { fixtureRegistry } from "../../../server/test/fulfillment/shipmentReversalFixture.js";
import { shipmentDraftFixture, shipmentTwoLineFixture } from "../../../server/test/fulfillment/p1CancellationFixture.js";
import { ShipmentConfirmationService } from "../../../server/src/modules/fulfillment/ShipmentConfirmationService.js";

const password = randomUUID();
const clientOrigin = `http://127.0.0.1:${process.env.AR_TEST_CLIENT_PORT}`;
const creditsPath = "/ar/credit-notes";
const apiPath = "/api/v1/ar-credit-notes";
const cleanup = [];
const markup = '<strong data-finance-proof="literal">Synthetic financial text</strong>';
const financialNotes = markup + "\nsecond line\tvalue";
const printHeader = markup + "\nsecond line";
let data;

async function insert(db, table, row) {
  const [{ insertId }] = await db.query(`INSERT INTO ${table} SET ?`, [row]);
  return Number(insertId);
}

async function issueActor(app, db, granted, now) {
  const name = `arc-browser-${randomUUID()}`;
  const roleId = await insert(db, "roles", { name, created_at: now });
  const actorId = await insert(db, "users", {
    username: name, display_name: name, password_hash: await hashPassword(password), created_at: now, updated_at: now
  });
  await db.query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [actorId, roleId]);
  const [{ affectedRows }] = await db.query(
    "INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name IN (?)", [roleId, granted]);
  assert.equal(affectedRows, granted.length);
  const subject = String(actorId), version = await app.services.require("tokenRevocation").currentVersion(subject);
  return app.services.require("jwt").issue({ roles: [name], permissions: granted },
    { subject, version, authTime: Math.floor(now / 1000) });
}

async function postSetup(url, token, path, fields) {
  const eventId = randomUUID();
  const response = await fetch(new URL(path, url), { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": eventId },
    body: JSON.stringify({ ...fields, eventId })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.data;
}

test.beforeAll(async () => {
  const fixture = await shipmentTwoLineFixture({ after: (callback) => cleanup.push(callback) });
  const { db, connectionOptions, name } = fixture.f;
  await migrateArShipmentFixture(db);
  await fixture.s.insert("customer_address_purposes", {
    address_id: fixture.s.addressId, customer_id: fixture.s.customerId, purpose_code: "billing",
    is_default: 1, created_at: fixture.s.now, updated_at: fixture.s.now
  });

  // The first line ships 3 of 5 units, the second ships 2 of 2. Both invoice
  // lines are 0.0149 and the invoice total rounds to 0.03 at two decimal places.
  const [first, second] = fixture.sources;
  await db.query("UPDATE sales_order_lines SET line_amount = 0.0248 WHERE id = ?", [first.salesOrderLineId]);
  await db.query("UPDATE sales_order_lines SET line_amount = 0.0149 WHERE id = ?", [second.salesOrderLineId]);
  assert.equal((await fixture.confirm()).outcome, "SHIPPED");

  const defaults = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: {
    ...defaults,
    company: { name: "Synthetic issuer", header: printHeader, paymentInstructions: "Synthetic instructions" },
    application: { ...defaults.application, host: "127.0.0.1", port: Number(process.env.AR_TEST_API_PORT) },
    database: { ...defaults.database, ...connectionOptions, database: name, multipleStatements: false },
    security: { ...defaults.security, cors: { ...defaults.security.cors, allowedOrigins: clientOrigin } },
    scheduler: { ...defaults.scheduler, jobs: {} }
  } });
  cleanup.push(() => app.shutdown("ar_credit_memo_browser_complete"));
  const { url } = await app.start();
  const time = app.services.require("time"), now = time.nowMs();
  const operator = await issueActor(app, db, ["ar.view", "ar.credit.mgmt", "ar.invoice.mgmt", "ar.receipt.mgmt", "fulfillment.view"], now);
  const viewer = await issueActor(app, db, ["ar.view"], now);
  const today = time.fileDate(time.at(now));
  const regularDraft = await postSetup(url, operator, "/api/v1/ar-invoices", { shipmentIds: [Number(fixture.draft.outcome.id)], dueDate: today, notes: financialNotes });
  const regularInvoice = await postSetup(url, operator, `/api/v1/ar-invoices/${regularDraft.id}/confirm`, { version: regularDraft.version });
  const [regularLines] = await db.query("SELECT line_no, line_amount FROM ar_invoice_lines WHERE invoice_id = ? ORDER BY line_no", [regularInvoice.id]);
  const [[{ currencyCode: regularCurrency, customerCode: regularCustomerCode }]] = await db.query(
    "SELECT currency_code AS currencyCode, customer_code_snapshot AS customerCode FROM ar_invoices WHERE id = ?", [regularInvoice.id]);
  assert.deepEqual(regularLines.map(({ line_no, line_amount }) => [line_no, line_amount]), [[1, "0.0149"], [2, "0.0149"]]);
  assert.equal(regularDraft.totalAmount, "0.0300");

  const tag = randomUUID().slice(0, 8), code = `ARC-${tag}`, customerName = `Credit memo browser ${tag}`;
  const customerId = await insert(db, "customers", {
    customer_code: code, customer_code_key: code.toLowerCase(), legal_name: customerName, legal_name_key: customerName.toLowerCase(),
    default_currency_code: "HKD", status: "active", version: 1, created_at: now, updated_at: now
  });
  async function openingInvoice(kind, total, allocated, outstanding) {
    const number = `T${tag}-${kind}`;
    const id = await insert(db, "ar_invoices", {
      invoice_number: number, opening_reference: number, active_opening_reference: number, status: "CONFIRMED", customer_id: customerId,
      customer_code_snapshot: code, customer_name_snapshot: customerName, currency_code: "HKD", currency_decimal_places: 2,
      invoice_date: today, due_date: today, total_amount: total, allocated_amount: allocated, outstanding_amount: outstanding,
      created_by_label: "fixture", created_at: now, updated_at: now
    });
    return { id, number };
  }
  data = { app, db, schema: fixture.f, now, today, url, operator, viewer, regularInvoice, regularCurrency, regularCustomerCode,
    origin: await openingInvoice("ORIGIN", "100.0000", "65.0000", "35.0000"),
    target: await openingInvoice("TARGET", "60.0000", "0.0000", "60.0000"),
    cancelSource: await openingInvoice("CANCEL", "30.0000", "0.0000", "30.0000") };
});

test.afterAll(async () => {
  const failures = [];
  for (const close of cleanup.reverse()) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "AR browser fixture cleanup failed");
});

function observe(page) {
  const observed = { errors: [], console: [], responses: [], failed: [] };
  page.on("pageerror", (error) => observed.errors.push(error.message));
  page.on("console", (entry) => {
    if (["error", "warning"].includes(entry.type())) observed.console.push(entry.text());
  });
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/v1/") && response.status() >= 400) observed.responses.push([response.status(), pathname]);
  });
  page.on("requestfailed", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/") && request.failure()?.errorText !== "net::ERR_ABORTED") {
      observed.failed.push([request.failure()?.errorText, pathname]);
    }
  });
  return observed;
}

function expectBrowserClean(observed, expectedResponses = []) {
  expect(observed.errors).toEqual([]);
  expect(observed.failed).toEqual([]);
  expect(observed.responses).toEqual(expectedResponses);
  const unexpected = expectedResponses.length
    ? observed.console.filter((message) => !/^Failed to load resource: .*\b409\b/u.test(message))
    : observed.console;
  expect(unexpected).toEqual([]);
}

async function signIn(page, token) {
  await page.goto(`${clientOrigin}/login`);
  await page.evaluate(async (value) => {
    const { setToken } = await import("/src/framework/auth/tokenStorage.js");
    setToken(value, 900, 3600);
  }, token);
}

const heading = (page, name) => page.getByRole("heading", { level: 1, name, exact: true });
const amountField = (page, currency = "HKD") => page.getByLabel(`貸項金額（${currency}，必填）`, { exact: true });
const saveDraft = (page) => page.getByRole("button", { name: "儲存草稿", exact: true }).click();
const availableAmount = (page) => page.locator("dl > div").filter({ has: page.getByText("可用額", { exact: true }) });
const waitForCommand = (page, path) => page.waitForResponse((response) =>
  new URL(response.url()).pathname === apiPath + path && response.request().method() === "POST");
async function voidDocument(page, action, reason) {
  await page.getByRole("button", { name: action, exact: true }).click();
  await page.getByRole("dialog").getByRole("textbox").fill(reason);
  await page.getByRole("dialog").getByRole("button", { name: "作廢", exact: true }).click();
  await page.getByLabel("你的密碼").fill(password);
  await page.getByRole("button", { name: "確認作廢", exact: true }).click();
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
}

async function clickAndConfirm(page, label) {
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: label, exact: true }).click();
}

test("creates, edits, confirms, applies, unapplies and voids an opening invoice credit", async ({ page, browser }) => {
  const observed = observe(page);
  await signIn(page, data.operator);
  await page.goto(`/ar/invoices/${data.origin.id}`);
  await expect(heading(page, data.origin.number)).toBeVisible();
  await page.getByRole("link", { name: "開立貸項單", exact: true }).click();
  await expect(heading(page, "新增應收貸項單")).toBeVisible();
  await expect(page.getByText("期初發票貸項", { exact: true })).toBeVisible();
  await page.getByLabel("原因（必填）", { exact: true }).fill("Synthetic opening credit");
  await amountField(page).fill("49.001");
  await saveDraft(page);
  await expect(page.getByRole("alert")).toContainText("核對第 1 行");
  const created = waitForCommand(page, "");
  await amountField(page).fill("49.00");
  await saveDraft(page);
  const response = await created;
  expect(response.status()).toBe(200);
  const { id } = (await response.json()).data;
  await expect(page).toHaveURL(new RegExp(`/ar/credit-notes/${id}$`, "u"));
  await expect(page.getByText("版本 1", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "編輯草稿", exact: true }).click();
  await expect(heading(page, "編輯貸項草稿")).toBeVisible();
  await expect(amountField(page)).toHaveValue("49.00");
  await amountField(page).fill("50.00");
  await saveDraft(page);
  await expect(page.getByText("版本 2", { exact: true })).toBeVisible();
  const confirmation = waitForCommand(page, `/${id}/confirm`);
  await clickAndConfirm(page, "確認貸項單");
  const confirmed = await confirmation;
  expect(confirmed.status()).toBe(200);
  const { number } = (await confirmed.json()).data;
  await expect(heading(page, number)).toBeVisible();
  const available = availableAmount(page);
  await expect(available).toContainText("HKD 15.00");

  await page.goto(`/ar/invoices/${data.origin.id}`);
  await expect(page.getByRole("heading", { name: "貸項核銷記錄" })).toBeVisible();
  await page.getByRole("link", { name: number, exact: true }).click();
  const gate = Promise.withResolvers();
  await page.route(`**${apiPath}/${id}`, async (route) => {
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.reload();
    await expect(page.getByLabel("載入貸項單", { exact: true })).toBeVisible();
  } finally { gate.resolve(); }
  await expect(heading(page, number)).toBeVisible();
  const picker = page.getByLabel("核銷發票（同客戶及幣別）", { exact: true });
  await picker.fill(data.target.number);
  await page.getByRole("option", { name: new RegExp(`^${data.target.number} — `, "u") }).click();
  const appliedAmount = page.getByLabel("核銷金額（必填）", { exact: true });
  await appliedAmount.fill("16");
  await page.getByRole("button", { name: "執行核銷", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("核銷金額不可超過");
  await appliedAmount.fill("10");
  await page.getByRole("button", { name: "執行核銷", exact: true }).click();
  await expect(available).toContainText("HKD 5.00");
  await expect(page.getByRole("button", { name: "作廢貸項單" })).toHaveCount(0);
  await page.getByRole("button", { name: `解除核銷 ${data.target.number}` }).click();
  await page.getByRole("dialog").getByRole("button", { name: "解除核銷", exact: true }).click();
  await expect(available).toContainText("HKD 15.00");
  await expect(page.getByText("已解除", { exact: true })).toBeVisible();

  const viewer = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const view = await viewer.newPage(), viewerObserved = observe(view);
    await signIn(view, data.viewer);
    await view.goto(`${clientOrigin}${creditsPath}/${id}`);
    await expect(heading(view, number)).toBeVisible();
    await expect(view.getByRole("button", { name: "作廢貸項單" })).toHaveCount(0);
    await expect(view.getByRole("region", { name: "貸項明細" })).toHaveAttribute("tabindex", "0");
    await expect.poll(() => view.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expectBrowserClean(viewerObserved);
  } finally { await viewer.close(); }

  await voidDocument(page, "作廢貸項單", "Synthetic void reason");
  await expect(page.getByText("已作廢", { exact: true })).toBeVisible();
  await expect(available).toContainText("HKD 0.00");
  await page.getByRole("link", { name: "返回貸項單列表", exact: true }).click();
  await expect(heading(page, "應收貸項單")).toBeVisible();
  const search = page.getByLabel("貸項單編號或客戶", { exact: true });
  await search.fill(number);
  await page.getByRole("button", { name: "搜尋", exact: true }).click();
  await expect(page.getByRole("link", { name: number, exact: true })).toBeVisible();
  await search.fill("DOES-NOT-EXIST-ARC");
  await page.getByRole("button", { name: "搜尋", exact: true }).click();
  await expect(page.getByText("沒有符合條件的貸項單。", { exact: true })).toBeVisible();
  expectBrowserClean(observed);
});

test("creates a draft from the list with the invoice picker, then cancels it", async ({ page }) => {
  const observed = observe(page);
  await signIn(page, data.operator);
  await page.goto(creditsPath);
  await page.getByRole("link", { name: "新增貸項單", exact: true }).click();
  const picker = page.getByLabel("原發票（可按編號或客戶搜尋）", { exact: true });
  await picker.fill(data.cancelSource.number);
  await page.getByRole("option", { name: new RegExp(`^${data.cancelSource.number} — `, "u") }).click();
  await expect(page.getByText("期初發票貸項", { exact: true })).toBeVisible();
  await page.getByLabel("原因（必填）", { exact: true }).fill("Synthetic cancelled draft");
  await amountField(page).fill("5");
  await saveDraft(page);
  await expect(page).toHaveURL(/\/ar\/credit-notes\/\d+$/u);
  await clickAndConfirm(page, "取消草稿");
  await expect(page.getByText("已取消", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "確認貸項單", exact: true })).toHaveCount(0);
  expectBrowserClean(observed);
});

test("a read-only user has no credit-note create actions", async ({ page }) => {
  const observed = observe(page);
  await signIn(page, data.viewer);
  await page.goto(creditsPath);
  await expect(heading(page, "應收貸項單")).toBeVisible();
  await expect(page.getByRole("link", { name: "新增貸項單", exact: true })).toHaveCount(0);
  await page.goto(`/ar/invoices/${data.origin.id}`);
  await expect(heading(page, data.origin.number)).toBeVisible();
  await expect(page.getByRole("button", { name: "編輯跟進備註" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "開立貸項單", exact: true })).toHaveCount(0);
  expectBrowserClean(observed);
});

test("selects a regular invoice line, rejects the rounded-up excess and confirms the corrected credit", async ({ page }) => {
  const observed = observe(page);
  await signIn(page, data.operator);
  await page.goto(`/ar/invoices/${data.regularInvoice.id}`);
  await expect(heading(page, data.regularInvoice.number)).toBeVisible();
  await page.getByRole("link", { name: "開立貸項單", exact: true }).click();
  await page.getByLabel("原因（必填）", { exact: true }).fill("Synthetic second invoice line credit");
  const line = page.getByLabel("發票行（必填）", { exact: true });
  await line.click();
  const second = page.getByRole("option", { name: /^2\. /u });
  const secondLabel = await second.textContent();
  await second.click();
  const amount = amountField(page, data.regularCurrency);
  const date = page.getByLabel("貸項日期（必填）", { exact: true });
  const previousDay = new Date(Date.parse(data.today + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
  await amount.fill("0.01");
  await date.fill(previousDay);
  const earlyResponse = waitForCommand(page, "");
  await saveDraft(page);
  const early = await earlyResponse;
  expect(early.status()).toBe(409);
  expect((await early.json()).error.code).toBe("AR_CREDIT_BEFORE_INVOICE_DATE");
  await expect(page.getByRole("alert")).toContainText("貸項日期不得早於原發票日期");
  await expect(amount).toHaveValue("0.01");
  await date.fill(data.today);

  await amount.fill("0.02");
  const rejected = waitForCommand(page, "");
  await saveDraft(page);
  const conflict = await rejected;
  expect(conflict.status()).toBe(409);
  expect((await conflict.json()).error.code).toBe("AR_CREDIT_LIMIT_EXCEEDED");
  await expect(page.getByRole("alert")).toContainText("剩餘可貸金額");
  await expect(amount).toHaveValue("0.02");

  await amount.fill("0.01");
  const accepted = waitForCommand(page, "");
  await saveDraft(page);
  const saved = await accepted;
  expect(saved.status()).toBe(200);
  const { id } = (await saved.json()).data;
  await expect(page).toHaveURL(new RegExp(`/ar/credit-notes/${id}$`, "u"));
  await expect(page.getByRole("region", { name: "貸項明細" })).toContainText(secondLabel.replace(/^2\. /u, "").split("（")[0]);
  await clickAndConfirm(page, "確認貸項單");
  await expect(page.getByRole("heading", { level: 1, name: /^CRN-\d{4}-\d{6}$/u })).toBeVisible();
  const applications = page.getByRole("region", { name: "貸項核銷" });
  await expect(applications.getByRole("cell", { name: "原發票沖減", exact: true })).toBeVisible();
  await expect(applications.getByRole("cell", { name: `${data.regularCurrency} 0.01`, exact: true })).toBeVisible();
  await page.goto("/ar/receipts/new");
  const party = page.getByLabel("客戶及幣別", { exact: true });
  await party.click();
  await page.getByRole("option").filter({ hasText: data.regularCustomerCode }).click();
  await page.getByLabel("金額", { exact: true }).fill("0.01");
  const save = page.getByRole("button", { name: "登記收款草稿", exact: true });
  const method = page.getByLabel("收款方式", { exact: true });
  await expect(page.getByLabel("轉帳參考（必填）", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await method.click();
  await page.getByRole("option", { name: "支票", exact: true }).click();
  await expect(page.getByLabel("支票號（必填）", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await method.click();
  await page.getByRole("option", { name: "其他", exact: true }).click();
  const notes = page.getByLabel("收款方式說明（必填）", { exact: true });
  await expect(save).toBeDisabled();
  await notes.fill("Synthetic method evidence");
  await expect(save).toBeEnabled();
  await notes.fill("");
  await method.click();
  await page.getByRole("option", { name: "銀行轉帳", exact: true }).click();
  await page.getByLabel("轉帳參考（必填）", { exact: true }).fill("Synthetic partial receipt");
  const receiptSaved = page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/api/v1/ar-receipts");
  await save.click();
  const receiptResponse = await receiptSaved;
  expect(receiptResponse.status()).toBe(200);
  const receipt = (await receiptResponse.json()).data;
  await expect(page).toHaveURL(new RegExp("/ar/receipts/" + receipt.id + "$", "u"));
  const receiptConfirmed = page.waitForResponse((res) =>
    res.request().method() === "POST" && new URL(res.url()).pathname === `/api/v1/ar-receipts/${receipt.id}/confirm`);
  await clickAndConfirm(page, "確認收款");
  const receiptConfirmation = await receiptConfirmed;
  expect(receiptConfirmation.status()).toBe(200);
  const confirmedReceipt = (await receiptConfirmation.json()).data;
  await expect(heading(page, confirmedReceipt.number)).toBeVisible();
  const detailResponse = page.waitForResponse((res) => new URL(res.url()).pathname === `/api/v1/ar-receipts/${receipt.id}` && res.ok());
  await page.reload();
  const savedReceipt = (await (await detailResponse).json()).data;
  expect(savedReceipt).toMatchObject({ id: receipt.id, status: "CONFIRMED", paymentMethod: "BANK_TRANSFER", reference: "Synthetic partial receipt" });
  await expect(page.locator("dl > div").filter({ has: page.getByText("參考號", { exact: true }) }).locator("dd")).toHaveText(savedReceipt.reference);
  expect(savedReceipt.refundedAmount).toBe("0.0000");
  await expect(page.locator("dl > div").filter({ has: page.getByText("已退額", { exact: true }) }).locator("dd"))
    .toHaveText(savedReceipt.currencyCode + " " + (0).toFixed(savedReceipt.currencyDecimalPlaces));
  await page.goto("/ar/receipts");
  await expect(page.getByRole("columnheader", { name: "已退額" })).toBeVisible();
  await expect(page.getByText(confirmedReceipt.number, { exact: true })).toBeVisible();
  await postSetup(data.url, data.operator, "/api/v1/ar-receipts/" + receipt.id + "/allocations", {
    version: confirmedReceipt.version, allocations: [{ invoiceId: data.regularInvoice.id, amount: "0.01" }]
  });
  await page.goto("/ar/invoices");
  await page.getByLabel("發票編號／客戶", { exact: true }).fill(data.regularInvoice.number);
  await page.getByLabel("到期日由", { exact: true }).fill(data.today);
  await page.getByLabel("到期日至", { exact: true }).fill(data.today);
  await page.getByRole("button", { name: "搜尋", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: data.regularInvoice.number });
  await expect(row).toBeVisible();
  const columns = (await page.getByRole("columnheader").allTextContents()).map((text) => text.trim());
  const remaining = row.getByRole("cell");
  for (const label of ["已收款", "已貸項", "未收額"]) {
    expect(columns).toContain(label);
    await expect(remaining.nth(columns.indexOf(label))).toHaveText(data.regularCurrency + " 0.01");
  }
  expect(columns).toContain("逾期日數");
  await expect(remaining.nth(columns.indexOf("逾期日數"))).toHaveText("0");
  const previousDueDate = new Date(Date.parse(data.today + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
  await page.getByLabel("到期日由", { exact: true }).fill(previousDueDate);
  await page.getByLabel("到期日至", { exact: true }).fill(previousDueDate);
  await page.getByRole("button", { name: "搜尋", exact: true }).click();
  await expect(page.getByText(/沒有符合條件的發票/u)).toBeVisible();
  await page.goto(`/ar/receipts/${receipt.id}`);
  await page.getByRole("button", { name: `解除 ${data.regularInvoice.number} 的核銷` }).click();
  await page.getByRole("dialog").getByRole("button", { name: "解除", exact: true }).click();
  await voidDocument(page, "作廢收款", "合成收款更正測試");
  expectBrowserClean(observed, [[409, apiPath], [409, apiPath]]);
});

test("AP and AR invoice pages and A4 render financial text without interpreting markup", async ({ page }) => {
  const { app, db, now, today, url } = data;
  const token = await issueActor(app, db, ["ap.invoice.mgmt", "ap.view", "ar.view"], now);
  const code = "AP-TEXT-" + randomUUID().slice(0, 8);
  const supplierId = await insert(db, "suppliers", {
    supplier_code: code, supplier_code_key: code.toLowerCase(), supplier_name: markup,
    supplier_name_key: code.toLowerCase(), status: "active", default_currency_code: "HKD", created_at: now, updated_at: now
  });
  const apPath = "/api/v1/ap-invoices";
  const fields = { supplierId, currencyCode: "HKD", supplierInvoiceNumber: code, invoiceDate: today, dueDate: today, supplierTotalAmount: "1.00",
    noPoReason: "Synthetic expense", expenses: [{ description: markup, lineAmount: "1.00" }] };
  const eventId = randomUUID();
  const bad = await page.request.post(new URL(apPath, url).href, {
    headers: { Authorization: "Bearer " + token, "Idempotency-Key": eventId },
    data: { ...fields, eventId, notes: markup + "\u0001" }
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).error.details.field).toBe("notes");
  const [[{ count }]] = await db.query("SELECT COUNT(*) AS count FROM ap_invoices WHERE supplier_id = ?", [supplierId]);
  expect(Number(count)).toBe(0);

  const draft = await postSetup(url, token, apPath, { ...fields, notes: financialNotes });
  const payable = await postSetup(url, token, apPath + "/" + draft.id + "/confirm", { version: draft.version });
  const observed = observe(page);
  await signIn(page, token);
  const internal = "Internal-only <b>follow-up</b>";
  async function editFollowup() {
    await page.getByRole("button", { name: "編輯跟進備註" }).click();
    const field = page.getByLabel("跟進內容");
    const save = page.getByRole("button", { name: "儲存跟進備註" });
    await field.fill("字".repeat(2001));
    await expect(save).toBeDisabled();
    await field.fill(internal);
    await save.click();
    await expect(page.getByText(internal, { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText(internal, { exact: true })).toBeVisible();
  }
  const note = page.locator("dd").filter({ hasText: "Synthetic financial text" }).filter({ hasText: "second line" });
  await page.goto("/ap/invoices/" + payable.id);
  await expect(heading(page, payable.number)).toBeVisible();
  await editFollowup();
  await expect(page.getByRole("rowheader", { name: markup, exact: true })).toBeVisible();
  await expect(note).toBeVisible();
  expect(await note.textContent()).toBe(financialNotes);
  await expect(page.locator("[data-finance-proof]")).toHaveCount(0);

  const source = await shipmentDraftFixture({ after: (callback) => cleanup.push(callback) }, { schema: data.schema });
  await source.s.insert("customer_address_purposes", {
    address_id: source.s.addressId, customer_id: source.s.customerId, purpose_code: "billing",
    is_default: 1, created_at: source.s.now, updated_at: source.s.now
  });
  await db.execute("UPDATE sales_order_lines SET unit_selling_price = 0, line_amount = 0 WHERE id = ?", [source.s.lineId]);
  const shipment = (await source.create(source.body())).outcome;
  const shipping = new ShipmentConfirmationService(source.options);
  const shipped = await source.execute(async () =>
    shipping.completeConfirmation(await shipping.startConfirmation(shipment.id, { eventId: randomUUID(), version: shipment.version })));
  assert.equal(shipped.outcome, "SHIPPED");
  const zeroDraft = await postSetup(url, data.operator, "/api/v1/ar-invoices", { shipmentIds: [Number(shipment.id)], dueDate: today });
  expect(zeroDraft.totalAmount).toBe("0.0000");
  await signIn(page, data.operator);
  await page.goto(`/ar/invoices/${zeroDraft.id}`);
  await page.getByRole("button", { name: "確認發票", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "確認發票" });
  await expect(confirmation.getByText(/這張發票有 1 行單價為零。請核對後再確認。/u)).toBeVisible();
  await confirmation.getByRole("button", { name: "確認發票", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^INV-\d{4}-\d{6}$/u })).toBeVisible();

  await page.goto("/ar/invoices/" + data.regularInvoice.id);
  await expect(heading(page, data.regularInvoice.number)).toBeVisible();
  await expect(note).toBeVisible();
  expect(await note.textContent()).toBe(financialNotes);
  await expect(page.locator("[data-finance-proof]")).toHaveCount(0);

  await editFollowup();
  await page.getByRole("link", { name: "列印預覽" }).click();
  await page.emulateMedia({ media: "print" });
  const printed = page.getByRole("article", { name: "發票預覽" });
  const issuer = printed.locator("p").filter({ hasText: "Synthetic financial text" });
  await expect(issuer).toBeVisible();
  await expect(printed).not.toContainText("Internal-only");
  expect(await issuer.textContent()).toBe(printHeader);
  await expect(printed.locator("[data-finance-proof]")).toHaveCount(0);
  const pdf = await page.pdf({ format: "A4", preferCSSPageSize: true });
  expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  expectBrowserClean(observed);
});

test("AR invoice confirmation recovers its event after a lost reply and preserves partial-pack pricing", async ({ page }) => {
  const reversedSource = await shipmentDraftFixture({ after: (callback) => cleanup.push(callback) }, { schema: data.schema });
  const old = (await reversedSource.create(reversedSource.body())).outcome;
  const oldShipping = new ShipmentConfirmationService(reversedSource.options);
  const oldShipped = await reversedSource.execute(async () =>
    oldShipping.completeConfirmation(await oldShipping.startConfirmation(old.id, { eventId: randomUUID(), version: old.version })));
  assert.equal(oldShipped.outcome, "SHIPPED");
  const [[reversalSource]] = await data.db.query("SELECT version, shipment_number AS number FROM shipments WHERE id = ?", [old.id]);
  const reversal = new ShipmentReversalService({ ...reversedSource.options, downstreamRegistry: fixtureRegistry });
  const reverse = await reversedSource.execute(async () => reversal.completeReversalPhaseB(await reversal.startReversal(old.id, {
    eventId: randomUUID(), version: Number(reversalSource.version), reason: "Synthetic shipment fully returned",
    goodsUnderCompanyControl: true, goodsReturnedToOriginalBins: true
  })));
  assert.equal(reverse.outcome, "REVERSED");
  const source = await shipmentDraftFixture({ after: (callback) => cleanup.push(callback) }, { schema: data.schema });
  await source.s.insert("customer_address_purposes", {
    address_id: source.s.addressId, customer_id: source.s.customerId, purpose_code: "billing",
    is_default: 1, created_at: source.s.now, updated_at: source.s.now
  });
  await data.db.execute(`UPDATE sales_order_lines SET uom_code_snapshot = 'BOX', to_base_factor_snapshot = 5,
    ordered_quantity = 1, unit_selling_price = 10, line_amount = 10 WHERE id = ?`, [source.s.lineId]);
  const shipment = (await source.create(source.body())).outcome;
  const shipping = new ShipmentConfirmationService(source.options);
  const observed = observe(page);
  await signIn(page, data.operator);
  const [[{ number }]] = await data.db.query("SELECT shipment_number AS number FROM shipments WHERE id = ?", [shipment.id]);
  // Keep the API and real MySQL data, with a one-row page so this fixture can exercise navigation.
  await page.route("**/api/v1/shipments?*", (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("pageSize", "1");
    return route.continue({ url: url.href });
  });
  await page.goto("/ar/invoices/new");
  const search = page.getByLabel("出貨單號或銷售單號", { exact: true });
  const searchShipments = page.getByRole("button", { name: "搜尋已出貨", exact: true });
  const listResponse = () => page.waitForResponse((res) => new URL(res.url()).pathname === "/api/v1/shipments" && res.ok());
  async function expectExcluded(shipmentNumber) {
    await search.fill(shipmentNumber);
    const result = listResponse();
    await searchShipments.click();
    const response = await result;
    expect(new URL(response.url()).searchParams.getAll("status")).toEqual(["SHIPPED"]);
    expect((await response.json()).data.items).toEqual([]);
    await expect(page.getByText("沒有符合條件的已出貨出貨單。", { exact: true })).toBeVisible();
  }

  const [[{ status }]] = await data.db.query("SELECT status FROM fulfillments WHERE id = ?", [source.created.outcome.id]);
  expect(status).toBe("PICKED");
  await expectExcluded(number);
  const started = await source.execute(() => shipping.startConfirmation(shipment.id, { eventId: randomUUID(), version: shipment.version }));
  expect(started.outcome).toBe("SHIPPING");
  await expectExcluded(number);
  await expectExcluded(reversalSource.number);
  const shipped = await source.execute(() => shipping.completeConfirmation(started));
  expect(shipped.outcome).toBe("SHIPPED");
  const [[{ orderNumber }]] = await data.db.query("SELECT sales_order_number AS orderNumber FROM sales_orders WHERE id = ?", [source.s.orderId]);
  expect(orderNumber).not.toBe(number);
  await search.fill(orderNumber);
  const byOrder = listResponse();
  await searchShipments.click();
  const orderResponse = await byOrder;
  expect(new URL(orderResponse.url()).searchParams.get("q")).toBe(orderNumber);
  const result = (await orderResponse.json()).data;
  expect(result.total).toBe(1);
  expect(result.items[0]).toMatchObject({ id: String(shipment.id), number, salesOrder: { number: orderNumber } });
  await writeFile(test.info().outputPath("AR087-by-order.json"), await orderResponse.body());
  await expect(page.getByRole("checkbox", { name: "選擇 " + number, exact: true })).toBeVisible();
  await search.clear();
  const firstPage = listResponse();
  await page.getByRole("button", { name: "搜尋已出貨", exact: true }).click();
  const { total, pageSize } = (await (await firstPage).json()).data;
  expect(pageSize).toBe(1);
  expect(total).toBeGreaterThan(1);
  await expect(page.getByText(`共 ${total} 張出貨單`, { exact: true })).toBeVisible();
  await expect(page.getByText("第 1／" + total + " 頁", { exact: true })).toBeVisible();
  const chosen = page.getByRole("checkbox", { name: "選擇 " + number, exact: true });
  await chosen.click();
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await expect(page.getByText("第 2／" + total + " 頁", { exact: true })).toBeVisible();
  await expect(chosen).toHaveCount(0);
  await expect(page.getByText(/已選 1 張/u)).toBeVisible();
  await page.getByRole("button", { name: "上一頁", exact: true }).click();
  await expect(chosen).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "下一頁", exact: true }).click();
  await expect(page.getByText("第 2／" + total + " 頁", { exact: true })).toBeVisible();
  await page.getByLabel("到期日（留空按付款條款）", { exact: true }).fill(data.today);
  const created = page.waitForResponse((res) =>
    res.request().method() === "POST" && new URL(res.url()).pathname === "/api/v1/ar-invoices");
  await page.getByRole("button", { name: "建立發票草稿", exact: true }).click();
  const accepted = await created;
  expect(accepted.status()).toBe(200);
  expect(accepted.request().postDataJSON().shipmentIds).toEqual([Number(shipment.id)]);
  const draft = (await accepted.json()).data;
  expect(draft.totalAmount).toBe("6.0000");
  await expect(page).toHaveURL(new RegExp("/ar/invoices/" + draft.id + "$", "u"));
  const [[{ baseUom }]] = await data.db.execute("SELECT base_uom_code_snapshot AS baseUom FROM shipment_lines WHERE shipment_id = ?", [shipment.id]);
  await expect(page.getByRole("cell", { name: `3 ${baseUom}（單價 10.0000 為每 BOX）`, exact: true })).toBeVisible();
  const editNotes = page.getByRole("button", { name: "編輯備註", exact: true });
  const noteField = page.getByLabel("草稿備註", { exact: true });
  const saveNotes = page.getByRole("button", { name: "儲存備註", exact: true });
  await editNotes.click();
  await expect(saveNotes).toBeDisabled();
  await noteField.fill("Synthetic discarded draft");
  await expect(page.getByRole("button", { name: "確認發票", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "取消編輯", exact: true }).click();
  await editNotes.click();
  await expect(noteField).toHaveValue("");
  await noteField.fill("文".repeat(2001));
  await expect(page.getByText("備註最多 2000 字", { exact: true })).toBeVisible();
  await expect(saveNotes).toBeDisabled();
  const draftNote = "合成備註 <b>文字</b>\n第二行";
  await noteField.fill(draftNote);
  await saveNotes.click();
  await expect(page.getByText(draftNote, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(draftNote, { exact: true })).toBeVisible();
  const path = `/api/v1/ar-invoices/${draft.id}/confirm`, endpoint = "**" + path;
  let committed, eventId;
  await page.route(endpoint, async (route) => {
    const request = route.request();
    eventId = request.postDataJSON().eventId;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    committed = (await response.json()).data;
    await route.abort("failed");
  });
  await clickAndConfirm(page, "確認發票");
  await expect(page.getByTestId("ar-invoice-uncertain")).toBeVisible();
  await page.unroute(endpoint);
  const retry = page.getByRole("button", { name: "重試確認結果" });
  await expect(retry).toBeVisible();
  const replayed = page.waitForResponse((response) =>
    new URL(response.url()).pathname === path && response.request().method() === "POST");
  await retry.click();
  const response = await replayed;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON().eventId).toBe(eventId);
  expect(response.request().headers()["idempotency-key"]).toBe(eventId);
  const recovered = (await response.json()).data;
  expect([recovered.id, recovered.number, recovered.version]).toEqual([draft.id, committed.number, committed.version]);
  await expect(heading(page, committed.number)).toBeVisible();
  await expect(page.getByTestId("ar-invoice-uncertain")).toHaveCount(0);
  await page.reload();
  await expect(heading(page, committed.number)).toBeVisible();
  await expect(editNotes).toHaveCount(0);
  await expect(page.getByText(draftNote, { exact: true })).toBeVisible();
  const [[counts]] = await data.db.execute(`SELECT
    (SELECT COUNT(*) FROM ar_operation_requests WHERE event_id = ?) AS requests,
    (SELECT COUNT(*) FROM ar_audit_logs WHERE action = 'invoice.confirmed' AND target_id = ?) AS audits`, [eventId, draft.id]);
  expect([Number(counts.requests), Number(counts.audits)]).toEqual([1, 1]);
  await page.goto("/ar/invoices/new");
  await search.fill(number);
  await searchShipments.click();
  await expect(chosen).toBeDisabled();
  await expect(page.getByRole("link", { name: committed.number, exact: true })).toHaveAttribute("href", `/ar/invoices/${draft.id}`);
  await page.goto(`/ar/invoices/${draft.id}`);
  await voidDocument(page, "作廢發票", "合成發票更正測試");
  expect(observed.failed.splice(0)).toEqual([["net::ERR_FAILED", path]]);
  observed.console = observed.console.filter((message) => message !== "Failed to load resource: net::ERR_FAILED");
  expectBrowserClean(observed);
});
