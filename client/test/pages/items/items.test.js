import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { QBtn, QSelect, Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/item.js", () => ({
  default: {
    listItems: vi.fn(),
    getItem: vi.fn(),
    listSkus: vi.fn(),
    getSku: vi.fn(),
    previewDeactivation: vi.fn(),
    deactivateSku: vi.fn(),
    discontinueSku: vi.fn(),
    archiveSku: vi.fn(),
    restoreSku: vi.fn(),
    bulkChangeStatus: vi.fn()
  },
  service: { name: "item" }
}));
vi.mock("@/services/itemCatalog.js", () => ({
  default: { categoryTree: vi.fn(), brandList: vi.fn() }
}));
vi.mock("@/services/itemImport.js", () => ({
  default: { exportSkus: vi.fn() }
}));
vi.mock("@/framework/ui/confirm.js", () => ({
  promptPassword: vi.fn(),
  promptReason: vi.fn()
}));
vi.mock("@/framework/ui/notify.js", () => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn()
}));

import itemService from "@/services/item.js";
import itemCatalogService from "@/services/itemCatalog.js";
import itemImportService from "@/services/itemImport.js";
import { promptPassword, promptReason } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import ItemsPage, { page } from "@/pages/items/ItemsPage.vue";
import { useSessionStore } from "@/stores/session.js";

const ITEM_ROWS = [
  {
    id: 1,
    name: "Vitamin C 1000mg",
    categoryName: "Vitamins",
    brandName: "Brand A",
    productType: "standard",
    skuCount: 2,
    status: "active",
    updatedAt: 1700000000000
  }
];

const SKU_ROWS = [
  {
    id: 10,
    skuCode: "VITC-90",
    skuName: "Vitamin C 1000mg 90s",
    itemId: 1,
    itemName: "Vitamin C 1000mg",
    categoryName: "Vitamins",
    brandName: "Brand A",
    variantSummary: "容量：90 粒",
    primaryBarcode: "4710088412345",
    baseUomCode: "EA",
    suggestedRetailPrice: { amount: "199.00", currency: "HKD", taxBasis: "exclusive" },
    status: "active",
    version: 1,
    updatedAt: 1700000000000
  }
];

async function mountItemsPage({
  permissions = ["item.view", "item.mgmt"],
  initialRoute = "/items",
  itemRows = ITEM_ROWS,
  skuRows = SKU_ROWS,
  itemRowsNumber = itemRows.length,
  skuRowsNumber = skuRows.length
} = {}) {
  itemService.listItems.mockResolvedValue({ rows: itemRows, rowsNumber: itemRowsNumber });
  itemService.listSkus.mockResolvedValue({ rows: skuRows, rowsNumber: skuRowsNumber });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: page.path, name: page.name, component: ItemsPage }]
  });
  await router.push(initialRoute);
  await router.isReady();

  const session = useSessionStore();
  session.user = { id: 1, username: "sam", displayName: "Sam Wong", permissions, roles: [] };

  const wrapper = mount(ItemsPage, { global: { plugins: [Quasar, router] }, attachTo: document.body });
  await flushPromises();

  return { wrapper, router, body: new DOMWrapper(document.body) };
}

describe("pages/items/ItemsPage.vue", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    document.body.innerHTML = "";
    vi.clearAllMocks();
    itemService.previewDeactivation.mockResolvedValue({
      queriedAt: 1700000000000,
      skus: [{ skuCode: "VITC-90", transfers: { message: "請交倉務核實在途調撥" }, salesOrders: { message: "請交銷售核實尚未出貨的分配" } }]
    });
    itemCatalogService.categoryTree.mockResolvedValue([{ id: 4, name: "飲品" }]);
    itemCatalogService.brandList.mockResolvedValue({ rows: [{ id: 7, name: "測試品牌" }], rowsNumber: 1 });
  });

  it("預設顯示 SKU 平鋪視圖，開機以分頁 fetch 載入", async () => {
    const { wrapper, router } = await mountItemsPage();

    expect(itemService.listSkus).toHaveBeenCalled();
    expect(itemService.listItems).not.toHaveBeenCalled();
    const row = wrapper.get("tbody tr");
    for (const value of ["VITC-90", "Vitamin C 1000mg 90s", "容量：90 粒", "Vitamins", "Brand A"]) {
      expect(row.text()).toContain(value);
    }

    for (const [label, sortBy] of [["SKU 名稱", "name"], ["分類", "category"], ["品牌", "brand"], ["狀態", "status"]]) {
      const header = wrapper.findAll("thead th").find((cell) => cell.text().startsWith(label));
      expect(header, label).toBeDefined();
      const requestCount = itemService.listSkus.mock.calls.length;
      await header.get("button").trigger("click");
      await flushPromises();

      expect(itemService.listSkus).toHaveBeenCalledTimes(requestCount + 1);
      expect(itemService.listSkus).toHaveBeenLastCalledWith(expect.objectContaining({ sortBy, descending: false }));
      expect(router.currentRoute.value.query.sortBy).toBe(sortBy);
    }
  });

  it("撳「商品」切換做 Item 視圖，改用 listItems 載入", async () => {
    const { wrapper } = await mountItemsPage();

    await wrapper.findAll(".q-btn-toggle .q-btn").find((btn) => btn.text() === "商品").trigger("click");
    await flushPromises();

    expect(itemService.listItems).toHaveBeenCalled();
    expect(wrapper.text()).toContain("Vitamin C 1000mg");
    expect(wrapper.text()).not.toContain("VITC-90");
  });

  it("Archived 預設隱藏（status 冇傳），明確揀 status=archived 先睇得到", async () => {
    const { body } = await mountItemsPage();

    expect(itemService.listSkus).toHaveBeenCalledWith(expect.objectContaining({ status: null }));

    itemService.listSkus.mockClear();
    itemService.listSkus.mockResolvedValue({
      rows: [{ ...SKU_ROWS[0], status: "archived" }],
      rowsNumber: 1
    });

    const select = body.findAll(".q-field").find((f) => f.text().includes("狀態"));
    await select.find(".q-field__native, input").trigger("click");
    await flushPromises();
    const option = body.findAll(".q-item__label").find((el) => el.text() === "已封存");
    await option.trigger("click");
    await flushPromises();

    expect(itemService.listSkus).toHaveBeenLastCalledWith(expect.objectContaining({ status: "archived" }));
  });

  it("搜尋輸入 300ms debounce 之後先觸發重新查詢", async () => {
    const { body } = await mountItemsPage();
    itemService.listSkus.mockClear();

    // 淨用 `input` 事件（唔用 VTU 嘅 setValue()：嗰個會連 `change` 事件一齊
    // 發，Quasar 嘅 QInput 見到 `change` 會即刻 flush 咗個 debounce timer，
    // 令呢個測試完全測唔到 debounce 本身）。
    const searchInput = body.findAll(".q-field input").find((el) => el.attributes("type") !== "hidden");
    searchInput.element.value = "VITC";
    await searchInput.trigger("input");

    expect(itemService.listSkus).not.toHaveBeenCalled();
    await new Promise((resolve) => {
      setTimeout(resolve, 350);
    });
    await flushPromises();

    expect(itemService.listSkus).toHaveBeenLastCalledWith(expect.objectContaining({ filter: "VITC" }));
  });

  it("只有 item.view：睇得到列表，但冇「新增商品」按鈕", async () => {
    const { wrapper } = await mountItemsPage({ permissions: ["item.view"] });

    expect(wrapper.findAll(".q-btn").some((btn) => btn.text().includes("新增商品"))).toBe(false);
  });

  it("有 item.mgmt：顯示「新增商品」按鈕", async () => {
    const { wrapper } = await mountItemsPage();

    expect(wrapper.findAll(".q-btn").some((btn) => btn.text().includes("新增商品"))).toBe(true);
  });

  it("TC-011 page／sort／view／q／status 可從 URL 還原", async () => {
    const { router } = await mountItemsPage({
      initialRoute: "/items?view=item&page=2&sortBy=name&descending=true&q=vitamin&status=inactive"
    });

    expect(itemService.listItems).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 2,
        sortBy: "name",
        descending: true,
        filter: "vitamin",
        status: "inactive"
      })
    );
    expect(router.currentRoute.value.query.view).toBe("item");
  });

  it("揭頁之後 URL query 會反映最新嘅 page／view", async () => {
    const { body, router } = await mountItemsPage({ skuRowsNumber: 45 });

    await body.find('button[aria-label="Next page"]').trigger("click");
    await flushPromises();

    expect(router.currentRoute.value.query.page).toBe("2");
    expect(router.currentRoute.value.query.view).toBe("sku");
  });

  it("從分享網址還原 SKU 清單的每頁筆數與所有適用篩選，並按同樣條件匯出", async () => {
    itemImportService.exportSkus.mockResolvedValue({ blob: new Blob(["SKU\nVITC-90"]) });
    const { wrapper, router } = await mountItemsPage({
      skuRowsNumber: 11,
      initialRoute: "/items?view=sku&page=2&pageSize=10&q=VITC&status=active&categoryId=4&brandId=7&purchasable=true&sellable=false"
    });
    const filters = { status: "active", categoryId: 4, brandId: 7, purchasable: true, sellable: false };

    expect(itemService.listSkus).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...filters, filter: "VITC", page: 2, rowsPerPage: 10 })
    );
    expect(router.currentRoute.value.query).toMatchObject({
      page: "2", pageSize: "10", categoryId: "4", brandId: "7", purchasable: "true", sellable: "false"
    });
    expect(wrapper.text()).toContain("測試品牌");
    await wrapper.findAllComponents(QBtn).find((button) => button.props("label") === "匯出 CSV").trigger("click");
    await flushPromises();
    expect(itemImportService.exportSkus).toHaveBeenCalledWith({ ...filters, q: "VITC" });
  });

  it("商品視圖忽略 SKU 專用旗標，改分類會返回第一頁且保留每頁筆數", async () => {
    const { wrapper, router } = await mountItemsPage({
      itemRowsNumber: 25,
      initialRoute: "/items?view=item&page=2&pageSize=10&brandId=7&sellable=false"
    });
    expect(itemService.listItems).toHaveBeenLastCalledWith(expect.objectContaining({ rowsPerPage: 10, brandId: 7, page: 2 }));
    expect(itemService.listItems.mock.lastCall[0]).not.toHaveProperty("sellable");
    expect(router.currentRoute.value.query).not.toHaveProperty("sellable");

    const category = wrapper.findAllComponents(QSelect).find((field) => field.props("label") === "分類");
    expect(category.props("options")).toContainEqual({ label: "飲品", value: 4 });
    category.vm.$emit("update:modelValue", 4);
    await flushPromises();

    expect(itemService.listItems).toHaveBeenLastCalledWith(expect.objectContaining({
      categoryId: 4, brandId: 7, page: 1, rowsPerPage: 10
    }));
    expect(router.currentRoute.value.query).toMatchObject({ categoryId: "4", page: "1", pageSize: "10" });
  });

  it("每個 Item row 有「查看詳情」連去 ItemDetailPage", async () => {
    const { wrapper } = await mountItemsPage();
    await wrapper.findAll(".q-btn-toggle .q-btn").find((btn) => btn.text() === "商品").trigger("click");
    await flushPromises();

    const link = wrapper.findAll("a").find((a) => a.attributes("href") === "/items/1");
    expect(link).toBeTruthy();
  });

  it("每個 SKU row 有「查看詳情」連去 SkuDetailPage", async () => {
    const { wrapper } = await mountItemsPage();

    const link = wrapper.findAll("a").find((a) => a.attributes("href") === "/items/1/skus/10");
    expect(link).toBeTruthy();
  });

  it("SKU row menu：Active 只顯示「停用」「停產」，唔顯示「啟用」", async () => {
    const { body } = await mountItemsPage();

    await body.find('[aria-label="「VITC-90」的操作"]').trigger("click");
    await flushPromises();

    const menuLabels = body.findAll(".q-item__section").map((el) => el.text());
    expect(menuLabels).toContain("停用");
    expect(menuLabels).toContain("停產");
    expect(menuLabels).not.toContain("啟用");
    expect(menuLabels).not.toContain("從封存恢復");
  });

  it("SKU row menu：停用會帶 promptReason 嘅 reason／version 叫 deactivateSku，並重新整理列表", async () => {
    promptReason.mockResolvedValue("暫停銷售");
    itemService.deactivateSku.mockResolvedValue({ ...SKU_ROWS[0], status: "inactive", version: 2 });
    const { body } = await mountItemsPage();

    await body.find('[aria-label="「VITC-90」的操作"]').trigger("click");
    await flushPromises();
    await body.findAll(".q-item").find((el) => el.text() === "停用").trigger("click");
    await flushPromises();
    expect(itemService.deactivateSku).not.toHaveBeenCalled();
    expect(itemService.previewDeactivation).toHaveBeenCalledWith("sku", [{ id: 10, version: 1 }]);
    await body.findAll("button").find(btn => btn.text() === "已核對，繼續停用").trigger("click");
    await flushPromises();
    expect(itemService.previewDeactivation).toHaveBeenCalledTimes(2);

    expect(itemService.deactivateSku).toHaveBeenCalledWith(10, { reason: "暫停銷售", version: 1 });
    expect(itemService.listSkus).toHaveBeenCalledTimes(2);
  });

  it("只有 item.view：SKU row 冇操作選單", async () => {
    const { body } = await mountItemsPage({ permissions: ["item.view"] });

    expect(body.find('[aria-label="「VITC-90」的操作"]').exists()).toBe(false);
  });

  it("勾選 SKU row：顯示「已選取 N 筆」toolbar；清除選取會清空返", async () => {
    const { body } = await mountItemsPage();

    const checkboxes = body.findAll(".q-checkbox");
    await checkboxes[1].trigger("click");
    await flushPromises();

    expect(body.text()).toContain("已選取 1 筆");

    await body.findAll(".q-btn").find((btn) => btn.text() === "清除選取").trigger("click");
    await flushPromises();
    expect(body.text()).not.toContain("已選取");
  });

  it("批量操作 dialog：所選 SKU 狀態一致（全部 active），顯示 deactivate／discontinue 呢兩個合法操作", async () => {
    const { body } = await mountItemsPage();

    const checkboxes = body.findAll(".q-checkbox");
    await checkboxes[1].trigger("click");
    await flushPromises();
    await body.findAll(".q-btn").find((btn) => btn.text() === "批量狀態操作").trigger("click");
    await flushPromises();

    expect(body.text()).toContain("已選取 1 筆SKU");
    expect(body.text()).not.toContain("狀態不一致");
  });

  it("批量操作 dialog：所選 row 狀態不一致，冇任何操作可以套用，顯示警告，冇確認按鈕", async () => {
    const mixedRows = [
      { ...SKU_ROWS[0], id: 10, status: "active" },
      { ...SKU_ROWS[0], id: 11, skuCode: "VITC-30", status: "archived" }
    ];
    const { body } = await mountItemsPage({ skuRows: mixedRows });

    const checkboxes = body.findAll(".q-checkbox");
    await checkboxes[1].trigger("click");
    await checkboxes[2].trigger("click");
    await flushPromises();
    await body.findAll(".q-btn").find((btn) => btn.text() === "批量狀態操作").trigger("click");
    await flushPromises();

    expect(body.text()).toContain("狀態不一致");
    expect(body.findAll(".q-btn").some((btn) => btn.text() === "確認執行")).toBe(false);
  });

  it("批量操作：確認執行打 bulkChangeStatus() 帶正確 targetType／targets／reason／password，成功後清空選取並重新整理", async () => {
    promptPassword.mockResolvedValue({ reason: "批量停用", password: "hunter2" });
    itemService.bulkChangeStatus.mockResolvedValue({ results: [{ id: 10, status: "ok" }] });
    const { body } = await mountItemsPage();

    const checkboxes = body.findAll(".q-checkbox");
    await checkboxes[1].trigger("click");
    await flushPromises();
    await body.findAll(".q-btn").find((btn) => btn.text() === "批量狀態操作").trigger("click");
    await flushPromises();
    await body.findAll(".q-btn").find((btn) => btn.text() === "確認執行").trigger("click");
    await flushPromises();
    expect(itemService.bulkChangeStatus).not.toHaveBeenCalled();
    expect(itemService.previewDeactivation).toHaveBeenCalledWith("sku", [{ id: 10, version: 1 }]);
    await body.findAll("button").find(btn => btn.text() === "已核對，繼續停用").trigger("click");
    await flushPromises();
    expect(itemService.previewDeactivation).toHaveBeenCalledTimes(2);

    expect(itemService.bulkChangeStatus).toHaveBeenCalledWith({
      targetType: "sku",
      action: "deactivate",
      targets: [{ id: 10, version: 1 }],
      reason: "批量停用",
      password: "hunter2"
    });
    expect(notifySuccess).toHaveBeenCalled();
    expect(body.text()).not.toContain("已選取");
    expect(itemService.listSkus).toHaveBeenCalledTimes(2);
  });

  it("FR-035 B：批量複查期間更改選取，不送出舊批次", async () => {
    promptPassword.mockResolvedValue({ reason: "合成批量停用", password: "synthetic" });
    const { body } = await mountItemsPage();
    const checkbox = body.findAll(".q-checkbox")[1];
    const click = async label => {
      await body.findAll("button").find(btn => btn.text() === label).trigger("click");
      await flushPromises();
    };
    await checkbox.trigger("click");
    await flushPromises();
    await click("批量狀態操作");
    await click("確認執行");
    await checkbox.trigger("click");
    await click("已核對，繼續停用");
    expect(notifyError).toHaveBeenCalledWith("選取或操作已變更，請重新核對");
    expect(itemService.bulkChangeStatus).not.toHaveBeenCalled();
  });

  it("批量操作失敗：error.details.issues 有值就逐筆顯示原因，唔會靜靜哋失敗", async () => {
    promptPassword.mockResolvedValue({ reason: "批量停用", password: "hunter2" });
    const error = Object.assign(new Error("Bulk status change rejected"), {
      details: { issues: [{ id: 10, code: "VERSION_CONFLICT", message: "畫面上的資料已過期，請重新整理後再試" }] }
    });
    itemService.bulkChangeStatus.mockRejectedValue(error);
    const { body } = await mountItemsPage();

    const checkboxes = body.findAll(".q-checkbox");
    await checkboxes[1].trigger("click");
    await flushPromises();
    await body.findAll(".q-btn").find((btn) => btn.text() === "批量狀態操作").trigger("click");
    await flushPromises();
    await body.findAll(".q-btn").find((btn) => btn.text() === "確認執行").trigger("click");
    await flushPromises();
    expect(itemService.bulkChangeStatus).not.toHaveBeenCalled();
    expect(itemService.previewDeactivation).toHaveBeenCalledWith("sku", [{ id: 10, version: 1 }]);
    await body.findAll("button").find(btn => btn.text() === "已核對，繼續停用").trigger("click");
    await flushPromises();
    expect(itemService.previewDeactivation).toHaveBeenCalledTimes(2);

    expect(notifyError).toHaveBeenCalledWith(expect.stringContaining("畫面上的資料已過期，請重新整理後再試"));
  });

  it("只有 item.view：睇唔到 checkbox 選取欄（冇 item.mgmt 就冇批量操作）", async () => {
    const { body } = await mountItemsPage({ permissions: ["item.view"] });

    expect(body.findAll(".q-checkbox").length).toBe(0);
  });
});
