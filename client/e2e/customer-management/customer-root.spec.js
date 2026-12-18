import { expect, test } from "@playwright/test";
import { Buffer } from "node:buffer";
import process from "node:process";

const user = { id: 1, username: "customer-manager", displayName: "Customer Manager", roles: [], permissions: ["customer.view", "customer.mgmt"] };
const customer = { id: 7, code: "CUS-007", legalName: "Evergreen Customer", displayName: "Evergreen", defaultCurrencyCode: "HKD", status: "draft", updatedAt: "2026-09-22T00:00:00.000Z" };
const editOptions = {
  paymentTerms: [{ id: 11, code: "NET30", name: "月結三十天" }, { id: 21, code: "NET60", name: "月結六十天" }],
  accountManagers: [{ id: 12, name: "第一位負責人" }, { id: 22, name: "第二位負責人" }]
};
const catalogs = {
  categories: [{ id: 13, name: "企業客戶" }, { id: 23, name: "零售客戶" }],
  industries: [{ id: 14, name: "批發行業" }, { id: 24, name: "製造行業" }],
  territories: [{ id: 15, name: "香港地區" }, { id: 25, name: "澳門地區" }]
};

async function installApi(page, { sessionUser = user, customerStatus = "draft", getDetailStatus = () => customerStatus, listRows, businessFields = false, approvalComparison, withdrawalRequest, requireCreationApproval = false, catalogItems = catalogs } = {}) {
  const calls = [];
  let historyFailed = false;
  let createdCustomer = null;
  let correctedCustomer = null;
  let withdrawnReason = "";
  const importJob = { id: 12, templateVersion: "v1", mode: "upsert", activationMode: "draft", sourceStorageStatus: "active", resultStorageStatus: null, status: "ready_with_errors", totalCount: 2, validCount: 1, warningCount: 0, invalidCount: 1, successCount: 0, failedCount: 0, skippedCount: 0, lastErrorCode: "", errorSummary: "", createdBy: 1, confirmedBy: null, createdAt: 1700000000000, updatedAt: 1700000000000, confirmedAt: null, completedAt: null, version: 2 };
  const importRows = [
    { rowNumber: 1, operation: "create", matchCustomerId: null, expectedCustomerVersion: null, normalizedPayload: { customerCode: "CUS-NEW" }, status: "valid", appliedCustomerId: null, errors: [], warnings: [], startedAt: null, completedAt: null, version: 1 },
    { rowNumber: 2, operation: "create", matchCustomerId: null, expectedCustomerVersion: null, normalizedPayload: {}, status: "invalid", appliedCustomerId: null, errors: [{ field: "legalName", code: "REQUIRED", message: "必須填寫法定名稱" }], warnings: [], startedAt: null, completedAt: null, version: 1 }
  ];
  const state = { addresses: [], contacts: [], identifiers: [], credit: { configured: false, creditLimit: null, currencyCode: null, status: "not_configured", policyVersion: null }, banks: [{ id: 9, customerId: 7, accountHolderName: "Evergreen Customer", bankName: "Example Bank", bankCountryCode: "HK", bankCode: "001", branchCode: "002", swiftBic: "EXAMPLHH", accountCurrencyCode: "HKD", purposeCode: "general", maskedAccountNumber: "••••••••9001", isDefault: true, status: "active", version: 2, updatedAt: 1 }], attachments: [
    { id: 4, customerId: 7, displayName: "Customer contract", documentType: "contract", sensitivity: "general", originalFilename: "contract.pdf", mimeType: "application/pdf", extension: "pdf", sizeBytes: 20, storageClass: "general_private", scanStatus: "clean", status: "active", sortOrder: 0, notes: "", version: 1, updatedAt: 1 },
    { id: 5, customerId: 7, displayName: "Bank proof image", documentType: "bank_proof", sensitivity: "bank_sensitive", originalFilename: "bank-proof.png", mimeType: "image/png", extension: "png", sizeBytes: 20, storageClass: "bank_sensitive_private", scanStatus: "clean", status: "active", sortOrder: 1, notes: "", version: 1, updatedAt: 1 }
  ] };
  await page.addInitScript((sessionUser) => {
    localStorage.setItem("erp.token", "browser-test-token");
    localStorage.setItem("erp.token.deadline", String(Date.now() + 3_600_000));
    localStorage.setItem("erp.session.deadline", String(Date.now() + 7_200_000));
    window.__customerUser = sessionUser;
  }, sessionUser);
  await page.route("http://localhost:3000/api/v1/**", async (route) => {
    const request = route.request(); const url = new URL(request.url()); const path = url.pathname;
    let body = null;
    try { body = request.postDataJSON?.() ?? null; } catch { body = null; }
    calls.push({ method: request.method(), path, body, query: Object.fromEntries(url.searchParams) });
    const headers = { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "http://127.0.0.1:5204" };
    const ok = (data) => route.fulfill({ status: 200, headers, body: JSON.stringify({ success: true, data, meta: { requestId: "customer-browser" } }) });
    if (path === "/api/v1/user/me") return ok(sessionUser);
    if (path === "/api/v1/customer-lookups/filter-options") return ok({
      currencies: [{ code: "HKD", name: "Hong Kong Dollar", status: "ACTIVE" }, { code: "USD", name: "US Dollar", status: "INACTIVE" }],
      paymentTerms: [], accountManagers: []
    });
    if (path === "/api/v1/customer-lookups/edit-options") return ok(businessFields ? editOptions : { paymentTerms: [], accountManagers: [] });
    if (request.method() === "GET" && path === "/api/v1/customers") {
      if (!listRows) return ok({ items: [{ ...customer, status: customerStatus }], total: 1 });
      const pageNumber = Number(url.searchParams.get("page") ?? 1);
      const pageSize = Number(url.searchParams.get("pageSize") ?? 20);
      const offset = (pageNumber - 1) * pageSize;
      const query = url.searchParams.get("q")?.toLowerCase();
      const currency = url.searchParams.get("currencyCode");
      const catalogFilters = ["categoryId", "industryId", "territoryId"].filter(key => url.searchParams.has(key));
      const matching = listRows.filter(row => (!query || row.legalName.toLowerCase().includes(query)) &&
        (!currency || row.defaultCurrencyCode === currency) &&
        catalogFilters.every(key => row[key] === Number(url.searchParams.get(key))));
      return ok({ items: matching.slice(offset, offset + pageSize).map(row => ({ ...row, status: customerStatus })), total: matching.length });
    }
    if (request.method() === "GET" && /^\/api\/v1\/customers\/(7|8)$/u.test(path)) { const id = Number(path.split("/").at(-1)); return ok({ ...customer, id, code: `CUS-00${id}`, legalName: id === 8 ? "Second Customer" : customer.legalName, status: getDetailStatus(id), tradingName: "Evergreen", defaultPaymentTermId: null, accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null, generalPhone: "", generalEmail: "", website: "", notes: "", version: 2, ...state, ...(id === 7 ? { ...correctedCustomer, withdrawalRequest } : null) }); }
    if (request.method() === "GET" && /^\/api\/v1\/customers\/(7|8)\/completeness$/u.test(path)) return ok({ customerId: Number(path.split("/")[4]), issues: [], warnings: [{ field: "credit", code: "CREDIT_POLICY_MISSING", message: "尚未設定信用政策（不等同 0 額度）" }] });
    if (request.method() === "GET" && path === "/api/v1/customers/41" && createdCustomer) {
      const { defaultPaymentTermId, accountManagerUserId, categoryId, industryId, territoryId } = createdCustomer;
      return ok({
        ...createdCustomer,
        defaultPaymentTermName: editOptions.paymentTerms.find(({ id }) => id === defaultPaymentTermId)?.name,
        accountManagerName: editOptions.accountManagers.find(({ id }) => id === accountManagerUserId)?.name,
        categoryName: catalogs.categories.find(({ id }) => id === categoryId)?.name,
        industryName: catalogs.industries.find(({ id }) => id === industryId)?.name,
        territoryName: catalogs.territories.find(({ id }) => id === territoryId)?.name
      });
    }
    if (request.method() === "GET" && path === "/api/v1/customers/41/completeness") return ok({ customerId: 41, issues: [], warnings: [] });
    if (request.method() === "GET" && path === "/api/v1/customers/7/audit-logs") {
      const actor = url.searchParams.get("actor");
      if (actor === "temporarily-unavailable" && !historyFailed) {
        historyFailed = true;
        return route.fulfill({ status: 503, headers, body: JSON.stringify({
          success: false, error: { code: "UNAVAILABLE", message: "暫時無法載入歷程" }
        }) });
      }
      const bank = url.searchParams.get("targetType") === "bank";
      const entry = { id: 1, occurredAt: 1700000000000, actorUsername: "customer-manager", targetLabel: "CUS-007",
        action: bank ? "bank.update" : "customer.update", targetType: bank ? "bank" : "customer",
        reason: bank ? "調整銀行資料" : "修訂法定名稱", requestId: "history-fixture",
        detail: bank ? { after: { changedFields: ["bankName", "accountNumber"] } } :
          { before: { legalName: "Old Name" }, after: { legalName: "Evergreen Customer" } } };
      const items = actor && actor !== entry.actorUsername ? [] : [entry];
      return ok({ items, total: actor ? items.length : 21,
        page: Number(url.searchParams.get("page") ?? 1), pageSize: Number(url.searchParams.get("pageSize") ?? 20) });
    }
    if (request.method() === "GET" && /^\/api\/v1\/customers\/(7|8)\/bank-accounts$/u.test(path)) { const customerId = Number(path.split("/")[4]); return ok({ items: state.banks.map((bank) => ({ ...bank, customerId, bankName: customerId === 8 ? "Second Bank" : bank.bankName })) }); }
    if (request.method() === "GET" && /^\/api\/v1\/customers\/(7|8)\/attachments$/u.test(path)) { const allowed = sessionUser.permissions.includes("customer.bank.view"); return ok({ items: state.attachments.filter((item) => item.sensitivity === "general" || allowed), restrictedCount: allowed ? 0 : 1 }); }
    if (request.method() === "POST" && path === "/api/v1/customers/7/attachments/5/download-session") return ok({ token: "browser-attachment-session", expiresAt: Date.now() + 60_000 });
    if (request.method() === "GET" && path === "/api/v1/customers/7/attachments/5/preview") return route.fulfill({ status: request.headers()["x-customer-attachment-session"] === "browser-attachment-session" ? 200 : 403, headers: { "content-type": "image/png", "cache-control": "private, no-store", pragma: "no-cache", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'", "access-control-allow-origin": "http://127.0.0.1:5204" }, body: Buffer.from("89504e470d0a1a0a0000000049454e44ae426082", "hex") });
    if (request.method() === "POST" && path === "/api/v1/customers/7/bank-accounts/9/reveal") return ok({ id: 9, accountNumber: "123456789001", revealedAt: Date.now(), expiresInSeconds: 30 });
    if (request.method() === "GET" && path === "/api/v1/customer-lookups/currencies") return ok({ items: [
      { code: "HKD", name: "Hong Kong Dollar", decimalPlaces: 2, status: "ACTIVE", version: 1 },
      ...(businessFields ? [{ code: "USD", name: "US Dollar", decimalPlaces: 2, status: "ACTIVE", version: 1 }] : [])
    ] });
    if (request.method() === "POST" && path === "/api/v1/customers/duplicates/check") return ok({ code: [], legalName: [], tradingName: [] });
    if (request.method() === "POST" && path === "/api/v1/customers/create") {
      if (requireCreationApproval && body.activate && !body.approverUserId) {
        return route.fulfill({ status: 400, headers, body: JSON.stringify({ success: false, error: { code: "APPROVER_REQUIRED", message: "目前設定要求指定審批人" } }) });
      }
      createdCustomer = {
        ...customer, ...body, id: 41, code: body.customerCode, status: body.activate ? (requireCreationApproval ? "pending_approval" : "active") : "draft", version: 1,
        addresses: [], contacts: [], identifiers: [], credit: state.credit
      };
      return ok({ customer: createdCustomer, operation: { id: "op-41" } });
    }
    if (request.method() === "POST" && path === "/api/v1/customers/41/update" && createdCustomer) {
      createdCustomer = { ...createdCustomer, ...body, version: createdCustomer.version + 1 };
      return ok({ customer: createdCustomer, operation: { id: "op-41-update" } });
    }
    if (request.method() === "POST" && path === "/api/v1/customers/7/code/change") {
      const requestHeaders = request.headers();
      calls.at(-1).signed = ["x-device-id", "x-device-signature", "x-device-timestamp", "x-device-nonce", "idempotency-key"]
        .every((name) => Boolean(requestHeaders[name]));
      if (!correctedCustomer) correctedCustomer = { code: customer.code, version: 3 };
      if (body.version !== correctedCustomer.version) {
        return route.fulfill({ status: 409, headers, body: JSON.stringify({
          success: false, error: { code: "VERSION_CONFLICT", message: "客戶已被其他人修改" }
        }) });
      }
      correctedCustomer = { code: body.customerCode, version: correctedCustomer.version + 1 };
      return ok({ ...customer, ...correctedCustomer });
    }
    if (request.method() === "POST" && path === "/api/v1/customers/7/addresses/create") { state.addresses.push({ id: 9, customerId: 7, ...body, status: "active", version: 1 }); return ok({ id: 9, customerId: 7, status: "active", version: 1, purposes: body.purposes }); }
    if (request.method() === "POST" && path === "/api/v1/customers/7/suspend") return route.fulfill({ status: 409, headers, body: JSON.stringify({ success: false, error: { code: "VERSION_CONFLICT", message: "客戶已被其他人修改" } }) });
    if (request.method() === "POST" && path === "/api/v1/customers/7/activate") {
      if (!body.approverUserId) return route.fulfill({ status: 400, headers, body: JSON.stringify({ success: false, error: { code: "APPROVER_REQUIRED", message: "目前設定要求指定審批人" } }) });
      return ok({ id: 11, customerId: 7, customerStatus: "pending_approval", status: "pending", version: 1 });
    }
    if (request.method() === "POST" && path === "/api/v1/customers/7/archive") return route.fulfill({ status: 409, headers, body: JSON.stringify({ success: false, error: { code: "CUSTOMER_REFERENCED", message: "客戶已有下游引用", details: { providers: [{ id: "sales", status: "REFERENCE", referenceCount: 3 }] } } }) });
    if (request.method() === "POST" && path === "/api/v1/customers/7/approval/withdraw") {
      withdrawnReason = body.reason;
      return ok({ id: 11, customerId: 7, customerStatus: "draft", status: "withdrawn", version: 2 });
    }
    if (request.method() === "GET" && path === "/api/v1/customer-approvals") return ok({ items: [{ id: 11, customerId: 7, customerCode: "CUS-007", legalName: "Evergreen Customer", customerStatus: "pending_approval", status: "pending", requester: { id: 1, username: "maker", displayName: "Maker" }, assignedApprover: { id: 9, username: "checker", displayName: "Checker" }, requestNote: "請覆核", requestedAt: 1700000000000, decidedAt: null, version: 1 }], total: 1, page: 1, pageSize: 20 });
    if (request.method() === "GET" && path === "/api/v1/customer-approvals/11") return ok({ id: 11, customerId: 7, customerCode: "CUS-007", legalName: "Evergreen Customer", customerStatus: "pending_approval", status: "pending", requester: { id: 1, username: "maker", displayName: "Maker" }, assignedApprover: { id: 9, username: "checker", displayName: "Checker" }, requestNote: "請覆核", requestedAt: 1700000000000, decidedAt: null, version: 1, decidedBy: null, decisionReason: "", customerVersion: 2, currentCustomerVersion: 3, stale: true, submitted: { customerCode: "CUS-007", legalName: "Evergreen Customer", defaultCurrencyCode: "HKD", defaultPaymentTermId: null, identifiers: [], creditStatus: "normal" }, current: { customerCode: "CUS-007", legalName: "Evergreen Trading", defaultCurrencyCode: "HKD", defaultPaymentTermId: null, identifiers: [], creditStatus: "normal" }, changedFields: ["legalName"], ...approvalComparison, ...(withdrawnReason ? { status: "withdrawn", customerStatus: "draft", decisionReason: withdrawnReason } : null) });
    if (request.method() === "GET" && path === "/api/v1/customer-approvers") return ok({ items: [{ id: 10, username: "other", displayName: "Other Approver" }] });
    if (request.method() === "POST" && path === "/api/v1/customer-approvals/11/reassign") return ok({ id: 11, assignedApproverId: body.approverUserId, version: 2, replayed: false });
    if (request.method() === "GET" && path === "/api/v1/customer-settings") return ok({ requireActivationApproval: false, version: 4, updatedAt: 1700000000000, updatedBy: 1 });
    if (request.method() === "GET" && path === "/api/v1/customer-settings/history") return ok({ items: [], total: 0, page: 1, pageSize: 20 });
    if (request.method() === "POST" && path === "/api/v1/customer-settings/update") return ok({ requireActivationApproval: body.requireActivationApproval, version: 5, updatedAt: 1700000001000, updatedBy: 3 });
    if (request.method() === "GET" && path.startsWith("/api/v1/customer-catalog/")) {
      const items = businessFields ? catalogItems[path.split("/").at(-1)] ?? [] : [];
      return ok({ items: items.map(item => ({ ...item, status: "active" })) });
    }
    if (request.method() === "POST" && path === "/api/v1/customer-catalog/categories/create") return ok({ id: 21, code: body.code, name: body.name, description: body.description, status: "active", sortOrder: body.sortOrder, version: 1, createdAt: 1, updatedAt: 1 });
    if (request.method() === "GET" && path === "/api/v1/customer-imports/template") return route.fulfill({ status: 200, headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=customer-import-template.csv" }, body: "customerCode,legalName\r\n" });
    if (request.method() === "POST" && path === "/api/v1/customer-imports/upload") return ok({ ...importJob, status: "uploaded", sourceStorageStatus: "active", version: 1 });
    if (request.method() === "GET" && path === "/api/v1/customer-imports") return ok({ items: [importJob], total: 1, page: 1, pageSize: 20 });
    if (request.method() === "GET" && path === "/api/v1/customer-imports/12") return ok({ job: importJob, rows: importRows, total: 2, page: 1, pageSize: 20 });
    if (request.method() === "POST" && path === "/api/v1/customer-imports/12/confirm") { Object.assign(importJob, { activationMode: body.activationMode, resultStorageStatus: "active", status: "completed_with_errors", successCount: 1, failedCount: 0, skippedCount: 1, confirmedBy: 1, confirmedAt: Date.now(), completedAt: Date.now(), version: 3 }); return ok(importJob); }
    if (request.method() === "POST" && path === "/api/v1/customer-imports/12/cancel") { Object.assign(importJob, { status: "cancelled", version: importJob.version + 1 }); return ok(importJob); }
    if (request.method() === "GET" && path === "/api/v1/customer-imports/12/result") return route.fulfill({ status: 200, headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=customer-import-12-result.csv" }, body: "rowNumber,status\r\n1,applied\r\n2,skipped\r\n" });
    if (request.method() === "POST" && path === "/api/v1/customer-exports/create") return ok({ id: 21, filters: body.filters, status: "completed", resultStorageStatus: "active", totalCount: 1, expiresAt: Date.now() + 3600000, lastErrorCode: "", errorSummary: "", createdBy: 1, createdAt: Date.now(), updatedAt: Date.now(), completedAt: Date.now(), version: 2 });
    if (request.method() === "GET" && path === "/api/v1/customer-exports/21/result") return route.fulfill({ status: 200, headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=customers-export-21.csv" }, body: "id,customerCode,legalName,status\r\n7,CUS-007,'+Evergreen Customer,active\r\n" });
    return route.fulfill({ status: 404, headers, body: JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: `${request.method()} ${path}` } }) });
  });
  return calls;
}

function collectConsole(page, { ignore = [] } = {}) {
  const problems = [];
  page.on("console", (message) => { if (["error", "warning"].includes(message.type()) && !ignore.some((text) => message.text().includes(text))) problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  return problems;
}

test("@technical missing filters intersect, survive refresh and clear without exposing bank options", async ({ page }) => {
  const problems = collectConsole(page);
  await installApi(page);
  const listRequest = () => page.waitForRequest(r => new URL(r.url()).pathname === "/api/v1/customers");
  await page.goto("/customers?page=2&missing=paymentTerm");
  const filter = page.getByRole("combobox", { name: /缺少資料/ });
  await filter.click();
  await expect(page.getByRole("option", { name: /銀行/ })).toHaveCount(0);
  await page.getByRole("option", { name: "一般附件", exact: true }).click();
  await page.keyboard.press("Escape");
  const [request] = await Promise.all([listRequest(), page.getByRole("button", { name: "套用篩選" }).click()]);
  const expected = ["paymentTerm", "generalAttachment"];
  expect(new URL(request.url()).searchParams.getAll("missing")).toEqual(expected);
  expect(new URL(request.url()).searchParams.get("page")).toBe("1");
  await expect.poll(() => new URL(page.url()).searchParams.getAll("missing")).toEqual(expected);
  const [refreshed] = await Promise.all([listRequest(), page.reload()]);
  expect(new URL(refreshed.url()).searchParams.getAll("missing")).toEqual(expected);
  const [cleared] = await Promise.all([listRequest(), page.getByRole("button", { name: "清除進階篩選" }).click()]);
  expect(new URL(cleared.url()).searchParams.has("missing")).toBe(false);
  await expect.poll(() => new URL(page.url()).searchParams.has("missing")).toBe(false);
  expect(problems).toEqual([]);
});

test("@technical list keeps the query in the URL and opens a customer detail", async ({ page }) => {
  const filterCatalogs = {
    categories: [{ id: 13, name: "企業客戶", status: "active" }],
    industries: [{ id: 14, name: "批發行業", status: "active" }],
    territories: [{ id: 15, name: "香港地區", status: "active" }]
  };
  const listRows = Array.from({ length: 20 }, (_, index) => index === 10 ? customer : {
    ...customer, defaultCurrencyCode: index < 10 ? "USD" : "HKD", id: 100 + index, code: `${index < 10 ? "A" : "Z"}-PAGE-${String(index + 1).padStart(2, "0")}`, legalName: `Fixture ${index + 1}`,
    categoryId: index === 9 ? 23 : 13, industryId: index === 8 ? 24 : 14, territoryId: index === 7 ? 25 : 15
  });
  const problems = collectConsole(page);
  const calls = await installApi(page, { listRows, businessFields: true, catalogItems: filterCatalogs });
  await page.goto("/customers?q=Evergreen");
  await expect(page.getByRole("heading", { name: "客戶" })).toBeVisible();
  await expect(page.getByText("Evergreen Customer")).toBeVisible();
  await expect(page).toHaveURL(/q=Evergreen/);
  await page.getByRole("link", { name: "查看 CUS-007 詳情" }).click();
  await expect(page.getByRole("heading", { name: "CUS-007 — Evergreen Customer" })).toBeVisible();
  expect(calls.some((call) => call.path === "/api/v1/customers" && call.query.q === "Evergreen")).toBe(true);
  await page.goto("/customers?sortBy=code&descending=false");
  const sizeControl = page.getByRole("combobox", { name: "每頁列數：" });
  await sizeControl.click();
  await page.getByRole("option", { name: "10", exact: true }).click();
  await page.getByRole("button", { name: "下一頁" }).click();
  const rowLinks = page.getByRole("link", { name: /查看 .* 詳情/u });
  const expected = listRows.slice(10).map(row => `查看 ${row.code} 詳情`);
  const expectSecondPage = async () => {
    await expect(rowLinks).toHaveCount(10);
    expect(await rowLinks.evaluateAll(links => links.map(link => link.getAttribute("aria-label")))).toEqual(expected);
    expect(calls.filter(call => call.path === "/api/v1/customers").at(-1).query)
      .toMatchObject({ page: "2", pageSize: "10", sortBy: "code", sortDirection: "asc" });
  };
  await expect(rowLinks.first()).toHaveAccessibleName(expected[0]);
  await page.reload();
  await expectSecondPage();
  await page.getByRole("link", { name: "查看 CUS-007 詳情" }).click();
  await expect(page.getByRole("heading", { name: "CUS-007 — Evergreen Customer" })).toBeVisible();
  await page.goBack();
  await expectSecondPage();
  await page.goto("/customers?page=99&pageSize=10&sortBy=code&descending=false");
  await expectSecondPage();
  await expect(page).toHaveURL(/page=2(?:&|$)/);
  await page.getByText("更多篩選", { exact: true }).click();
  await page.getByRole("combobox", { name: "預設貨幣" }).click();
  await page.getByRole("option", { name: "USD · US Dollar（已停用）", exact: true }).click();
  await page.getByRole("button", { name: "套用篩選" }).click();
  await expect(rowLinks.first()).toHaveAccessibleName(`查看 ${listRows[0].code} 詳情`);
  await expect(page).toHaveURL(/currencyCode=USD/);
  const filteredRequest = calls.filter(call => call.path === "/api/v1/customers").at(-1).query;
  expect(filteredRequest).toMatchObject({ page: "1", pageSize: "10", sortBy: "code", sortDirection: "asc", currencyCode: "USD" });
  await page.reload();
  await expect(rowLinks).toHaveCount(10);
  expect(await rowLinks.evaluateAll(links => links.map(link => link.getAttribute("aria-label"))))
    .toEqual(listRows.slice(0, 10).map(row => `查看 ${row.code} 詳情`));
  expect(calls.filter(call => call.path === "/api/v1/customers").at(-1).query).toEqual(filteredRequest);
  for (const [label, name] of [["客戶分類", "企業客戶"], ["行業", "批發行業"], ["地區", "香港地區"]]) {
    await page.getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", { name, exact: true }).click();
  }
  await page.getByRole("button", { name: "套用篩選" }).click();
  const catalogFilters = { categoryId: "13", industryId: "14", territoryId: "15" };
  for (const [key, value] of Object.entries(catalogFilters)) await expect(page).toHaveURL(new RegExp(key + "=" + value));
  await expect(rowLinks).toHaveCount(7);
  expect(calls.filter(call => call.path === "/api/v1/customers").at(-1).query).toMatchObject({ ...filteredRequest, ...catalogFilters });
  await page.reload();
  await expect(rowLinks).toHaveCount(7);
  for (const name of ["企業客戶", "批發行業", "香港地區"]) await expect(page.getByText(name, { exact: true })).toBeVisible();
  expect(calls.filter(call => call.path === "/api/v1/customers").at(-1).query).toMatchObject({ ...filteredRequest, ...catalogFilters });
  expect(calls.filter(call => call.path.startsWith("/api/v1/customer-catalog/")).slice(-3)).toEqual(
    expect.arrayContaining(Object.keys(filterCatalogs).map(catalog => expect.objectContaining({
      path: "/api/v1/customer-catalog/" + catalog, query: { includeInactive: "false" }
    })))
  );
  await page.getByRole("button", { name: "清除進階篩選" }).click();
  await expect(rowLinks.nth(7)).toHaveAccessibleName("查看 " + listRows[7].code + " 詳情");
  await expect(page).not.toHaveURL(/categoryId|industryId|territoryId/);
  const clearedRequest = calls.filter(call => call.path === "/api/v1/customers").at(-1).query;
  for (const key of Object.keys(catalogFilters)) expect(clearedRequest).not.toHaveProperty(key);
  expect(problems).toEqual([]);
});

test("@technical core customer actions remain reachable at approved viewport widths", async ({ page }) => {
  const problems = collectConsole(page);
  await installApi(page);
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/customers");
    await expect(page.getByRole("heading", { name: "客戶" })).toBeInViewport();
    await expect(page.getByRole("link", { name: "新增客戶" })).toBeInViewport();
    const detailLink = page.getByRole("link", { name: "查看 CUS-007 詳情" });
    await expect(detailLink).toBeInViewport();
    if (width === 375) {
      await detailLink.click();
      await expect(page.getByRole("heading", { name: "CUS-007 — Evergreen Customer" })).toBeInViewport();
    }
  }
  expect(problems).toEqual([]);
});

test("@technical a manager creates a Draft through the visible form", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page, { businessFields: true });
  const fields = [
    ["預設貨幣", "HKD — Hong Kong Dollar", "USD — US Dollar"],
    ["付款條件", "NET30 — 月結三十天", "NET60 — 月結六十天"],
    ["客戶負責人", "第一位負責人", "第二位負責人"],
    ["客戶分類", "企業客戶", "零售客戶"],
    ["行業", "批發行業", "製造行業"],
    ["地區", "香港地區", "澳門地區"]
  ];
  await page.goto("/customers/new");
  await page.getByLabel("客戶代碼 *").fill("CUS-041");
  await page.getByLabel("法定名稱 *").fill("New Customer");
  for (const [label, creation] of fields) {
    await page.getByLabel(`${label}（選填）`, { exact: true }).click();
    await page.getByRole("option", { name: creation, exact: true }).click();
  }
  await page.getByRole("button", { name: "儲存 Draft" }).click();
  await expect(page.getByText("客戶 CUS-041 已建立；狀態：草稿")).toBeVisible();
  expect(calls.find((call) => call.path === "/api/v1/customers/create")?.body).toMatchObject({
    customerCode: "CUS-041", legalName: "New Customer", defaultCurrencyCode: "HKD", activate: false,
    defaultPaymentTermId: 11, accountManagerUserId: 12, categoryId: 13, industryId: 14, territoryId: 15
  });
  expect(calls.filter((call) => call.path === "/api/v1/customer-lookups/currencies")).toHaveLength(1);
  await expect(page.getByText("補齊資料後啟用或提交審批。")).toBeVisible();
  await expect(page.getByRole("button", { name: "儲存 Draft" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "啟用或提交審批" })).toHaveCount(0);
  const detailLink = page.getByRole("link", { name: "查看客戶詳情" });
  await expect(detailLink).toHaveAttribute("href", "/customers/41");
  await detailLink.click();
  await expect(page.getByRole("heading", { name: "CUS-041 — New Customer" })).toBeVisible();
  for (const value of ["HKD", "月結三十天", "第一位負責人", "企業客戶", "批發行業", "香港地區"]) {
    await expect(page.getByText(value, { exact: true })).toBeVisible();
  }
  await page.getByRole("button", { name: "編輯一般資料" }).click();
  for (const [label, , edited] of fields) {
    await page.getByLabel(label, { exact: true }).click();
    await page.getByRole("option", { name: edited, exact: true }).click();
  }
  await page.getByLabel("修改原因 *").fill("更新客戶業務欄位");
  await page.getByRole("button", { name: "儲存一般資料" }).click();
  await expect(page.getByText("版本 2")).toBeVisible();
  expect(calls.find((call) => call.path === "/api/v1/customers/41/update")?.body).toMatchObject({
    defaultCurrencyCode: "USD", defaultPaymentTermId: 21, accountManagerUserId: 22,
    categoryId: 23, industryId: 24, territoryId: 25, version: 1, reason: "更新客戶業務欄位"
  });
  await page.reload();
  for (const value of ["USD", "月結六十天", "第二位負責人", "零售客戶", "製造行業", "澳門地區"]) {
    await expect(page.getByText(value, { exact: true })).toBeVisible();
  }
  expect(problems).toEqual([]);
});

test("@technical a manager adds an address from the customer detail", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page);
  await page.goto("/customers/7");
  await page.getByRole("tab", { name: "地址 (0)" }).focus(); await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "新增地址" }).focus(); await page.keyboard.press("Enter");
  await expect(page.getByLabel("地址標籤 *")).toBeFocused();
  await page.getByLabel("地址標籤 *").fill("總部");
  await page.getByLabel("地址行 1 *").fill("皇后大道中 1 號");
  await page.getByRole("button", { name: "儲存地址" }).focus(); await page.keyboard.press("Enter");
  await expect(page.getByText("皇后大道中 1 號")).toBeVisible();
  expect(calls.find((call) => call.path.endsWith("/addresses/create"))?.body).toMatchObject({ label: "總部", addressLine1: "皇后大道中 1 號", purposes: [] });
  expect(problems).toEqual([]);
});

test("@technical bank reveal stays masked by default and clears plaintext after its timeout", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page, { sessionUser: { ...user, permissions: ["customer.view", "customer.bank.view", "customer.bank.mgmt"] } });
  await page.clock.install();
  await page.goto("/customers/7");
  await page.getByRole("tab", { name: "銀行帳戶" }).click();
  await expect(page.getByText("••••••••9001")).toBeVisible();
  await expect(page.getByText("123456789001")).toHaveCount(0);
  await page.getByRole("button", { name: "查看 Example Bank 完整帳號" }).click();
  const bankDialog = page.getByRole("dialog", { name: "查看完整銀行帳號", exact: true });
  await bankDialog.getByLabel("原因").fill("核對退款銀行帳戶");
  await bankDialog.getByLabel("你的密碼").fill("browser-secret");
  await bankDialog.getByRole("button", { name: "查看", exact: true }).click();
  await expect(page.getByText("123456789001")).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href, history: history.state }))).not.toContain("123456789001");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.getByText("123456789001")).toHaveCount(0);
  await page.getByRole("button", { name: "查看 Example Bank 完整帳號" }).click();
  await bankDialog.getByLabel("原因").fill("再次核對退款銀行帳戶");
  await bankDialog.getByLabel("你的密碼").fill("browser-secret");
  await bankDialog.getByRole("button", { name: "查看", exact: true }).click();
  await expect(page.getByText("123456789001")).toBeVisible();
  await page.clock.runFor(30_000);
  await expect(page.getByText("123456789001")).toHaveCount(0);
  await page.getByRole("button", { name: "查看 Example Bank 完整帳號" }).click();
  await bankDialog.getByLabel("原因").fill("切換客戶前再次查看帳戶");
  await bankDialog.getByLabel("你的密碼").fill("browser-secret");
  await bankDialog.getByRole("button", { name: "查看", exact: true }).click();
  await expect(page.getByText("123456789001")).toBeVisible();
  await page.evaluate(() => { history.pushState({}, "", "/customers/8"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await expect(page.getByRole("heading", { name: "CUS-008 — Second Customer" })).toBeVisible();
  await expect(page.getByText("123456789001")).toHaveCount(0);
  expect(calls.filter((call) => call.path.endsWith("/bank-accounts/9/reveal"))).toHaveLength(3);
  expect(problems).toEqual([]);
});

test("@technical bank controls remain usable at approved viewport widths", async ({ page }) => {
  const problems = collectConsole(page);
  await installApi(page, { sessionUser: { ...user, permissions: ["customer.view", "customer.bank.view", "customer.bank.mgmt"] } });
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/customers/7");
    await page.getByRole("tab", { name: "銀行帳戶" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("••••••••9001")).toBeInViewport();
    await expect(page.getByRole("button", { name: "新增銀行帳戶" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  expect(problems).toEqual([]);
});

test("@technical sensitive attachment preview is reauthenticated and cleared from browser state", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page, { sessionUser: { ...user, permissions: ["customer.view", "customer.mgmt", "customer.bank.view", "customer.bank.mgmt"] } });
  await page.goto("/customers/7");
  await page.getByRole("tab", { name: "附件" }).click();
  await expect(page.getByText("Bank proof image")).toBeVisible();
  await page.getByRole("button", { name: "預覽 Bank proof image" }).click();
  const previewDialog = page.getByRole("dialog", { name: "預覽敏感附件", exact: true });
  await previewDialog.getByLabel("原因").fill("核對銀行證明附件");
  await previewDialog.getByLabel("你的密碼").fill("browser-secret");
  await previewDialog.getByRole("button", { name: "預覽", exact: true }).click();
  await expect(page.getByRole("heading", { name: "預覽：Bank proof image" })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href, history: history.state }))).not.toContain("browser-attachment-session");
  expect(calls.find((call) => call.path.endsWith("/download-session"))?.body).toMatchObject({ mode: "preview", reason: "核對銀行證明附件", password: "browser-secret" });
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.getByRole("heading", { name: "預覽：Bank proof image" })).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("@technical unauthorized attachment list exposes only a restricted count", async ({ page }) => {
  const problems = collectConsole(page, { ignore: ["status of 503"] }); const calls = await installApi(page, { sessionUser: { ...user, permissions: ["customer.view"] } });
  await page.goto("/customers/7"); await page.getByRole("tab", { name: "附件" }).click();
  await expect(page.getByText("另有 1 份受限制文件")).toBeVisible();
  await expect(page.getByText("Customer contract")).toBeVisible();
  await expect(page.getByText("Bank proof image")).toHaveCount(0);
  await expect(page.getByText("bank-proof.png")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "特批更正客戶代碼" })).toHaveCount(0);
  await expect(page.getByText("不可建立新交易", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "變更歷程" }).click();
  await expect(page.getByText("修訂法定名稱")).toBeVisible();
  await expect(page.getByText("customer-manager", { exact: true })).toBeVisible();
  await page.getByText("查看變更詳情", { exact: true }).click();
  await expect(page.getByText("Old Name", { exact: true })).toBeVisible();
  const historyCalls = () => calls.filter(call => call.path === "/api/v1/customers/7/audit-logs");
  expect(historyCalls()).toHaveLength(1);
  await page.getByRole("button", { name: "下一頁" }).click();
  await expect.poll(() => historyCalls().at(-1).query.page).toBe("2");
  await page.getByRole("textbox", { name: "操作者帳號" }).fill("customer-manager");
  await page.getByRole("combobox", { name: "對象類型" }).click();
  await page.getByRole("option", { name: "銀行帳戶", exact: true }).click();
  const action = page.getByRole("combobox", { name: "動作", exact: true });
  await action.click();
  await expect(action).toHaveAttribute("aria-expanded", "true");
  await expect(action).toHaveAttribute("aria-controls", /.+/u);
  const actionOptions = page.getByRole("listbox").and(page.locator("[id=" + JSON.stringify(await action.getAttribute("aria-controls")) + "]"));
  await expect(actionOptions.getByRole("option").first()).toBeVisible();
  await action.press("End");
  const bankUpdate = actionOptions.getByRole("option", { name: "銀行帳戶 · 修改", exact: true });
  await expect(bankUpdate).toBeVisible();
  await bankUpdate.click();
  await page.getByLabel("開始日期").fill("2023-11-15");
  await page.getByLabel("結束日期").fill("2023-11-15");
  await page.getByRole("button", { name: "套用歷程篩選" }).click();
  await expect.poll(() => historyCalls().at(-1).query).toMatchObject({
    page: "1", actor: "customer-manager", targetType: "bank", action: "bank.update",
    from: String(Date.parse("2023-11-15T00:00:00.000+08:00")),
    to: String(Date.parse("2023-11-15T23:59:59.999+08:00"))
  });
  await expect(page.getByText("調整銀行資料")).toBeVisible();
  await page.getByText("查看變更詳情", { exact: true }).click();
  await expect(page.getByText("變更欄位", { exact: true })).toBeVisible();
  await expect(page.getByText("銀行名稱、帳號", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "操作者帳號" }).fill("temporarily-unavailable");
  await page.getByRole("button", { name: "套用歷程篩選" }).click();
  await expect(page.getByRole("button", { name: "重試" })).toBeVisible();
  await page.getByRole("button", { name: "重試" }).click();
  await expect(page.getByText("沒有資料", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "清除歷程篩選" }).click();
  await expect(page.getByText("修訂法定名稱")).toBeVisible();
  expect(historyCalls().at(-1).query).toEqual({ page: "1", pageSize: "20" });
  expect(problems).toEqual([]);
});

test("@technical lifecycle actions follow role boundaries and keep conflicts actionable", async ({ page }) => {
  const problems = collectConsole(page, { ignore: ["status of 409"] });
  const manager = { ...user, permissions: ["customer.view", "customer.mgmt"] };
  let secondStatus = "pending_approval";
  const calls = await installApi(page, {
    sessionUser: manager, customerStatus: "active",
    getDetailStatus: id => id === 8 ? secondStatus : "active"
  });
  await page.goto("/customers/7");
  await expect(page.getByRole("button", { name: "暫停" })).toBeVisible();
  await expect(page.getByText("不可建立新交易", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "封鎖" })).toHaveCount(0);
  await page.getByRole("button", { name: "暫停" }).click();
  await page.getByLabel("原因 *").fill("暫停進行客戶覆核");
  await page.getByLabel("目前密碼 *").fill("browser-secret");
  await page.getByRole("button", { name: "確認暫停" }).click();
  await expect(page.getByRole("button", { name: "載入最新資料" })).toBeVisible();
  await expect(page.getByLabel("目前密碼 *")).toHaveValue("");
  await page.getByRole("button", { name: "載入最新資料" }).click();
  await page.getByRole("button", { name: "特批更正客戶代碼" }).click();
  const dialog = page.getByRole("dialog", { name: "特批更正客戶代碼" });
  await expect(dialog.getByText("目前代碼：CUS-007")).toBeVisible();
  await dialog.getByLabel("新客戶代碼 *").fill("CUS-007A");
  await dialog.getByLabel("更正原因 *").fill("更正客戶代碼誤植");
  await expect(dialog.getByRole("button", { name: "確認更正代碼" })).toBeDisabled();
  await dialog.getByLabel("目前密碼 *").fill("browser-secret");
  await dialog.getByRole("button", { name: "確認更正代碼" }).click();
  await expect(dialog.getByRole("alert")).toContainText("客戶資料已更新，請載入最新資料後再確認更正");
  expect(calls.find((call) => call.path === "/api/v1/customers/7/code/change")).toMatchObject({
    signed: true, body: { customerCode: "CUS-007A", version: 2, reason: "更正客戶代碼誤植", password: "browser-secret" }
  });
  await expect(dialog.getByLabel("目前密碼 *")).toHaveValue("");
  await dialog.getByLabel("目前密碼 *").fill("browser-secret");
  await expect(dialog.getByRole("button", { name: "確認更正代碼" })).toBeDisabled();
  await dialog.getByRole("button", { name: "載入最新資料" }).click();
  await expect(page.getByText("版本 3")).toBeVisible();
  await page.getByRole("button", { name: "特批更正客戶代碼" }).click();
  await dialog.getByLabel("新客戶代碼 *").fill("CUS-007A");
  await dialog.getByLabel("更正原因 *").fill("更正客戶代碼誤植");
  await dialog.getByLabel("目前密碼 *").fill("browser-secret");
  await dialog.getByRole("button", { name: "確認更正代碼" }).click();
  await expect(page.getByRole("heading", { name: "CUS-007A — Evergreen Customer" })).toBeVisible();
  await expect(page.getByText("版本 4")).toBeVisible();
  const codeCalls = calls.filter((call) => call.path === "/api/v1/customers/7/code/change");
  expect(codeCalls).toHaveLength(2);
  expect(codeCalls[1]).toMatchObject({
    signed: true, body: { customerCode: "CUS-007A", version: 3, reason: "更正客戶代碼誤植", password: "browser-secret" }
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "CUS-007A — Evergreen Customer" })).toBeVisible();
  const labels = {
    draft: "草稿", pending_approval: "待審批", suspended: "已暫停", blocked: "已封鎖", archived: "已封存"
  };
  for (const [status, label] of Object.entries(labels)) {
    secondStatus = status;
    await page.goto("/customers/8");
    await expect(page.getByRole("heading", { name: "CUS-008 — Second Customer" })).toBeVisible();
    await expect(page.getByText(label, { exact: true })).toBeVisible();
    await expect(page.getByText("不可建立新交易", { exact: true })).toBeVisible();
  }
  expect(problems).toEqual([]);
});

test("@technical stale approval shows the diff and cannot be approved", async ({ page }) => {
  const problems = collectConsole(page);
  const checker = { id: 9, username: "checker", displayName: "Checker", roles: [], permissions: ["customer.view", "customer.approval"] };
  await installApi(page, { sessionUser: checker });
  await page.goto("/customer-approvals");
  await page.getByRole("button", { name: "查看 CUS-007 的審批詳情" }).click();
  await expect(page.getByText("這份申請不能批准")).toBeVisible();
  await expect(page.locator('[data-field="legalName"]')).toContainText("Evergreen Trading");
  await expect(page.getByRole("button", { name: "批准" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "拒絕" })).toBeEnabled();
  expect(problems).toEqual([]);
});

test("@technical activation collects an eligible approver when policy requires approval", async ({ page }) => {
  const problems = collectConsole(page, { ignore: ["status of 400"] });
  const calls = await installApi(page, { requireCreationApproval: true });
  await page.goto("/customers/7");
  await page.getByRole("button", { name: "啟用" }).click();
  await page.getByRole("button", { name: "確認啟用" }).click();
  await expect(page.getByLabel("審批人 *")).toBeVisible();
  await page.getByLabel("審批人 *").click();
  await page.getByRole("option", { name: /Other Approver/ }).click();
  await page.getByLabel("提交備註（選填）").fill("請覆核客戶啟用");
  await page.getByRole("button", { name: "確認提交審批" }).click();
  await expect(page.getByRole("button", { name: "啟用" })).toBeVisible();
  expect(calls.filter((call) => call.path.endsWith("/activate")).at(-1)?.body).toMatchObject({ version: 2, approverUserId: 10, requestNote: "請覆核客戶啟用" });
  await expect(page.getByText("客戶 CUS-007 已提交審批，狀態：待審批。等待審批人處理，可在客戶詳情查看審批進度。", { exact: true })).toBeVisible();

  await page.goto("/customers/new");
  await page.getByLabel("客戶代碼 *").fill("CUS-042");
  await page.getByLabel("法定名稱 *").fill("Pending Customer");
  await page.getByLabel("預設貨幣（選填）", { exact: true }).click();
  await page.getByRole("option", { name: "HKD — Hong Kong Dollar", exact: true }).click();
  await page.getByRole("button", { name: "啟用或提交審批" }).click();
  await page.getByLabel("審批人 *").click();
  await page.getByRole("option", { name: /Other Approver/ }).click();
  await page.getByRole("button", { name: "確認提交審批" }).click();
  const result = page.getByRole("status").filter({ hasText: "客戶 CUS-042 已建立；狀態：待審批" });
  await expect(result).toContainText("等待審批人處理，可在客戶詳情查看審批進度。");
  await expect(result.getByRole("link", { name: "查看客戶詳情" })).toHaveAttribute("href", "/customers/41");
  expect(calls.filter((call) => call.path === "/api/v1/customers/create").at(-1)?.body).toMatchObject({
    customerCode: "CUS-042", activate: true, approverUserId: 10
  });
  expect(problems).toEqual([]);
});

// Local only. Supply a short-lived session for a synthetic customer with one draft quotation.
test("@technical local archive lists a quotation from the real API", async ({ page }) => {
  test.skip(Boolean(process.env.CI) || !process.env.CUSTOMER_ARCHIVE_FIXTURE, "Requires an isolated local Customer API fixture");
  const { customerId, token, password } = JSON.parse(process.env.CUSTOMER_ARCHIVE_FIXTURE);
  const api = new URL(process.env.VITE_API_BASE_URL);
  expect(api.hostname).toBe("127.0.0.1");
  expect(process.env.CUSTOMER_TEST_OWN_SERVER).toBe("1");
  const problems = collectConsole(page, { ignore: ["status of 409"] });
  await page.addInitScript(session => {
    localStorage.setItem("erp.token", session);
    localStorage.setItem("erp.token.deadline", String(Date.now() + 3_600_000));
    localStorage.setItem("erp.session.deadline", String(Date.now() + 7_200_000));
  }, token);
  await page.goto(`/customers/${customerId}`);
  await page.getByRole("button", { name: "封存", exact: true }).click();
  await page.getByLabel("原因 *").fill("封存進行客戶覆核");
  await page.getByLabel("目前密碼 *").fill(password);
  const response = page.waitForResponse(res => res.request().method() === "POST" && res.url() === `${api.origin}/api/v1/customers/${customerId}/archive`);
  await page.getByRole("button", { name: "確認封存" }).click();
  const result = await response;
  expect(result.status()).toBe(409);
  expect((await result.json()).error).toMatchObject({
    code: "CUSTOMER_OPEN_FLOWS", details: { blockers: [{ module: "sales", documentType: "quotation" }] }
  });
  await expect(page.getByRole("dialog").getByRole("listitem")).toHaveText(["銷售：報價"]);
  await expect(page.getByRole("dialog").getByRole("list")).not.toContainText("undefined");
  await expect(page.getByLabel("目前密碼 *")).toHaveValue("");
  expect(problems).toEqual([]);
});

test("@technical archive shows named reference blockers", async ({ page }) => {
  const problems = collectConsole(page, { ignore: ["status of 409"] });
  await installApi(page, { customerStatus: "active" });
  await page.goto("/customers/7");
  await page.getByRole("button", { name: "封存" }).click();
  await page.getByLabel("原因 *").fill("封存進行客戶覆核");
  await page.getByLabel("目前密碼 *").fill("browser-secret");
  await page.getByRole("button", { name: "確認封存" }).click();
  await expect(page.getByText("sales：3")).toBeVisible();
  expect(problems).toEqual([]);
});

test("@technical approvers can reassign and authorized requesters can withdraw", async ({ page }) => {
  const problems = collectConsole(page); const requesterWithBothRoles = { id: 1, username: "maker", displayName: "Maker", roles: [], permissions: ["customer.view", "customer.mgmt", "customer.approval"] }; const calls = await installApi(page, {
    sessionUser: requesterWithBothRoles, customerStatus: "pending_approval",
    withdrawalRequest: { id: 11, version: 1 }
  });
  await page.goto("/customer-approvals");
  await page.getByRole("button", { name: "查看 CUS-007 的審批詳情" }).click();
  await page.getByLabel("改派給").click();
  await page.getByRole("option", { name: /Other Approver/ }).click();
  await page.getByRole("button", { name: "重新指派" }).click();
  const reassignDialog = page.getByRole("dialog", { name: "重新指派", exact: true });
  await reassignDialog.getByLabel("原因").fill("原審批人目前休假");
  await reassignDialog.getByLabel("你的密碼").fill("browser-secret");
  await reassignDialog.getByRole("button", { name: "重新指派", exact: true }).click();
  await expect.poll(() => calls.some((call) => call.path.endsWith("/reassign"))).toBe(true);
  const withdrawalCalls = () => calls.filter((call) => call.path.endsWith("/approval/withdraw"));
  await page.getByRole("button", { name: "撤回", exact: true }).click();
  const reasonDialog = page.getByRole("dialog", { name: "撤回啟用審批", exact: true });
  const reason = reasonDialog.getByRole("textbox", { name: "原因" });
  const confirmWithdrawal = reasonDialog.getByRole("button", { name: "確認撤回" });
  await expect(reason).toBeFocused();
  await expect(confirmWithdrawal).toBeDisabled();
  await reason.fill("申請內容需要更正");
  await confirmWithdrawal.click();
  await expect.poll(() => withdrawalCalls().at(-1)?.body).toEqual({ approvalRequestId: 11, version: 1, reason: "申請內容需要更正" });
  await expect(page.getByText("撤回原因：申請內容需要更正")).toBeVisible();

  await page.goto("/customers/7");
  const detailWithdrawal = page.getByRole("button", { name: "撤回啟用審批", exact: true });
  await detailWithdrawal.click();
  await reasonDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(reasonDialog).toBeHidden();
  expect(withdrawalCalls()).toHaveLength(1);
  await detailWithdrawal.click();
  await reason.fill("需要補資料後再提交");
  await confirmWithdrawal.click();
  await expect.poll(() => withdrawalCalls().at(-1)?.body).toEqual({ approvalRequestId: 11, version: 1, reason: "需要補資料後再提交" });
  expect(problems).toEqual([]);
});

test("@technical settings explains prospective scope and saves with re-auth", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page, { sessionUser: { id: 3, username: "settings-admin", displayName: "Settings Admin", roles: [], permissions: ["customer.view", "customer.settings"] } });
  await page.goto("/customer-settings");
  await expect(page.getByText("只影響之後提交")).toBeVisible();
  await page.getByRole("switch", { name: "啟用客戶前需要另一名使用者審批" }).click();
  const policyDialog = page.getByRole("dialog", { name: "開啟啟用審批", exact: true });
  await policyDialog.getByLabel("原因").fill("公司政策要求覆核");
  await policyDialog.getByLabel("你的密碼").fill("browser-secret");
  await policyDialog.getByRole("button", { name: "確認儲存" }).click();
  await expect(page.getByText("目前為")).toContainText("開啟");
  expect(calls.find((call) => call.path === "/api/v1/customer-settings/update")?.body).toMatchObject({ requireActivationApproval: true, version: 4, reason: "公司政策要求覆核", password: "browser-secret" });
  await page.getByRole("button", { name: "新增客戶分類" }).click();
  await page.getByLabel("代碼 *").fill("retail"); await page.getByLabel("名稱 *").fill("零售"); await page.getByRole("button", { name: "儲存", exact: true }).click();
  const categoryDialog = page.getByRole("dialog", { name: "新增客戶分類", exact: true });
  await categoryDialog.getByLabel("原因").fill("新增客戶分類"); await categoryDialog.getByLabel("你的密碼").fill("browser-secret"); await categoryDialog.getByRole("button", { name: "確認儲存" }).click();
  await expect.poll(() => calls.some((call) => call.path.endsWith("/categories/create"))).toBe(true);
  expect(problems).toEqual([]);
});

test("@technical TC-065 Customer import resumes through precheck, confirm and result download", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page);
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto("/customer-imports");
  await expect(page.getByRole("heading", { name: "客戶匯入" })).toBeVisible();
  await expect(page.getByText("待確認（有錯誤）")).toBeVisible();
  await page.reload();
  await expect(page.getByText("待確認（有錯誤）")).toBeVisible();
  await page.getByRole("button", { name: "上傳 CSV" }).focus(); await page.keyboard.press("Enter");
  await page.getByLabel("CSV 檔案").setInputFiles({ name: "customers.csv", mimeType: "text/csv", buffer: Buffer.from("customerCode,legalName\r\nCUS-NEW,New Customer\r\n") });
  await page.getByRole("button", { name: "上傳", exact: true }).click();
  await expect.poll(() => calls.some((call) => call.path === "/api/v1/customer-imports/upload")).toBe(true);
  // The upload dialog retains focus until its close transition has finished.
  await expect(page.getByRole("heading", { name: "上傳客戶 CSV", includeHidden: true })).toHaveCount(0);
  const details = page.getByRole("button", { name: "工作 #12 的詳情" });
  await details.focus(); await expect(details).toBeFocused(); await page.keyboard.press("Enter");
  await expect(page.getByText("必須填寫法定名稱")).toBeVisible();
  await expect(page.getByText("legalName · REQUIRED · 必須填寫法定名稱")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "確認匯入", exact: true }).click();
  await page.locator(".q-dialog input[type=password]").fill("browser-secret");
  await page.getByRole("button", { name: "確認匯入", exact: true }).last().click();
  await expect(page.getByText("已完成（有錯誤）")).toBeVisible();
  await expect(page.getByText("略過 1")).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "下載結果" }).click();
  await downloadPromise;
  expect(calls.find((call) => call.path.endsWith("/confirm"))?.body).toMatchObject({ version: 2, activationMode: "draft", password: "browser-secret" });
  expect(problems).toEqual([]);
});

test("@technical TC-066 filtered export reauthenticates and downloads formula-safe allowlisted CSV", async ({ page }) => {
  const problems = collectConsole(page); const calls = await installApi(page);
  await page.goto("/customers?q=Evergreen&status=active&sortBy=legalName&descending=false");
  await page.getByRole("button", { name: "匯出 CSV" }).click();
  await page.locator(".q-dialog input[type=password]").fill("browser-secret");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "匯出", exact: true }).last().click();
  const download = await downloadPromise;
  const chunks = []; for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const csv = Buffer.concat(chunks).toString("utf8");
  expect(calls.find((call) => call.path === "/api/v1/customer-exports/create")?.body).toEqual({ password: "browser-secret", filters: { q: "Evergreen", status: "active", sortBy: "legalName", sortDirection: "asc" } });
  expect(csv).toContain("'+Evergreen Customer");
  expect(csv).not.toMatch(/bank|attachment|creditNotes/iu);
  expect(problems).toEqual([]);
});

async function installSearchApi(page, handleSearch) {
  await installApi(page);
  await page.route((url) => url.origin === "http://localhost:3000" && url.pathname === "/api/v1/customers", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("q") || "";
    const respond = (items) => route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "http://127.0.0.1:5204" },
      body: JSON.stringify({ success: true, data: { items, total: items.length } })
    });
    await handleSearch({ route, query, respond });
  });
}

test("@technical DEF-034002 typed Customer searches display the newest results and clearing restores rows", async ({ page }) => {
  const problems = collectConsole(page);
  await installSearchApi(page, ({ query, respond }) => respond(!query || query === "Evergreen" ? [customer] : []));
  await page.goto("/customers");
  const search = page.getByPlaceholder("搜尋代碼、名稱、電話、電郵或識別資料");
  const detail = page.getByRole("link", { name: "查看 CUS-007 詳情" });
  await expect(detail).toBeVisible();
  await search.fill("Evergreen");
  await expect(page).toHaveURL(/q=Evergreen(?:&|$)/u);
  await expect(detail).toBeVisible();
  await search.fill("No matching customer");
  await expect(page).toHaveURL(/q=No\+matching\+customer(?:&|$)/u);
  await expect(page.getByText("沒有資料", { exact: true })).toBeVisible();
  await expect(detail).toHaveCount(0);
  await search.clear();
  await expect(page).not.toHaveURL(/[?&]q=/u);
  await expect(detail).toBeVisible();
  await expect(page.getByText("沒有資料", { exact: true })).toHaveCount(0);
  expect(problems).toEqual([]);
});

for (const olderOutcome of ["success", "error"]) {
  test(`@technical DEF-034002 latest empty search survives an older ${olderOutcome} completing last`, async ({ page }) => {
    const problems = collectConsole(page, { ignore: olderOutcome === "error" ? ["status of 500"] : [] });
    const olderRequested = Promise.withResolvers();
    const releaseOlder = Promise.withResolvers();
    const olderCompletions = [];
    await installSearchApi(page, async ({ route, query, respond }) => {
      if (query !== "Earlier") return respond(query === "No match" ? [] : [customer]);
      const completed = Promise.withResolvers();
      const request = route.request();
      const finish = (finishedRequest) => {
        if (finishedRequest !== request) return;
        page.off("requestfinished", finish);
        page.off("requestfailed", finish);
        completed.resolve();
      };
      page.on("requestfinished", finish);
      page.on("requestfailed", finish);
      olderCompletions.push(completed.promise);
      olderRequested.resolve();
      await releaseOlder.promise;
      if (request.failure()) return;
      if (olderOutcome === "success") return respond([customer]);
      await route.fulfill({
        status: 500,
        headers: { "content-type": "application/json", "access-control-allow-origin": "http://127.0.0.1:5204" },
        body: JSON.stringify({ success: false, error: { code: "INTERNAL_ERROR", message: "Earlier search failed" } })
      });
    });
    await page.goto("/customers");
    const search = page.getByPlaceholder("搜尋代碼、名稱、電話、電郵或識別資料");
    await expect(page.getByRole("link", { name: "查看 CUS-007 詳情" })).toBeVisible();
    await search.fill("Earlier");
    await olderRequested.promise;
    await search.fill("No match");
    await expect(page).toHaveURL(/q=No\+match(?:&|$)/u);
    await expect(page.getByText("沒有資料", { exact: true })).toBeVisible();
    releaseOlder.resolve();
    await Promise.all(olderCompletions);
    await page.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
    await expect(page.getByText("沒有資料", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "查看 CUS-007 詳情" })).toHaveCount(0);
    await expect(page.getByText("Earlier search failed", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重試", exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(/q=No\+match(?:&|$)/u);
    expect(problems).toEqual([]);
  });
}

test("@technical DEF-034002 latest search failure retries with current URL state and resets the page once", async ({ page }) => {
  const problems = collectConsole(page, { ignore: ["status of 500"] });
  const requests = [];
  let failSearch = true;
  await installSearchApi(page, async ({ route, query, respond }) => {
    requests.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    if (!query || !failSearch) return respond([customer]);
    failSearch = false;
    await route.fulfill({ status: 500,
      headers: { "content-type": "application/json", "access-control-allow-origin": "http://127.0.0.1:5204" },
      body: JSON.stringify({ success: false, error: { code: "INTERNAL_ERROR", message: "Latest search failed" } }) });
  });
  await page.goto("/customers?page=3&sortBy=code&descending=false");
  await expect(page.getByRole("link", { name: "查看 CUS-007 詳情" })).toBeVisible();
  await page.getByPlaceholder("搜尋代碼、名稱、電話、電郵或識別資料").fill("Evergreen");
  await expect(page.getByText("Latest search failed", { exact: true })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ q: "Evergreen", page: "1", sortBy: "code", sortDirection: "asc" });
  const retryUrl = page.url();
  await page.getByRole("button", { name: "重試", exact: true }).click();
  await expect(page.getByRole("link", { name: "查看 CUS-007 詳情" })).toBeVisible();
  await expect(page.getByText("Latest search failed", { exact: true })).toHaveCount(0);
  expect(page.url()).toBe(retryUrl);
  expect(requests[2]).toEqual(requests[1]);
  await page.reload();
  await expect(page.getByRole("link", { name: "查看 CUS-007 詳情" })).toBeVisible();
  await expect(page.getByPlaceholder("搜尋代碼、名稱、電話、電郵或識別資料")).toHaveValue("Evergreen");
  expect(requests.at(-1)).toEqual(requests[1]);
  expect(problems).toEqual([]);
});


test("@technical customer edit cancellation restores keyboard focus", async ({ page }) => {
  const problems = collectConsole(page);
  const calls = await installApi(page);
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/customers/7");
    const edit = page.getByRole("button", { name: "編輯一般資料" });
    await edit.press("Enter");
    await page.getByLabel("修改原因 *").fill("只測試取消編輯");
    await page.getByRole("button", { name: "取消", exact: true }).press("Enter");
    await expect.soft(edit, `focus after cancel at ${width}px`).toBeFocused({ timeout: 1000 });
  }
  expect(calls.filter(call => call.path === "/api/v1/customers/7/update")).toEqual([]);
  expect(problems).toEqual([]);
});

test("@technical customer approval comparison fits and uses credit labels", async ({ page }) => {
  const problems = collectConsole(page);
  const checker = { id: 9, username: "checker", displayName: "Checker", roles: [], permissions: ["customer.view", "customer.approval"] };
  const snapshot = { customerCode: "CUS-007", legalName: "EvergreenInternationalTradingCompanyLimited", defaultCurrencyCode: "HKD", identifierCount: 2 };
  await installApi(page, { sessionUser: checker, approvalComparison: {
    submitted: { ...snapshot, creditStatus: "not_configured" },
    current: { ...snapshot, creditStatus: "on_hold" },
    changedFields: ["creditStatus"]
  } });
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/customer-approvals");
    await page.getByRole("button", { name: "查看 CUS-007 的審批詳情" }).press("Enter");
    const comparison = page.getByRole("table", { name: "提交時快照與目前資料比較" });
    const longestLabel = comparison.getByText("有效識別資料數量", { exact: true });
    await expect(longestLabel).toBeVisible();
    const labelLines = await longestLabel.evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return new Set([...text.getClientRects()].map(rect => rect.top)).size;
    });
    expect.soft(labelLines, `label lines at ${width}px`).toBeLessThanOrEqual(2);
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), `document width at ${width}px`).toBeLessThanOrEqual(width);
    const credit = comparison.getByRole("row").filter({ hasText: "信用狀態" });
    await expect.soft(credit.getByRole("cell").nth(-2)).toHaveText("未設定", { timeout: 1000 });
    await expect.soft(credit.getByRole("cell").last()).toHaveText("暫停授信", { timeout: 1000 });
  }
  expect(problems).toEqual([]);
});

test("@technical customer catalog add control fits and can be cancelled by keyboard", async ({ page }) => {
  const problems = collectConsole(page);
  const settingsAdmin = { id: 3, username: "settings-admin", displayName: "Settings Admin", roles: [], permissions: ["customer.view", "customer.settings"] };
  const longCategory = {
    id: 13,
    code: "UAT476-CUSTOMER-CATEGORY-ENTERPRISE",
    name: "企業客戶分類企業客戶分類企業客戶分類",
    description: "供企業客戶分類的合成測試說明，僅用於確認窄螢幕時長資料不會擠出操作按鈕。"
  };
  const catalogItems = { ...catalogs, categories: [
    longCategory,
    { id: 23, code: "UAT477-C", name: "零售客戶" }
  ] };
  const calls = await installApi(page, { sessionUser: settingsAdmin, businessFields: true, catalogItems });
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/customer-settings");
    await expect(page.getByText(longCategory.code, { exact: true })).toBeVisible();
    const add = page.getByRole("button", { name: "新增客戶分類", exact: true });
    const { x, width: buttonWidth } = await add.boundingBox();
    expect.soft(x, `control left edge at ${width}px`).toBeGreaterThanOrEqual(0);
    expect.soft(x + buttonWidth, `control right edge at ${width}px`).toBeLessThanOrEqual(width);
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), `document width at ${width}px`).toBeLessThanOrEqual(width);
    await add.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "新增客戶分類" })).toBeVisible();
    await dialog.getByRole("button", { name: "取消" }).press("Enter");
    await expect(dialog).toBeHidden();
  }
  expect(calls.filter(call => call.method !== "GET" && call.path.startsWith("/api/v1/customer-catalog/"))).toEqual([]);
  expect(problems).toEqual([]);
});
