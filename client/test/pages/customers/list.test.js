import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/customer.js", () => ({ default: { list: vi.fn(), filterOptions: vi.fn() }, service: { name: "customer" } }));
vi.mock("@/services/customerCatalog.js", () => ({ default: { list: vi.fn() }, service: { name: "customerCatalog" } }));
vi.mock("@/services/customerImport.js", () => ({ default: { createExport: vi.fn(), downloadExport: vi.fn() }, service: { name: "customerImport" } }));
vi.mock("@/framework/ui/confirm.js", () => ({ promptPassword: vi.fn() }));
vi.mock("@/framework/ui/notify.js", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));

import customerService from "@/services/customer.js";
import customerCatalogService from "@/services/customerCatalog.js";
import customerImportService from "@/services/customerImport.js";
import { promptPassword } from "@/framework/ui/confirm.js";
import CustomersPage, { page } from "@/pages/customers/CustomersPage.vue";
import { useSessionStore } from "@/stores/session.js";

const ROW = { id: 7, code: "CUS-007", legalName: "Evergreen Customer", displayName: "Evergreen", defaultCurrencyCode: "HKD", defaultPaymentTermId: 8, defaultPaymentTermName: "下月結", accountManagerName: "李主管", generalEmail: "example@test.invalid", creditStatus: "on_hold", status: "active", version: 2, updatedAt: 1_700_000_000_000 };

async function mountPage({ permissions = ["customer.view", "customer.mgmt"], initialRoute = "/customers", total = 1, catalogItems = {} } = {}) {
  customerService.list.mockResolvedValue({ rows: [ROW], rowsNumber: total });
  customerService.filterOptions.mockResolvedValue({ currencies: [], paymentTerms: [], accountManagers: [] });
  customerCatalogService.list.mockImplementation(async (catalog) => ({ items: catalogItems[catalog] ?? [] }));
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: page.path, component: CustomersPage }, { path: "/customers/new", component: { template: "<div>create</div>" } }, { path: "/customers/:id", component: { template: "<div>detail</div>" } }
  ] });
  await router.push(initialRoute); await router.isReady();
  useSessionStore().user = { id: 1, permissions, roles: [] };
  const wrapper = mount(CustomersPage, { global: { plugins: [Quasar, router] }, attachTo: document.body });
  await flushPromises();
  return { wrapper, router, body: new DOMWrapper(document.body) };
}

describe("pages/customers/CustomersPage.vue", () => {
  beforeEach(() => { setActivePinia(createPinia()); document.body.innerHTML = ""; vi.clearAllMocks(); });

  it("is a customer.view menu page with explicit status and detail route", async () => {
    expect(page.requires.permissions).toEqual(["customer.view"]);
    const { body } = await mountPage();
    expect(body.text()).toContain("CUS-007");
    expect(body.text()).toContain("Evergreen Customer");
    expect(body.text()).toContain("啟用");
    expect(body.find('a[href="/customers/7"]').exists()).toBe(true);
  });

  it("keeps exact/prefix search, status, sorting and page size in shareable URL state", async () => {
    const catalogItems = {
      categories: [{ id: 13, name: "企業客戶", status: "active" }],
      industries: [{ id: 14, name: "批發行業", status: "active" }],
      territories: [{ id: 15, name: "香港地區", status: "active" }]
    };
    const catalogFilters = { categoryId: 13, industryId: 14, territoryId: 15 };
    const { router, body, wrapper } = await mountPage({ catalogItems, initialRoute: "/customers?page=2&pageSize=10&q=evergreen&status=active&sortBy=legalName&descending=false&currencyCode=HKD&paymentTermId=8&accountManagerUserId=9&creditStatus=on_hold&categoryId=13&industryId=14&territoryId=15&createdFrom=2026-12-04&updatedTo=2026-12-04", total: 20 });
    expect(customerService.list).toHaveBeenCalledWith(expect.objectContaining({
      page: 2, rowsPerPage: 10, filter: "evergreen", status: "active", sortBy: "legalName", descending: false,
      currencyCode: "HKD", paymentTermId: 8, accountManagerUserId: 9, creditStatus: "on_hold",
      ...catalogFilters,
      createdFrom: Date.parse("2026-12-04T00:00:00.000+08:00"), updatedTo: Date.parse("2026-12-04T23:59:59.999+08:00")
    }));
    expect(router.currentRoute.value.query.q).toBe("evergreen");
    expect(router.currentRoute.value.query).toMatchObject({ currencyCode: "HKD", paymentTermId: "8", accountManagerUserId: "9", categoryId: "13", industryId: "14", territoryId: "15", createdFrom: "2026-12-04" });
    expect(body.text()).toContain("example@test.invalid");
    expect(body.text()).toContain("下月結");
    expect(body.text()).toContain("李主管");
    expect(body.text()).toContain("暫停授信");
    expect(body.text()).toContain("企業客戶");
    expect(body.text()).toContain("批發行業");
    expect(body.text()).toContain("香港地區");
    promptPassword.mockResolvedValue("pw");
    customerImportService.createExport.mockResolvedValue({ id: 11, totalCount: 1 });
    customerImportService.downloadExport.mockRejectedValue(new Error("fixture download unavailable"));
    await body.findAll("button").find(button => button.text().includes("匯出 CSV")).trigger("click");
    await flushPromises();
    expect(customerImportService.createExport).toHaveBeenCalledWith({
      password: "pw", filters: expect.objectContaining(catalogFilters)
    });
    await body.findAll("button").find(button => button.text() === "清除進階篩選").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query).toMatchObject({ page: "1", pageSize: "10", q: "evergreen", status: "active" });
    expect(router.currentRoute.value.query).not.toHaveProperty("currencyCode");
    expect(customerService.list.mock.lastCall[0]).not.toHaveProperty("paymentTermId");
    for (const key of Object.keys(catalogFilters)) {
      expect(router.currentRoute.value.query).not.toHaveProperty(key);
      expect(customerService.list.mock.lastCall[0]).not.toHaveProperty(key);
    }
    expect(router.currentRoute.value.query.pageSize).toBe("10");
    wrapper.unmount();

    const fallback = await mountPage({ initialRoute: "/customers?pageSize=17" });
    expect(customerService.list).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, rowsPerPage: 20 }));
    expect(fallback.router.currentRoute.value.query.pageSize).toBe("20");
  });

  it("exports exactly the visible search, status and sort without sensitive detail fields", async () => {
    promptPassword.mockResolvedValue("pw");
    customerImportService.createExport.mockResolvedValue({ id: 11, totalCount: 1 });
    customerImportService.downloadExport.mockResolvedValue({ blob: new Blob(["csv"]) });
    globalThis.URL.createObjectURL = vi.fn(() => "blob:customer-export");
    globalThis.URL.revokeObjectURL = vi.fn();
    const { body } = await mountPage({ initialRoute: "/customers?q=evergreen&status=active&sortBy=legalName&descending=false&currencyCode=HKD&creditStatus=on_hold&createdTo=2026-12-04&missing=generalAttachment&missing=paymentTerm" });

    await body.findAll("button").find((button) => button.text().includes("匯出 CSV")).trigger("click");
    await flushPromises();

    expect(customerImportService.createExport).toHaveBeenCalledWith({
      password: "pw", filters: { q: "evergreen", status: "active", sortBy: "legalName", sortDirection: "asc",
        currencyCode: "HKD", creditStatus: "on_hold", missing: ["generalAttachment", "paymentTerm"], createdTo: Date.parse("2026-12-04T23:59:59.999+08:00") }
    });
    expect(customerImportService.downloadExport).toHaveBeenCalledWith(11);
  });
});
