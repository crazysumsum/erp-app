import { flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { QSelect, Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/framework/http/ApiError.js";
import { httpClient } from "@/framework/http/HttpClient.js";
import BinMovesPage, { page } from "@/pages/inventory/BinMovesPage.vue";
import { useSessionStore } from "@/stores/session.js";

vi.mock("@/framework/http/HttpClient.js", () => ({ httpClient: { get: vi.fn(), post: vi.fn() } }));

const balance = {
  balanceId: 7, warehouse: { warehouseId: 1, code: "WH-A" }, bin: { binId: 2, code: "A-01" },
  sku: { skuId: 42, code: "SKU-42" }, lot: null, stockStatus: "AVAILABLE", bucketFree: 5,
  baseUom: { uomId: 2, uomCode: "EA" }, version: 3
};
const groupId = "3039d782-64b6-4bae-89f8-cdc69f54c8ec";
const storageKey = "inventory-bin-move:v1:7";
let wrapper, router, pinia;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  sessionStorage.clear();
  vi.resetAllMocks();
});

async function openForm() {
  if (!router) {
    const Empty = { template: "<div />" };
    router = createRouter({
      history: createMemoryHistory(), routes: [
        { ...page, component: BinMovesPage, meta: { title: page.title } },
        { path: "/inventory/stocks", name: "inventory-stocks", component: Empty },
        { path: "/inventory/movements", name: "inventory-movements", component: Empty }
      ]
    });
    pinia = createPinia();
    useSessionStore(pinia).user = { id: 7, permissions: ["inventory.view", "inventory.operation"] };
    await router.push(page.path);
  }
  wrapper = mount(BinMovesPage, { global: { plugins: [pinia, Quasar, router] }, attachTo: document.body });
  await flushPromises();
}
const button = label => wrapper.findAll("button").find(item => item.text() === label);
async function click(label) {
  await button(label).trigger("click");
  await flushPromises();
}
async function select(scope, label, value) {
  scope.findAllComponents(QSelect).find(field => field.props("label") === label).vm.$emit("update:modelValue", value);
  await flushPromises();
}
async function fillLine(index, destination, quantity) {
  const row = wrapper.findAll("fieldset")[index];
  await select(row, "來源庫存", { id: balance.balanceId, ...balance });
  await select(row, "目的庫位", destination);
  await row.get('input[inputmode="numeric"]').setValue(quantity);
}
async function review() {
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(wrapper.get("h2").text()).toBe("確認整批庫位移動");
}

it("Bin Move form submits guarded rows, explains a Stocktake lock and reads back the original operation", async () => {
  const stockPath = "/api/v1/inventory/stocks";
  const movePath = "/api/v1/inventory/bin-moves";
  const lookupPath = "/api/v1/inventory/operations/by-source";
  const result = { status: "POSTED", operationId: 55, movementGroupId: groupId, lineCount: 2 };
  let operationAvailable = true;
  httpClient.get.mockImplementation(async (path, { params } = {}) => {
    if (path === stockPath + "/7") return balance;
    if (path === stockPath && params.binId === 3) return { items: [], total: 0 };
    if (path === stockPath && params.binId === 4) return { items: [{ ...balance, balanceId: 8,
      bin: { binId: 4, code: "A-03" }, bucketFree: 0, onHand: 0, version: 4 }], total: 1 };
    if (path === lookupPath) return operationAvailable
      ? { operationId: 55, resultId: groupId, resultType: "MOVEMENT_GROUP", resultSummary: result } : null;
    throw new Error(`Unexpected API read ${path}`);
  });
  httpClient.post
    .mockRejectedValueOnce(new ApiError({ status: 409, code: "BIN_LOCKED_BY_STOCKTAKE",
      details: { stocktakeLock: { stocktakeNumber: "ST-342", binCode: "A-02", count: 1 } } }))
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new ApiError({ code: "TIMEOUT" }))
    .mockRejectedValueOnce(new ApiError({ code: "TIMEOUT" }))
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new ApiError({ status: 409, code: "CONCURRENT_OPERATION" }));

  const fill = async () => {
    await select(wrapper, "倉庫", { id: 1, code: "WH-A" });
    await fillLine(0, { id: 3, code: "A-02" }, "2");
    await click("新增明細");
    await fillLine(1, { id: 4, code: "A-03" }, "1");
  };
  await openForm();
  await fill();
  await review();
  expect(httpClient.post).not.toHaveBeenCalled();
  await click("確認移動");
  const [[path, request]] = httpClient.post.mock.calls;
  expect(path).toBe(movePath);
  expect(request).toEqual({ idempotent: true, idempotencyKey: request.body.source.eventId, signal: expect.any(AbortSignal),
    body: { warehouseId: 1, source: { module: "INVENTORY", documentType: "BIN_MOVE", documentId: expect.any(String),
      lineId: "", eventId: expect.any(String) }, lines: [
      { sourceBalanceId: 7, destinationBinId: 3, quantity: 2, expectedSourceVersion: 3, expectedDestinationVersion: null },
      { sourceBalanceId: 7, destinationBinId: 4, quantity: 1, expectedSourceVersion: 3, expectedDestinationVersion: 4 }
    ] } });
  expect(wrapper.get('[role="alert"]').text()).toContain("庫位 A-02 正在盤點 ST-342");
  expect(wrapper.get('[role="alert"]').text()).toContain("待盤點過帳或取消");
  expect(wrapper.find('[role="status"]').exists()).toBe(false);
  expect(sessionStorage.getItem(storageKey)).toBeNull();

  await review();
  await click("確認移動");
  expect(wrapper.get('[role="status"]').text()).toContain("已完成庫位移動，共 2 行");
  const stockLinks = wrapper.findAll("a").filter(link => link.text().includes("庫存") && !link.text().includes("異動"));
  expect(stockLinks.map(link => new URL(link.attributes("href"), "http://test.local").searchParams.get("binId"))).toEqual(["2", "3", "2", "4"]);

  await click("新增庫位移動");
  await fill();
  await review();
  await click("確認移動");
  const [, latest] = httpClient.post.mock.calls[2];
  const { documentId, eventId } = latest.body.source;
  expect(JSON.parse(sessionStorage.getItem(storageKey))).toMatchObject({ documentId, eventId });
  wrapper.unmount();
  await openForm();
  expect(wrapper.find("form").exists()).toBe(false);
  await click("查詢原操作結果");
  expect(httpClient.get).toHaveBeenLastCalledWith(lookupPath, { signal: expect.any(AbortSignal), params: {
    sourceModule: "INVENTORY", sourceDocumentType: "BIN_MOVE", sourceDocumentId: documentId, sourceLineId: "", sourceEventId: eventId
  } });
  expect(httpClient.post).toHaveBeenCalledTimes(3);
  expect(wrapper.get('[role="status"]').text()).toContain("操作 #55");
  expect(wrapper.get('a[href^="/inventory/movements"]').attributes("href")).toContain(`sourceDocumentId=${documentId}`);
  expect(sessionStorage.getItem(storageKey)).toBeNull();

  operationAvailable = false;
  await click("新增庫位移動");
  await fill();
  await review();
  await click("確認移動");
  const original = httpClient.post.mock.calls[3][1];
  expect(button("以原識別重送")).toBeUndefined();
  wrapper.unmount();
  await openForm();
  expect(button("以原識別重送")).toBeUndefined();
  await click("查詢原操作結果");
  expect(httpClient.post).toHaveBeenCalledTimes(4);
  expect(button("以原識別重送")).toBeDefined();
  await click("以原識別重送");
  expect(httpClient.post).toHaveBeenCalledTimes(5);
  expect(httpClient.post.mock.calls[4]).toEqual([movePath, { ...original, signal: expect.any(AbortSignal) }]);
  expect(wrapper.get('[role="status"]').text()).toContain("操作 #55");
  expect(sessionStorage.getItem(storageKey)).toBeNull();

  await click("新增庫位移動");
  await fill();
  await review();
  await click("確認移動");
  expect(httpClient.post).toHaveBeenCalledTimes(6);
  expect(wrapper.get('[role="alert"]').text()).toContain("其他操作");
  expect(wrapper.find("form").exists()).toBe(true);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});
