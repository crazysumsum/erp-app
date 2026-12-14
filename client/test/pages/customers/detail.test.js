import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { QSelect, Quasar } from "quasar";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { h } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/customer.js", () => ({ default: { getById: vi.fn(), completeness: vi.fn(), update: vi.fn(), changeCode: vi.fn(), withdrawApproval: vi.fn(), auditLogs: vi.fn(), currencyOptions: vi.fn(), editOptions: vi.fn() }, service: { name: "customer" } }));
vi.mock("@/services/customerCatalog.js", () => ({ default: { list: vi.fn() }, service: { name: "customerCatalog" } }));
vi.mock("@/framework/ui/confirm.js", async (importOriginal) => ({ ...await importOriginal(), promptReason: vi.fn() }));
vi.mock("@/framework/ui/notify.js", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));

import { promptReason } from "@/framework/ui/confirm.js";
import customerService from "@/services/customer.js";
import customerCatalog from "@/services/customerCatalog.js";
import CustomerDetailPage, { page } from "@/pages/customers/CustomerDetailPage.vue";
import { useSessionStore } from "@/stores/session.js";

const CUSTOMER = { id: 7, code: "CUS-007", legalName: "Evergreen Customer", displayName: "Evergreen", tradingName: "Evergreen", defaultCurrencyCode: "HKD", defaultPaymentTermId: null, accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null, generalPhone: "", generalEmail: "", website: "", notes: "", status: "draft", version: 2, addresses: [], contacts: [], identifiers: [], credit: { configured: false, status: "not_configured" } };
const Host = { render: () => h(RouterView) };
async function mountPage({ getById = async () => CUSTOMER } = {}) {
  customerService.getById.mockImplementation(getById);
  customerService.currencyOptions.mockResolvedValue({ items: [{ code: "USD", name: "US Dollar" }] });
  customerService.editOptions.mockResolvedValue({
    paymentTerms: [{ id: 11, code: "NET30", name: "月結 30 天" }],
    accountManagers: [{ id: 12, name: "負責人甲" }]
  });
  customerCatalog.list.mockImplementation(async (catalog) => ({
    items: [{ id: { categories: 13, industries: 14, territories: 15 }[catalog], name: catalog, status: "active" }]
  }));
  customerService.completeness.mockResolvedValue({ customerId: 7, issues: [], warnings: [] });
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: page.path, component: CustomerDetailPage }, { path: "/customers", component: { template: "<div>customers</div>" } }] });
  await router.push("/customers/7"); await router.isReady();
  useSessionStore().user = { id: 1, permissions: ["customer.view", "customer.mgmt"], roles: [] };
  const wrapper = mount(Host, { global: { plugins: [Quasar, router] }, attachTo: document.body });
  await flushPromises(); return { wrapper, body: new DOMWrapper(document.body), router };
}
function input(body, label) { return body.findAll(".q-field").find((field) => field.text().includes(label)).find("input, textarea"); }
describe("pages/customers/CustomerDetailPage.vue", () => {
  beforeEach(() => { setActivePinia(createPinia()); document.body.innerHTML = ""; vi.clearAllMocks(); });
  it("renders root detail, Draft status and accessible basic edit", async () => {
    expect(page.requires.permissions).toEqual(["customer.view"]);
    const { body, wrapper } = await mountPage({ getById: async () => ({
      ...CUSTOMER, defaultPaymentTermName: "下月結", accountManagerName: "李主管",
      categoryName: "企業客戶", industryName: "零售", territoryName: "香港"
    }) });
    expect(body.text()).toContain("CUS-007"); expect(body.text()).toContain("草稿");
    expect(body.text()).toContain("銀行帳戶");
    for (const value of ["下月結", "李主管", "企業客戶", "零售", "香港"]) expect(body.text()).toContain(value);
    const codeChangeButton = () => body.find('button[aria-label="特批更正客戶代碼"]');
    const session = useSessionStore();
    session.user.permissions = ["customer.view"];
    await flushPromises();
    expect(codeChangeButton().exists(), "Viewer must not see the code correction action").toBe(false);
    session.user.permissions = ["customer.view", "customer.mgmt"];
    await flushPromises();
    await body.find('button[aria-label="編輯一般資料"]').trigger("click"); await flushPromises();
    expect(body.find('button[aria-label="儲存一般資料"]').exists()).toBe(true);
    expect(codeChangeButton().exists()).toBe(false);
    expect(body.findAll("input").some((field) => field.element.value === "CUS-007")).toBe(false);
    await body.findAll("button").find((button) => button.text() === "取消").trigger("click");
    await codeChangeButton().trigger("click");
    await flushPromises();
    const dialog = body.find('[role="dialog"]');
    expect(dialog.text()).toContain("已核准裝置");
    const button = dialog.find('button[type="submit"]');
    expect(button.element.disabled).toBe(true);
    await input(dialog, "新客戶代碼 *").setValue(" CUS-007A ");
    await input(dialog, "更正原因 *").setValue(" 更正客戶主檔代碼 ");
    expect(button.element.disabled).toBe(true);
    await input(dialog, "目前密碼 *").setValue("test-password");
    expect(button.element.disabled).toBe(false);
    customerService.changeCode.mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "VERSION_CONFLICT" }));
    await dialog.find("form").trigger("submit");
    await flushPromises();
    expect(customerService.changeCode).toHaveBeenCalledExactlyOnceWith(7, {
      customerCode: "CUS-007A", reason: "更正客戶主檔代碼", password: "test-password", version: 2
    });
    expect(input(dialog, "目前密碼 *").element.value, "Failed code correction must clear the password").toBe("");
    expect(dialog.find('[role="alert"]').text()).toContain("客戶資料已更新，請載入最新資料後再確認更正");
    await input(dialog, "目前密碼 *").setValue("test-password");
    expect(button.element.disabled, "A stale version must block resubmission").toBe(true);
    await dialog.find("form").trigger("submit");
    await flushPromises();
    expect(customerService.changeCode).toHaveBeenCalledTimes(1);

    customerService.getById.mockResolvedValueOnce({ ...CUSTOMER, version: 3 });
    await dialog.findAll("button").find((action) => action.text() === "載入最新資料").trigger("click");
    await flushPromises();
    await codeChangeButton().trigger("click");
    await flushPromises();
    const nextDialog = body.find('[role="dialog"]');
    await input(nextDialog, "新客戶代碼 *").setValue(" CUS-007A ");
    await input(nextDialog, "更正原因 *").setValue(" 更正客戶主檔代碼 ");
    await input(nextDialog, "目前密碼 *").setValue("test-password");
    const updated = { ...CUSTOMER, code: "CUS-007A", version: 4 };
    customerService.changeCode.mockResolvedValueOnce(updated);
    customerService.getById.mockResolvedValueOnce(updated);
    await nextDialog.find("form").trigger("submit");
    await flushPromises();
    expect(customerService.changeCode).toHaveBeenCalledTimes(2);
    expect(customerService.changeCode).toHaveBeenLastCalledWith(7, {
      customerCode: "CUS-007A", reason: "更正客戶主檔代碼", password: "test-password", version: 3
    });
    expect(body.text()).toContain("CUS-007A");
    expect(body.text()).toContain("版本 4");
    wrapper.unmount();
  });
  it("shows the Draft transaction restriction and loads Customer history on demand", async () => {
    customerService.auditLogs.mockResolvedValue({ rows: [], rowsNumber: 0 });
    const statuses = ["draft", "active", "pending_approval", "suspended", "blocked", "archived"];
    const { body, router, wrapper } = await mountPage({
      getById: async (id) => ({ ...CUSTOMER, id, status: statuses[id - 7] })
    });
    expect(body.text()).toContain("不可建立新交易");
    expect(customerService.auditLogs).not.toHaveBeenCalled();
    await body.findAll('[role="tab"]').find(tab => tab.text() === "變更歷程").trigger("click");
    await flushPromises();
    expect(customerService.auditLogs).toHaveBeenCalledWith(7, expect.objectContaining({ page: 1, rowsPerPage: 20 }));
    await router.push("/customers/8");
    await flushPromises();
    expect(body.text()).not.toContain("不可建立新交易");
    for (let id = 9; id < 7 + statuses.length; id += 1) {
      await router.push("/customers/" + id);
      await flushPromises();
      expect(body.text(), statuses[id - 7]).toContain("不可建立新交易");
    }
    wrapper.unmount();
  });
  it("keeps the edit visible when the server reports a version conflict", async () => {
    customerService.update.mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "VERSION_CONFLICT" }));
    const { body } = await mountPage();
    await body.find('button[aria-label="編輯一般資料"]').trigger("click");
    await input(body, "修改原因 *").setValue("修正客戶名稱");
    await body.find('button[aria-label="儲存一般資料"]').trigger("click"); await flushPromises();
    expect(body.text()).toContain("已被其他人修改");
    expect(body.findAll("button").some((button) => button.text() === "載入最新資料")).toBe(true);
    await body.findAll("button").find((button) => button.text() === "載入最新資料").trigger("click"); await flushPromises();
    expect(customerService.getById).toHaveBeenCalledTimes(2);
  });
  it("uses the customer in the successful command response", async () => {
    customerService.update.mockResolvedValueOnce({ customer: { ...CUSTOMER, legalName: "Evergreen Customer Limited", version: 3 } });
    const { body } = await mountPage();
    await body.find('button[aria-label="編輯一般資料"]').trigger("click");
    await input(body, "法定名稱 *").setValue("Evergreen Customer Limited");
    await input(body, "修改原因 *").setValue("更正法定名稱");
    await body.find('button[aria-label="儲存一般資料"]').trigger("click"); await flushPromises();
    expect(body.text()).toContain("Evergreen Customer Limited");
    expect(body.text()).toContain("版本 3");
  });
  it("saves edited business references and preserves a disabled current manager", async () => {
    const existing = { ...CUSTOMER, accountManagerUserId: 99, accountManagerName: "原負責人" };
    const changes = {
      defaultCurrencyCode: "USD", defaultPaymentTermId: 11, accountManagerUserId: 99,
      categoryId: 13, industryId: 14, territoryId: 15
    };
    const saved = { ...existing, ...changes, categoryName: "企業客戶", version: 3 };
    const { body, wrapper } = await mountPage({ getById: async () => existing });
    customerService.update.mockResolvedValueOnce({ customer: saved });
    customerService.getById.mockResolvedValueOnce(saved);
    await body.find('button[aria-label="編輯一般資料"]').trigger("click");
    await flushPromises();
    const selectFor = (label) => wrapper.findAllComponents(QSelect).find((item) => item.props("label") === label);
    const manager = selectFor("客戶負責人");
    expect(manager?.props("modelValue")).toBe(99);
    expect(manager.props("options")).toEqual([
      expect.objectContaining({ label: expect.stringContaining("原負責人"), value: 99, disable: true }),
      { label: "負責人甲", value: 12 }
    ]);
    for (const [label, value] of [["預設貨幣", "USD"], ["付款條件", 11], ["客戶分類", 13], ["行業", 14], ["地區", 15]]) {
      const select = selectFor(label);
      expect(select?.props("options")).toContainEqual(expect.objectContaining({ value }));
      select.vm.$emit("update:modelValue", value);
    }
    await input(body, "修改原因 *").setValue("更新客戶業務欄位");
    await body.find('button[aria-label="儲存一般資料"]').trigger("click");
    await flushPromises();
    expect(customerService.update).toHaveBeenCalledExactlyOnceWith(7, expect.objectContaining({
      ...changes, version: 2, reason: "更新客戶業務欄位"
    }));
    expect(body.text()).toContain("企業客戶");
    expect(body.text()).toContain("版本 3");
    wrapper.unmount();
  });
  it("reloads the reused page when the customer route id changes", async () => {
    const { body, router } = await mountPage({ getById: async (id) => ({ ...CUSTOMER, id, code: `CUS-00${id}`, legalName: id === 8 ? "Second Customer" : CUSTOMER.legalName }) });
    await router.push("/customers/8"); await flushPromises();
    expect(body.text()).toContain("CUS-008 — Second Customer");
    expect(customerService.getById).toHaveBeenLastCalledWith(8);
    expect(customerService.completeness).toHaveBeenLastCalledWith(8);
  });
  it("lets only an eligible pending requester withdraw and reloads the Draft", async () => {
    const pending = { ...CUSTOMER, status: "pending_approval", withdrawalRequest: { id: 12, version: 3 } };
    const { body, wrapper } = await mountPage({ getById: async () => pending });
    const withdraw = () => body.find('button[aria-label="撤回啟用審批"]');
    expect(withdraw().exists()).toBe(true);

    useSessionStore().user.permissions = ["customer.view"];
    await flushPromises();
    expect(withdraw().exists()).toBe(false);
    useSessionStore().user.permissions = ["customer.view", "customer.mgmt"];
    await flushPromises();
    customerService.withdrawApproval.mockResolvedValue(undefined);
    customerService.getById.mockResolvedValue(CUSTOMER);
    promptReason.mockResolvedValueOnce(null).mockResolvedValueOnce("補充資料後重新提交");
    await withdraw().trigger("click");
    await flushPromises();
    expect(customerService.withdrawApproval).not.toHaveBeenCalled();
    await withdraw().trigger("click");
    await flushPromises();
    expect(customerService.withdrawApproval).toHaveBeenCalledExactlyOnceWith(7, { approvalRequestId: 12, version: 3, reason: "補充資料後重新提交" });
    expect(body.text()).toContain("草稿");
    expect(withdraw().exists()).toBe(false);
    wrapper.unmount();
  });
});
