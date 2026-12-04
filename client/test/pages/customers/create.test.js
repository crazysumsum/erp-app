import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { QSelect, Quasar } from "quasar";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { h } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/customer.js", () => ({ default: { create: vi.fn(), checkDuplicates: vi.fn(), currencyOptions: vi.fn(), editOptions: vi.fn() }, service: { name: "customer" } }));
vi.mock("@/services/customerCatalog.js", () => ({ default: { list: vi.fn() }, service: { name: "customerCatalog" } }));
vi.mock("@/services/customerApproval.js", () => ({ default: { eligibleApprovers: vi.fn() }, service: { name: "customerApproval" } }));
vi.mock("@/framework/ui/notify.js", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));

import customerApprovalService from "@/services/customerApproval.js";
import customerService from "@/services/customer.js";
import customerCatalog from "@/services/customerCatalog.js";
import CustomerCreatePage, { page } from "@/pages/customers/CustomerCreatePage.vue";
import { useSessionStore } from "@/stores/session.js";

const Host = { render: () => h(RouterView) };
let wrapper;
async function mountPage() {
  customerService.currencyOptions.mockResolvedValue({ items: [{ code: "HKD", name: "Hong Kong Dollar" }] });
  customerService.editOptions.mockResolvedValue({
    paymentTerms: [{ id: 11, code: "NET30", name: "月結 30 天" }],
    accountManagers: [{ id: 12, name: "負責人甲" }]
  });
  customerCatalog.list.mockImplementation(async (catalog) => ({
    items: [{ id: { categories: 13, industries: 14, territories: 15 }[catalog], name: catalog, status: "active" }]
  }));
  customerService.checkDuplicates.mockResolvedValue({ code: [], legalName: [], tradingName: [] });
  customerApprovalService.eligibleApprovers.mockResolvedValue({ items: [{ id: 2, username: "checker", displayName: "Checker" }] });
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: page.path, component: CustomerCreatePage },
    { path: "/customers", component: { template: "<div>customers</div>" } },
    { path: "/customers/:id", component: { template: "<div>customer detail</div>" } }
  ] });
  await router.push(page.path); await router.isReady();
  useSessionStore().user = { id: 1, permissions: ["customer.mgmt"], roles: [] };
  wrapper = mount(Host, { global: { plugins: [Quasar, router] }, attachTo: document.body });
  await flushPromises();
  return { router, body: new DOMWrapper(document.body) };
}
function input(body, label) { return body.findAll(".q-field").find((field) => field.text().includes(label)).find("input, textarea"); }
async function fillRequired(body) {
  await input(body, "客戶代碼 *").setValue(" CUS-041 ");
  await input(body, "法定名稱 *").setValue(" Evergreen Customer ");
  const currency = wrapper.findAllComponents(QSelect).find((select) => select.props("label") === "預設貨幣（選填）");
  currency.vm.$emit("update:modelValue", "HKD"); await flushPromises();
}
describe("pages/customers/CustomerCreatePage.vue", () => {
  beforeEach(() => { setActivePinia(createPinia()); document.body.innerHTML = ""; vi.clearAllMocks(); });
  afterEach(() => { wrapper?.unmount(); wrapper = null; });
  it("requires customer.mgmt and saves a minimal Draft", async () => {
    expect(page.requires.permissions).toEqual(["customer.mgmt"]);
    customerService.create.mockResolvedValue({ customer: { id: 41, code: "CUS-041", status: "draft" } });
    const { body } = await mountPage(); await fillRequired(body);
    await body.find('button[aria-label="儲存 Draft"]').trigger("click"); await flushPromises();
    expect(customerService.create).toHaveBeenCalledWith(expect.objectContaining({ customerCode: "CUS-041", legalName: "Evergreen Customer", defaultCurrencyCode: "HKD", activate: false }));
    expect(body.text()).toContain("CUS-041"); expect(body.text()).toContain("草稿");
    expect(body.text()).toContain("補齊資料後啟用或提交審批");
    expect(body.findAll("a").find((link) => link.text() === "查看客戶詳情")?.attributes("href")).toBe("/customers/41");
    expect(body.find('button[aria-label="儲存 Draft"]').exists()).toBe(false);
    expect(body.find('button[aria-label="啟用或提交審批"]').exists()).toBe(false);
  });
  it("loads Currency options for a Customer Manager without Business Master rights", async () => {
    await mountPage();
    expect(customerService.currencyOptions).toHaveBeenCalledOnce();
    const currency = wrapper.findAllComponents(QSelect).find((select) => select.props("label") === "預設貨幣（選填）");
    expect(currency.props("options")).toEqual([{ label: "HKD — Hong Kong Dollar", value: "HKD" }]);
  });
  it("saves the selected business references when a Customer Manager creates a Draft", async () => {
    customerService.create.mockResolvedValue({ customer: { id: 41, code: "CUS-041", status: "draft" } });
    const { body } = await mountPage();
    await fillRequired(body);
    for (const [label, value] of [["付款條件", 11], ["客戶負責人", 12], ["客戶分類", 13], ["行業", 14], ["地區", 15]]) {
      const select = wrapper.findAllComponents(QSelect).find((item) => item.props("label") === `${label}（選填）`);
      expect(select?.props("options")).toEqual([expect.objectContaining({ value })]);
      select.vm.$emit("update:modelValue", value);
    }
    await body.find('button[aria-label="儲存 Draft"]').trigger("click");
    await flushPromises();
    expect(customerService.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      defaultCurrencyCode: "HKD", defaultPaymentTermId: 11, accountManagerUserId: 12,
      categoryId: 13, industryId: 14, territoryId: 15, activate: false
    }));
  });
  it("saves a Draft after confirming a trading name match", async () => {
    const { body } = await mountPage(); await fillRequired(body);
    await input(body, "交易名稱（選填）").setValue("Evergreen");
    customerService.checkDuplicates.mockResolvedValue({
      code: [], legalName: [], tradingName: [{ id: 7, code: "CUS-007", legalName: "Evergreen Trading Ltd" }]
    });
    customerService.create.mockResolvedValue({ customer: { id: 41, code: "CUS-041", status: "draft" } });

    await body.find('button[aria-label="儲存 Draft"]').trigger("click"); await flushPromises();
    expect(body.text()).toContain("Evergreen Trading Ltd");
    expect(customerService.create).not.toHaveBeenCalled();
    await body.findAll("button").find((button) => button.text() === "確認不是重複，仍要建立").trigger("click");
    await flushPromises();

    expect(customerService.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tradingName: "Evergreen", activate: false }));
    expect(body.text()).toContain("客戶 CUS-041 已建立");
  });
  it.each(["code", "legalName"])("keeps a %s match blocking customer creation", async (field) => {
    const { body } = await mountPage(); await fillRequired(body);
    customerService.checkDuplicates.mockResolvedValue({
      code: [], legalName: [], tradingName: [], [field]: [{ id: 7, code: "CUS-007", legalName: "Evergreen Trading Ltd" }]
    });

    await body.find('button[aria-label="儲存 Draft"]').trigger("click"); await flushPromises();

    expect(body.find('[role="alert"]').text()).toContain("找到可能重複的客戶");
    expect(body.text()).not.toContain("確認不是重複，仍要建立");
    expect(customerService.create).not.toHaveBeenCalled();
  });
  it("asks for an approver only after the server requires activation approval", async () => {
    customerService.create.mockRejectedValueOnce(Object.assign(new Error("需要審批人"), { code: "APPROVER_REQUIRED" })).mockResolvedValueOnce({ customer: { id: 41, code: "CUS-041", status: "pending_approval" } });
    const { body } = await mountPage(); await fillRequired(body);
    await body.find('button[aria-label="啟用或提交審批"]').trigger("click"); await flushPromises();
    expect(customerApprovalService.eligibleApprovers).toHaveBeenCalledWith({ excludeUserId: 1 });
    const approver = wrapper.findAllComponents(QSelect).find((select) => select.props("label") === "審批人 *");
    approver.vm.$emit("update:modelValue", 2); await flushPromises();
    await body.find('button[aria-label="確認提交審批"]').trigger("click"); await flushPromises();
    expect(customerService.create).toHaveBeenLastCalledWith(expect.objectContaining({ activate: true, approverUserId: 2 }));
    expect(body.text()).toContain("待審批");
    expect(body.text()).toContain("可在客戶詳情查看審批進度");
    expect(body.findAll("a").find((link) => link.text() === "查看客戶詳情")?.attributes("href")).toBe("/customers/41");
    expect(body.find('button[aria-label="確認提交審批"]').exists()).toBe(false);
  });
});
