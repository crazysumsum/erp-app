import { flushPromises, mount } from "@vue/test-utils";
import { Quasar, QToggle } from "quasar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/services/customerSettings.js", () => ({
  default: { get: vi.fn(), update: vi.fn(), history: vi.fn() }
}));
vi.mock("@/framework/ui/confirm.js", () => ({ promptPassword: vi.fn() }));
vi.mock("@/framework/ui/notify.js", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));

import customerSettings from "@/services/customerSettings.js";
import { promptPassword } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import CustomerSettingsPage from "@/pages/customers/CustomerSettingsPage.vue";

const row = {
  id: 9, occurredAt: 1700000000000, actorUsername: "settings-manager", reason: "核准的新設定",
  before: { requireActivationApproval: null }, after: { requireActivationApproval: true }
};
let wrapper;
function mountPage() {
  wrapper = mount(CustomerSettingsPage, {
    global: { plugins: [Quasar], stubs: { PageHeader: true, CustomerCatalogPanel: true } }
  });
  return wrapper;
}

beforeEach(() => {
  vi.resetAllMocks();
  customerSettings.get.mockResolvedValue({ requireActivationApproval: false, version: 1 });
});
afterEach(() => wrapper?.unmount());

it("renders Customer settings history loading, empty and retry states", async () => {
  let resolveFirst;
  customerSettings.history.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }));
  mountPage();
  expect(wrapper.text()).toContain("載入設定變更歷程");
  resolveFirst({ items: [], total: 0, page: 1, pageSize: 20 });
  await flushPromises();
  expect(wrapper.text()).toContain("尚無設定變更紀錄");

  wrapper.unmount();
  customerSettings.history
    .mockRejectedValueOnce(new Error("讀取暫時失敗"))
    .mockResolvedValueOnce({ items: [row], total: 1, page: 1, pageSize: 20 });
  mountPage();
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("讀取暫時失敗");
  await wrapper.findAll("button").find(button => button.text() === "重試").trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("核准的新設定");
  expect(wrapper.text()).toContain("settings-manager");
  expect(wrapper.text()).toContain("未提供");
});

it("refreshes Customer settings history after a successful save without turning a history error into a save error", async () => {
  customerSettings.history
    .mockResolvedValueOnce({ items: [], total: 0, page: 1, pageSize: 20 })
    .mockRejectedValueOnce(new Error("歷程暫時無法更新"));
  customerSettings.update.mockResolvedValue({ requireActivationApproval: true, version: 2 });
  promptPassword.mockResolvedValue({ reason: "核准設定更新", password: "test-password" });
  mountPage();
  await flushPromises();

  wrapper.getComponent(QToggle).vm.$emit("update:modelValue", true);
  await flushPromises();
  expect(customerSettings.history.mock.calls.map(([page]) => page)).toEqual([1, 1]);
  expect(wrapper.text()).toContain("目前為 開啟");
  expect(wrapper.get('[role="alert"]').text()).toContain("歷程暫時無法更新");
  expect(notifySuccess).toHaveBeenCalledWith("已開啟客戶啟用審批");
  expect(notifyError).not.toHaveBeenCalled();
});
