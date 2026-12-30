import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { Quasar } from "quasar";
import { h } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/framework/ui/confirm.js", () => ({ promptReason: vi.fn() }));
vi.mock("@/components/purchasing/GoodsReceiptConfirmDialog.vue", () => ({
  default: {
    setup(_props, { expose }) {
      expose({ review: () => Promise.resolve(true) });
      return () => null;
    }
  }
}));
vi.mock("@/framework/ui/notify.js", () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }));
vi.mock("@/services/purchasing.js", () => ({ default: Object.fromEntries(["getGoodsReceipt", "getPurchaseOrder", "lookupReceivingWarehouses", "lookupReceivingBins",
  "updateGoodsReceipt", "confirmGoodsReceipt", "listGoodsReceipts", "exportGoodsReceipts"].map((name) => [name, vi.fn()])) }));
import purchasing from "@/services/purchasing.js";
import { useSessionStore } from "@/stores/session.js";
import EditPage from "@/pages/purchasing/GoodsReceiptEditPage.vue";
import ListPage from "@/pages/purchasing/GoodsReceiptsPage.vue";

const draft = { id: 8, number: "GR-202611-000008", status: "DRAFT", version: 2, purchaseOrderId: 5, businessReceiptDate: "2026-11-20", supplierDeliveryNote: "", notes: "",
  supplierExceptionReason: "", allowedActions: ["update", "cancel", "confirm"], lines: [{ purchaseOrderLineId: 11, overReceiptReason: "", skuExceptionReason: "",
    details: [{ inputUomId: 2, receivedQuantity: "1.000000", warehouseId: 3, binId: 31, lotNumber: "", expiryDate: null, manufactureDate: null, stockStatus: "AVAILABLE", expiryOverrideReason: "" }] }] };
const purchaseOrder = { id: 5, number: "PO-202611-000005", supplierName: "供應商", status: "CONFIRMED", defaultReceivingWarehouseId: 3, lines: [{ id: 11, lineNumber: 1, skuCode: "A", skuName: "貨品",
  trackingPolicy: "none", baseUomId: 1, baseUomCode: "EA", purchaseUomId: 2, purchaseUomCode: "BOX", uomToBaseFactor: 12, orderedBaseQuantity: "24", netReceivedBaseQuantity: "0",
  outstandingBaseQuantity: "24", closedRemainingBaseQuantity: "0" }] };

let wrapper, router;
async function mountEdit() {
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/purchasing/goods-receipts/:id/edit", component: EditPage },
    { path: "/purchasing/goods-receipts/:id", component: { render: () => h("div", "detail") } }] });
  await router.push("/purchasing/goods-receipts/8/edit"); await router.isReady();
  wrapper = mount({ render: () => h(RouterView) }, { global: { plugins: [Quasar, router] }, attachTo: document.body });
  await flushPromises();
}
const button = (label) => wrapper.findAll("button").find((b) => b.text().includes(label));

it("收貨單列表套用及清除篩選，匯出使用已套用條件並顯示超限提示", async () => {
  setActivePinia(createPinia());
  useSessionStore().user = { id: 7, permissions: ["purchasing.view"], roles: [] };
  purchasing.listGoodsReceipts.mockResolvedValue({ rows: [], rowsNumber: 0 });
  purchasing.exportGoodsReceipts.mockRejectedValueOnce(new Error("一次最多匯出 50,000 列收貨資料，請縮小篩選範圍"));
  const path = "/purchasing/goods-receipts";
  router = createRouter({ history: createMemoryHistory(), routes: [{ path, component: ListPage }] });
  await router.push({ path, query: { hasExpiryOverride: "false" } });
  wrapper = mount(ListPage, { global: { plugins: [Quasar, router] } });
  try {
    await flushPromises();
    expect(button("新增收貨單")).toBeUndefined();
    await wrapper.get('input[aria-label="SKU 代碼"]').setValue(" BOX-A ");
    expect(button("匯出 CSV").attributes("disabled")).toBeDefined();
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    const filters = { skuCode: "BOX-A", hasExpiryOverride: "false" };
    expect(router.currentRoute.value.query).toEqual(filters);
    expect(purchasing.listGoodsReceipts).toHaveBeenLastCalledWith(expect.objectContaining({ ...filters, page: 1 }));
    await button("匯出 CSV").trigger("click");
    await flushPromises();
    expect(purchasing.exportGoodsReceipts).toHaveBeenCalledWith({ ...filters, signal: expect.any(AbortSignal) });
    expect(wrapper.get('[role="alert"]').text()).toContain("請縮小篩選範圍");
    await button("清除篩選").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({});
    expect(wrapper.text()).not.toContain("請縮小篩選範圍");
  } finally {
    wrapper.unmount();
  }
});

describe("收貨單編輯頁（TASK-031；TL 558fb167 R1）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useSessionStore().user = { id: 7, permissions: ["purchasing.view", "receiving.operation"], roles: [] };
    vi.clearAllMocks();
    purchasing.getGoodsReceipt.mockResolvedValue(structuredClone(draft));
    purchasing.getPurchaseOrder.mockResolvedValue(purchaseOrder);
    purchasing.lookupReceivingWarehouses.mockResolvedValue([{ id: 3, code: "W3", name: "主倉" }]);
    purchasing.lookupReceivingBins.mockResolvedValue([{ id: 31, code: "A1" }]);
  });
  afterEach(() => wrapper?.unmount());

  it("UAT-082 在收貨表單顯示可見的盤點單號、庫位及下一步", async () => {
    const lockFailure = (stocktakeLock) => Object.assign(new Error("庫位正在盤點，暫時不能異動"), {
      status: 409, code: "BIN_LOCKED_BY_STOCKTAKE", details: { stocktakeLock }
    });
    purchasing.confirmGoodsReceipt.mockRejectedValueOnce(lockFailure({ binCode: "A1", stocktakeNumber: "ST-201", count: 1 }))
      .mockRejectedValueOnce(lockFailure({ binCode: "A1" }));

    await mountEdit();
    for (const [prefix, guidance] of [
      ["庫位 A1 正在盤點 ST-201", "待盤點過帳或取消後再試"],
      ["庫位 A1 正在盤點，暫時不能異動", "請聯絡庫存人員"]
    ]) {
      await button("確認收貨並入庫").trigger("click");
      await wrapper.find("form").trigger("submit");
      await flushPromises();
      const message = wrapper.get('form [role="alert"]').text();
      expect(message).toContain(prefix);
      expect(message).toContain(guidance);
    }
    expect(wrapper.get('form [role="alert"]').text()).not.toContain("ST-201");
    expect(router.currentRoute.value.path).toBe("/purchasing/goods-receipts/8/edit");
  });

  it("確認被拒時以畫面行號及欄名顯示錯誤摘要，保留欄位紅字及輸入", async () => {
    const line = draft.lines[0], poLine = purchaseOrder.lines[0];
    purchasing.getPurchaseOrder.mockResolvedValue({ ...purchaseOrder, lines: [poLine,
      { ...poLine, id: 12, lineNumber: 2, trackingPolicy: "batch_expiry" },
      { ...poLine, id: 14, lineNumber: 4, trackingPolicy: "batch_expiry" }] });
    purchasing.getGoodsReceipt.mockResolvedValue({ ...draft, lines: [
      { ...line, purchaseOrderLineId: 12 }, { ...line, purchaseOrderLineId: 14, details: [line.details[0], line.details[0]] }] });
    const lotMessage = "這個 SKU 必須提供批次資料";
    purchasing.confirmGoodsReceipt.mockRejectedValueOnce(Object.assign(new Error(lotMessage), {
      status: 409, code: "LOT_REQUIRED", details: { field: "lines.0.details.0.lotNumber" }
    })).mockRejectedValueOnce(Object.assign(new Error("欄位驗證失敗"), { status: 400, details: [
      { location: "body", path: "/lines/0/overReceiptReason", message: "請填寫超收原因" },
      { location: "body", path: "/supplierExceptionReason", message: "請填寫供應商例外原因" },
      { location: "body", path: "/lines/1/details/1/expiryOverrideReason", message: "請填寫放行原因" },
      { location: "body", path: "/unmappedField", message: "請重新檢查收貨資料" }
    ] }));

    await mountEdit();
    async function confirmReceipt() {
      await button("確認收貨並入庫").trigger("click");
      await wrapper.find("form").trigger("submit");
      await flushPromises();
      return wrapper.get('form [role="alert"]');
    }
    const summary = await confirmReceipt();
    expect(summary.findAll("li").map((item) => item.text())).toEqual([`第 2 行 批號：${lotMessage}`]);
    expect(summary.element).toBe(document.activeElement);
    const receiptLine = wrapper.get('[data-testid="receipt-line-0"]');
    expect(receiptLine.get('input[aria-label="批號 *"]').attributes("aria-invalid")).toBe("true");
    expect(receiptLine.text()).toContain(lotMessage);
    expect(receiptLine.get('input[aria-label="數量 *"]').element.value).toBe("1.000000");

    const retry = await confirmReceipt();
    expect(retry.findAll("li").map((item) => item.text())).toEqual([
      "第 2 行 超收原因：請填寫超收原因", "供應商例外原因：請填寫供應商例外原因",
      "第 4 行 第 2 筆明細 低效期放行原因：請填寫放行原因", "請重新檢查收貨資料"
    ]);
    expect(router.currentRoute.value.path).toBe("/purchasing/goods-receipts/8/edit");
  });

  it("確認結果不明：表單全部鎖定，只可以喺 banner 以原內容重試；重試送出嘅 body（連 eventId）同第一次一樣", async () => {
    purchasing.confirmGoodsReceipt.mockRejectedValueOnce(Object.assign(new Error("逾時"), { code: "TIMEOUT" }))
      .mockResolvedValueOnce({ id: 8, number: draft.number, status: "CONFIRMED", version: 3 });
    await mountEdit();
    await button("確認收貨並入庫").trigger("click"); await wrapper.find("form").trigger("submit"); await flushPromises();
    expect(wrapper.find("[data-testid=gr-uncertain]").exists()).toBe(true);
    const fieldset = wrapper.find("fieldset");
    expect(fieldset.attributes("disabled")).toBeDefined();
    expect(fieldset.attributes("inert")).toBeDefined();
    await button("以原內容重試確認").trigger("click"); await flushPromises();
    expect(purchasing.confirmGoodsReceipt).toHaveBeenCalledTimes(2);
    const [[firstId, first], [secondId, second]] = purchasing.confirmGoodsReceipt.mock.calls;
    expect([secondId, second]).toEqual([firstId, first]);
    expect(first.eventId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(router.currentRoute.value.path).toBe("/purchasing/goods-receipts/8");
  });

  it("儲存結果不明亦一樣鎖定，重試送原內容；明確拒絕就唔鎖", async () => {
    purchasing.updateGoodsReceipt.mockRejectedValueOnce(Object.assign(new Error("網絡錯誤"), { code: "NETWORK_ERROR" }))
      .mockResolvedValueOnce({ id: 8, number: draft.number, status: "DRAFT", version: 3 });
    await mountEdit();
    await button("儲存草稿").trigger("click"); await wrapper.find("form").trigger("submit"); await flushPromises();
    expect(wrapper.find("fieldset").attributes("disabled")).toBeDefined();
    await button("以原內容重試儲存").trigger("click"); await flushPromises();
    const [[, first], [, second]] = purchasing.updateGoodsReceipt.mock.calls;
    expect(second).toEqual(first);
    expect(wrapper.find("[data-testid=gr-uncertain]").exists()).toBe(false);

    purchasing.updateGoodsReceipt.mockRejectedValueOnce(Object.assign(new Error("版本衝突"), { code: "VERSION_CONFLICT", status: 409 }));
    await button("儲存草稿").trigger("click"); await wrapper.find("form").trigger("submit"); await flushPromises();
    expect(wrapper.find("[data-testid=gr-uncertain]").exists()).toBe(false);
    expect(wrapper.find("fieldset").attributes("disabled")).toBeUndefined();
  });
});
