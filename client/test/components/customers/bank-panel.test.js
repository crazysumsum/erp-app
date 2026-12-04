import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { Quasar } from "quasar";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/customer.js", () => ({ default: {
  bankAccounts: vi.fn(), createBankAccount: vi.fn(), updateBankAccount: vi.fn(),
  setDefaultBankAccount: vi.fn(), deactivateBankAccount: vi.fn(), revealBankAccount: vi.fn()
} }));
vi.mock("@/framework/ui/confirm.js", () => ({ promptPassword: vi.fn(), confirm: vi.fn() }));
vi.mock("@/framework/ui/notify.js", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));

import CustomerBankPanel from "@/components/customers/CustomerBankPanel.vue";
import { promptPassword } from "@/framework/ui/confirm.js";
import customerService from "@/services/customer.js";
import { useSessionStore } from "@/stores/session.js";

const BANK = { id: 9, customerId: 7, accountHolderName: "Evergreen Ltd", bankName: "Example Bank", bankCountryCode: "HK", bankCode: "001", branchCode: "002", swiftBic: "EXAMPLHH", accountCurrencyCode: "HKD", purposeCode: "general", maskedAccountNumber: "••••••••9001", isDefault: true, status: "active", version: 2, updatedAt: 1 };

async function mounted(props = {}) {
  const pinia = createPinia(); setActivePinia(pinia);
  useSessionStore().user = { id: 1, permissions: ["customer.view", "customer.bank.view", "customer.bank.mgmt"], roles: [] };
  customerService.bankAccounts.mockResolvedValue({ items: [BANK] });
  const wrapper = mount(CustomerBankPanel, { props: { customerId: 7, canManage: true, canReveal: true, ...props }, global: { plugins: [Quasar, pinia] }, attachTo: document.body });
  await flushPromises();
  return { wrapper, body: new DOMWrapper(document.body) };
}

function button(body, label) { return body.findAll("button").find((item) => item.text() === label); }
function field(body, label) { return body.findAll(".q-field").find((item) => item.text().includes(label)).find("input"); }

describe("CustomerBankPanel", () => {
  beforeEach(() => { document.body.innerHTML = ""; vi.clearAllMocks(); vi.useRealTimers(); });

  it("omits blank SWIFT when creating a bank account", async () => {
    promptPassword.mockResolvedValue({ reason: "新增測試銀行帳戶", password: "pw" });
    const { wrapper, body } = await mounted();
    await button(body, "新增銀行帳戶").trigger("click");
    await field(body, "帳戶名稱").setValue("Example Company");
    await field(body, "銀行名稱").setValue("Example Bank");
    await field(body, "帳號／IBAN").setValue("1000000001");
    await button(body, "儲存銀行帳戶").trigger("click");
    await flushPromises();
    expect(customerService.createBankAccount).toHaveBeenCalledOnce();
    expect(JSON.parse(JSON.stringify(customerService.createBankAccount.mock.calls[0][1]))).not.toHaveProperty("swiftBic");
    wrapper.unmount();
  });

  it("omits blank SWIFT when clearing it on an existing bank account", async () => {
    promptPassword.mockResolvedValue({ reason: "清除測試 SWIFT", password: "pw" });
    const { wrapper, body } = await mounted();
    await body.find('button[aria-label="編輯 Example Bank 銀行帳戶"]').trigger("click");
    await field(body, "SWIFT／BIC").setValue("");
    await button(body, "儲存銀行帳戶").trigger("click");
    await flushPromises();
    expect(customerService.updateBankAccount).toHaveBeenCalledOnce();
    const payload = JSON.parse(JSON.stringify(customerService.updateBankAccount.mock.calls[0][2]));
    expect(payload).toHaveProperty("version", BANK.version);
    expect(payload).not.toHaveProperty("swiftBic");
    expect(payload).not.toHaveProperty("isDefault");
    wrapper.unmount();
  });

  it.each(["examplhh", "examplhh001", "invalid"])("keeps nonblank SWIFT %s subject to server validation", async (swiftBic) => {
    promptPassword.mockResolvedValue({ reason: "修改測試 SWIFT", password: "pw" });
    if (swiftBic === "invalid") customerService.updateBankAccount.mockRejectedValueOnce(new Error("銀行帳戶代碼無效"));
    const { wrapper, body } = await mounted();
    await body.find('button[aria-label="編輯 Example Bank 銀行帳戶"]').trigger("click");
    await field(body, "SWIFT／BIC").setValue(swiftBic);
    await button(body, "儲存銀行帳戶").trigger("click");
    await flushPromises();
    expect(customerService.updateBankAccount).toHaveBeenCalledWith(7, 9, expect.objectContaining({ swiftBic: swiftBic.toUpperCase() }));
    if (swiftBic === "invalid") expect(body.find('[role="alert"]').text()).toContain("銀行帳戶代碼無效");
    wrapper.unmount();
  });

  it("loads only the masked list and hides sensitive controls without exact permission", async () => {
    const { body } = await mounted({ canManage: false, canReveal: false });
    expect(body.text()).toContain("••••••••9001");
    expect(body.text()).not.toContain("123456789001");
    expect(body.find('button[aria-label="查看 Example Bank 完整帳號"]').exists()).toBe(false);
    expect(body.find('button[aria-label="編輯 Example Bank 銀行帳戶"]').exists()).toBe(false);
  });

  it("keeps revealed plaintext component-local and clears it after 30 seconds", async () => {
    vi.useFakeTimers();
    promptPassword.mockResolvedValue({ reason: "核對退款銀行帳戶", password: "pw" });
    customerService.revealBankAccount.mockResolvedValue({ id: 9, accountNumber: "123456789001", revealedAt: 1, expiresInSeconds: 30 });
    const { wrapper, body } = await mounted();
    await body.find('button[aria-label="查看 Example Bank 完整帳號"]').trigger("click"); await flushPromises();
    expect(body.text()).toContain("123456789001");
    expect(JSON.stringify(useSessionStore().$state)).not.toContain("123456789001");
    expect(window.location.href).not.toContain("123456789001");
    vi.advanceTimersByTime(30_000); await flushPromises();
    expect(body.text()).not.toContain("123456789001");
    wrapper.unmount();
  });

  it("clears revealed plaintext immediately when reveal permission is removed", async () => {
    promptPassword.mockResolvedValue({ reason: "核對退款銀行帳戶", password: "pw" });
    customerService.revealBankAccount.mockResolvedValue({ id: 9, accountNumber: "123456789001", revealedAt: 1, expiresInSeconds: 30 });
    const { wrapper, body } = await mounted();
    await body.find('button[aria-label="查看 Example Bank 完整帳號"]').trigger("click"); await flushPromises();
    await wrapper.setProps({ canReveal: false }); await flushPromises();
    expect(body.text()).not.toContain("123456789001");
  });

  it("clears revealed plaintext and reloads when the customer changes", async () => {
    promptPassword.mockResolvedValue({ reason: "核對退款銀行帳戶", password: "pw" });
    customerService.revealBankAccount.mockResolvedValue({ id: 9, accountNumber: "123456789001", revealedAt: 1, expiresInSeconds: 30 });
    customerService.bankAccounts.mockResolvedValueOnce({ items: [BANK] }).mockResolvedValueOnce({ items: [{ ...BANK, id: 10, customerId: 8, bankName: "Second Bank", maskedAccountNumber: "••••0022" }] });
    const { wrapper, body } = await mounted();
    await body.find('button[aria-label="查看 Example Bank 完整帳號"]').trigger("click"); await flushPromises();
    expect(body.text()).toContain("123456789001");
    await wrapper.setProps({ customerId: 8 });
    expect(body.text()).not.toContain("123456789001");
    await flushPromises();
    expect(body.text()).toContain("Second Bank");
    expect(customerService.bankAccounts).toHaveBeenLastCalledWith(8);
  });

  it("clears an unsaved account number before the page enters browser history cache", async () => {
    const { body } = await mounted();
    await body.findAll("button").find((button) => button.text() === "新增銀行帳戶").trigger("click");
    const account = body.findAll(".q-field").find((field) => field.text().includes("帳號／IBAN")).find("input");
    await account.setValue("123456789001");
    window.dispatchEvent(new Event("pagehide")); await flushPromises();
    expect(account.element.value).toBe("");
  });
});
