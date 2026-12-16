import { flushPromises, mount } from "@vue/test-utils";
import { Quasar } from "quasar";
import { expect, it, vi } from "vitest";
import ApprovedDevices from "@/components/device/ApprovedDevices.vue";
import { promptPassword } from "@/framework/ui/confirm.js";
import deviceService from "@/services/device.js";

vi.mock("@/services/device.js", () => ({ default: { listApproved: vi.fn(), revoke: vi.fn() } }));
vi.mock("@/framework/ui/confirm.js", () => ({ promptPassword: vi.fn() }));
vi.mock("@/framework/ui/notify.js", () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }));

it("更改帳號會清空結果，取消不送出，撤銷遇衝突後須重新查詢", async () => {
  const wrapper = mount(ApprovedDevices, { global: { plugins: [Quasar] } });
  const input = wrapper.get("input");
  async function lookup(username, id) {
    deviceService.listApproved.mockResolvedValueOnce([
      { id, label: "Office", deviceIdPrefix: "abc", requestedAt: 100, reviewedAt: null }
    ]);
    await input.setValue(username);
    expect(wrapper.text()).not.toContain("Office");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(deviceService.listApproved).toHaveBeenLastCalledWith(username);
    expect(wrapper.text()).toContain("Office");
  }
  await lookup("Alice", 1);
  await lookup("Bob", 2);
  const revoke = wrapper.findAll("button").find(button => button.text() === "撤銷");
  promptPassword.mockResolvedValueOnce(null);
  await revoke.trigger("click");
  await flushPromises();
  expect(deviceService.revoke).not.toHaveBeenCalled();
  promptPassword.mockResolvedValueOnce("secret");
  deviceService.revoke.mockRejectedValueOnce({ status: 409 });
  await revoke.trigger("click");
  await flushPromises();
  expect(deviceService.revoke).toHaveBeenCalledWith(2, "secret", "", "Bob");
  expect(wrapper.text()).not.toContain("Office");
  wrapper.unmount();
});
