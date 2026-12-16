import { flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Page, { page } from "@/pages/inventory/OpeningPage.vue";
import inventory from "@/services/inventory.js";
import { useSessionStore } from "@/stores/session.js";

vi.mock("@/services/inventory.js", () => ({ default: {
  getOpeningControl: vi.fn(), getOpening: vi.fn(), listOpeningJobs: vi.fn(), confirmOpening: vi.fn(), goLive: vi.fn(), downloadOpeningTemplate: vi.fn()
} }));

const PRE = { status: "PRE_GO_LIVE", version: 7 };
const LIVE = { status: "LIVE", version: 8 };
let wrapper;

beforeEach(() => {
  vi.resetAllMocks();
  inventory.getOpeningControl.mockResolvedValue(PRE);
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open() {
  const pinia = createPinia(), session = useSessionStore(pinia);
  session.user = { id: 1, roles: [], permissions: ["inventory.view", "inventory.mgmt"] };
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: page.path, component: Page }] });
  await router.push(page.path);
  await router.isReady();
  wrapper = mount(Page, { global: { plugins: [Quasar, router, pinia], stubs: {
    InventoryHighRiskDialog: { props: ["modelValue", "execute", "confirmLabel"],
      template: '<button v-if="modelValue" type="button" @click="execute(\'synthetic fixture\')">{{ confirmLabel }}</button>' }
  } } });
  await flushPromises();
  return wrapper;
}

const button = label => wrapper.findAll("button").find(value => value.text() === label);
async function submit(version = "7") {
  await wrapper.get("#opening-go-live-version").setValue(version);
  await wrapper.get("#opening-go-live-reason").setValue("兩倉對帳已簽核");
  await wrapper.get('form[aria-labelledby="opening-go-live"]').trigger("submit");
  await button("確認結案").trigger("click");
  await flushPromises();
}

it("G3 direct navigation reads LIVE and hides both Opening writes", async () => {
  inventory.getOpeningControl.mockResolvedValue(LIVE);
  await open();
  expect(wrapper.text()).toContain("期初匯入已關閉");
  expect(wrapper.find("#opening-file").exists()).toBe(false);
  expect(wrapper.find("#opening-go-live-version").exists()).toBe(false);
  expect(wrapper.find("#opening-job-id").exists()).toBe(true);
});

it("G3 requires the signed version and uses its value for the one-way confirmation", async () => {
  inventory.goLive.mockResolvedValue({ ...LIVE, postedAt: 1, operationId: 42 });
  await open();
  expect(button("核對並結案").attributes("disabled")).toBeDefined();
  await submit();
  expect(inventory.goLive).toHaveBeenCalledOnce();
  expect(inventory.goLive).toHaveBeenCalledWith({
    expectedVersion: 7, reason: "兩倉對帳已簽核", eventId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
    password: "synthetic fixture"
  }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(wrapper.text()).toContain("期初匯入已關閉");
  expect(wrapper.find("#opening-file").exists()).toBe(false);
});

it("G3 version conflict requires another status read and an explicit reconciliation version", async () => {
  inventory.goLive.mockRejectedValue(Object.assign(new Error("版本已改"), { status: 409, code: "VERSION_CONFLICT" }));
  await open();
  await submit("6");
  expect(inventory.goLive.mock.calls[0][0].expectedVersion).toBe(6);
  expect(wrapper.text()).toContain("重新對帳");
  expect(wrapper.find("#opening-go-live-version").exists()).toBe(false);
  inventory.getOpeningControl.mockResolvedValue({ status: "PRE_GO_LIVE", version: 8 });
  await button("重新讀取結案狀態").trigger("click");
  await flushPromises();
  expect(wrapper.get("#opening-go-live-version").element.value).toBe("");
  expect(button("核對並結案").attributes("disabled")).toBeDefined();
  expect(inventory.goLive).toHaveBeenCalledOnce();
});

it("FR-104 downloads the opening CSV filename and header from the server", async () => {
  const header = "warehouseCode,binCode,skuCode,lotNumber,expiryDate,stockStatus,baseQuantity,unitCostHkd\r\n";
  const blob = new Blob([header], { type: "text/csv" });
  const createObjectURL = vi.fn(() => "blob:opening-template");
  const revokeObjectURL = vi.fn();
  const filenames = [];
  const originalURL = URL;
  vi.stubGlobal("URL", class extends originalURL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function record() {
    filenames.push(this.download);
  });
  inventory.downloadOpeningTemplate.mockResolvedValue({ blob, fileName: "inventory-opening-template.csv" });
  await open();
  const download = wrapper.findAll("button").find(control => control.text().endsWith("下載範本"));
  expect(download?.exists()).toBe(true);
  await download.trigger("click");
  await flushPromises();
  expect(inventory.downloadOpeningTemplate).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
  expect(filenames).toEqual(["inventory-opening-template.csv"]);
  expect(createObjectURL).toHaveBeenCalledWith(blob);
  const text = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(createObjectURL.mock.calls[0][0]);
  });
  expect(text).toBe(header);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:opening-template");
});

const jobSummary = (id, status = "INVALID") => ({
  id, status, createdAt: Date.UTC(2026, 11, 15, 17), completedAt: null, readyRows: status === "READY" ? 2 : 0
});
const detail = id => ({ ...jobSummary(id, "READY"), version: 1, control: PRE, skippedRows: [], errors: [] });
async function click(label) {
  await button(label).trigger("click");
  await flushPromises();
}

it("Opening list loads on demand, shows an empty result and retries a failed read", async () => {
  inventory.listOpeningJobs.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce({ rows: [], rowsNumber: 0 });
  await open();
  expect(inventory.listOpeningJobs).not.toHaveBeenCalled();
  await click("顯示匯入清單");
  expect(wrapper.text()).toContain("無法讀取匯入清單");
  await click("重試");
  expect(wrapper.text()).toContain("尚無匯入紀錄");
  expect(inventory.listOpeningJobs).toHaveBeenCalledTimes(2);
  expect(inventory.getOpening).not.toHaveBeenCalled();
});

it("Opening list pages by five and opens the selected persisted result on LIVE", async () => {
  inventory.getOpeningControl.mockResolvedValue(LIVE);
  inventory.listOpeningJobs.mockResolvedValueOnce({ rows: [6, 5, 4, 3, 2].map(id => jobSummary(id)), rowsNumber: 6 })
    .mockResolvedValueOnce({ rows: [jobSummary(1, "READY")], rowsNumber: 6 });
  inventory.getOpening.mockResolvedValue({ ...detail(1), control: LIVE });
  await open();
  await click("顯示匯入清單");
  expect(button("上一頁").attributes("disabled")).toBeDefined();
  await click("下一頁");
  expect(inventory.listOpeningJobs).toHaveBeenLastCalledWith({ page: 2, rowsPerPage: 5, signal: expect.any(AbortSignal) });
  expect(button("下一頁").attributes("disabled")).toBeDefined();
  expect(wrapper.text()).not.toContain("可確認入帳");
  await click("#1");
  expect(inventory.getOpening).toHaveBeenCalledWith("1", { signal: expect.any(AbortSignal) });
  expect(wrapper.vm.$route.query.id).toBe("1");
  expect(wrapper.find("#opening-reason").exists()).toBe(false);
  expect(wrapper.text()).toContain("期初已結案，不可入帳");
});

it("Opening list ignores a late response after collapse and a new read", async () => {
  let resolve;
  inventory.listOpeningJobs.mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ rows: [jobSummary(42)], rowsNumber: 1 });
  await open();
  await click("顯示匯入清單");
  expect(wrapper.text()).toContain("正在讀取匯入清單");
  const signal = inventory.listOpeningJobs.mock.calls[0][0].signal;
  await click("收起匯入清單");
  expect(signal.aborted).toBe(true);
  await click("顯示匯入清單");
  resolve({ rows: [jobSummary(99)], rowsNumber: 1 });
  await flushPromises();
  expect(button("#42")).toBeDefined();
  expect(button("#99")).toBeUndefined();
});

it("Opening list clears summaries and cancels pending reads when management permission is lost", async () => {
  let resolve;
  inventory.listOpeningJobs.mockResolvedValueOnce({ rows: [jobSummary(12)], rowsNumber: 6 })
    .mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await open();
  await click("顯示匯入清單");
  expect(button("#12")).toBeDefined();
  await click("下一頁");
  const signal = inventory.listOpeningJobs.mock.calls[1][0].signal;
  const session = useSessionStore();
  session.user = { id: 1, roles: [], permissions: ["inventory.view"] };
  await flushPromises();
  expect(signal.aborted).toBe(true);
  resolve({ rows: [jobSummary(5)], rowsNumber: 6 });
  session.user = { id: 1, roles: [], permissions: ["inventory.view", "inventory.mgmt"] };
  await flushPromises();
  expect(button("#12")).toBeUndefined();
  expect(button("#5")).toBeUndefined();
  expect(button("顯示匯入清單")).toBeDefined();

  inventory.getOpening.mockResolvedValue(detail(12));
  await wrapper.get("#opening-job-id").setValue("12");
  await wrapper.get('form[aria-labelledby="opening-query"]').trigger("submit");
  await flushPromises();
  expect(wrapper.find("#opening-reason").exists()).toBe(true);
  inventory.listOpeningJobs.mockRejectedValueOnce({ status: 403, code: "PERMISSION_STALE" });
  await click("顯示匯入清單");
  expect(wrapper.find("#opening-result").exists()).toBe(false);
  expect(wrapper.find("#opening-file").exists()).toBe(false);
  expect(wrapper.text()).toContain("權限已變更");
});

it("Opening list cannot replace an uncertain submission before manual verification of its original job", async () => {
  inventory.listOpeningJobs.mockResolvedValue({ rows: [jobSummary(2), jobSummary(1, "READY")], rowsNumber: 2 });
  inventory.getOpening.mockResolvedValue(detail(1));
  inventory.confirmOpening.mockRejectedValue({ status: 503 });
  await open();
  await click("顯示匯入清單");
  await click("#1");
  await wrapper.get("#opening-job-id").setValue("2");
  await wrapper.get("#opening-reason").setValue("核對本次期初清單");
  await wrapper.get('form[aria-labelledby="opening-review"]').trigger("submit");
  await click("確認過帳");
  expect(inventory.confirmOpening).toHaveBeenCalledOnce();
  expect(wrapper.text()).toContain("入帳結果未確認");
  expect(button("顯示匯入清單").attributes("disabled")).toBeDefined();
  expect(wrapper.get("#opening-job-id").attributes("readonly")).toBeDefined();
  expect(wrapper.get("#opening-job-id").element.value).toBe("1");
  expect(button("上傳預檢").attributes("disabled")).toBeDefined();
  await wrapper.get('form[aria-labelledby="opening-query"]').trigger("submit");
  await flushPromises();
  expect(inventory.getOpening).toHaveBeenLastCalledWith("1", expect.anything());
  expect(inventory.getOpening).toHaveBeenCalledTimes(2);
  expect(button("顯示匯入清單").attributes("disabled")).toBeUndefined();
  expect(inventory.confirmOpening).toHaveBeenCalledOnce();
});
