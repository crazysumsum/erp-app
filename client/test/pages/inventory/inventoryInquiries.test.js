import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/inventory.js", () => ({
  default: {
    listStockAggregates: vi.fn(), listStocks: vi.fn(), getStock: vi.fn(), getStockSummary: vi.fn(),
    listReservations: vi.fn(), getWarehouse: vi.fn(), exportReservations: vi.fn(),
    listLots: vi.fn(), exportExpiry: vi.fn(), listMovements: vi.fn(), getMovement: vi.fn()
  },
  service: { name: "inventory" }
}));

import inventoryService from "@/services/inventory.js";
import { useSessionStore } from "@/stores/session.js";
import ReferencePicker from "@/framework/ui/ReferencePicker.vue";
import ReservationsPage, { page as reservationDefinition } from "@/pages/inventory/ReservationsPage.vue";
import LotsPage, { page as lotsDefinition } from "@/pages/inventory/LotsPage.vue";
import MovementsPage, { page as movementsDefinition } from "@/pages/inventory/MovementsPage.vue";
import StocksPage, { page as stocksDefinition } from "@/pages/inventory/StocksPage.vue";

const SUMMARY = {
  sku: { skuId: 3, code: "SKU-3", name: "Widget" }, baseUom: { uomId: 5, uomCode: "EA" },
  totalOnHand: 30, availableOnHand: 20, eligibleOnHand: 8, reserved: 12, atp: 0,
  uncoveredReserved: 4, quarantined: 6, damaged: 4, inTransit: 0
};
const BUCKET = {
  balanceId: 12, warehouse: { warehouseId: 1, code: "WH-A", name: "Main" },
  bin: { binId: 2, code: "A-01", name: "Primary" }, sku: SUMMARY.sku,
  lot: { lotId: 4, number: "LOT-4", expiryDate: "2026-09-27", manufactureDate: "2026-01-01" },
  stockStatus: "AVAILABLE", isExpired: true, onHand: 10, allocated: 3, bucketFree: 7,
  baseUom: SUMMARY.baseUom, version: 6
};
const LOT = {
  lotId: 4, sku: SUMMARY.sku, lotNumber: "LOT-4", expiryDate: "2026-09-27",
  manufactureDate: "2026-01-01", firstReceiptDate: "2026-02-01", isExpired: true,
  remainingLifeDays: -1, totalOnHand: 10, availableOnHand: 7, quarantined: 2, damaged: 1,
  baseUom: SUMMARY.baseUom
};
const MOVEMENT = {
  movementId: 21, groupId: "group-1", movementType: "RECEIPT", locationKind: "BIN",
  warehouse: { warehouseId: 1, code: "WH-A" }, bin: { binId: 2, code: "A-01" },
  sku: SUMMARY.sku, lot: { lotId: 4, number: "LOT-4", expiryDate: "2026-09-27" },
  stockStatus: "AVAILABLE", direction: "IN", quantity: 8, balanceBefore: 2, balanceAfter: 10,
  balanceVersionAfter: 5, postedAt: 1_700_000_000_000, postedBy: { userId: 7, label: "Sam" },
  operationId: 31,
  source: { module: "RECEIVING", documentType: "GOODS_RECEIPT", documentId: "GR-42", lineId: "1", eventId: "posted-1" }
};

async function mountPage(component, definition, query = "") {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: stocksDefinition.path, component: StocksPage, meta: { title: stocksDefinition.title } },
      { path: reservationDefinition.path, component: ReservationsPage, meta: { title: reservationDefinition.title } },
      { path: lotsDefinition.path, component: LotsPage, meta: { title: lotsDefinition.title } },
      { path: movementsDefinition.path, component: MovementsPage, meta: { title: movementsDefinition.title } }
    ]
  });
  await router.push(`${definition.path}${query}`);
  await router.isReady();
  const wrapper = mount(component, { global: { plugins: [Quasar, router, createPinia()] }, attachTo: document.body });
  await flushPromises();
  return { wrapper, router, body: new DOMWrapper(document.body) };
}

describe("TASK-017 Stock / Lot / Movement UI", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.clearAllMocks();
    inventoryService.listStockAggregates.mockResolvedValue({ rows: [SUMMARY], rowsNumber: 1 });
    inventoryService.listStocks.mockResolvedValue({ rows: [BUCKET], rowsNumber: 1 });
    inventoryService.getStockSummary.mockResolvedValue(SUMMARY);
    inventoryService.listLots.mockResolvedValue({ rows: [LOT], rowsNumber: 1 });
    inventoryService.listMovements.mockResolvedValue({ rows: [MOVEMENT], rowsNumber: 1 });
    inventoryService.getMovement.mockResolvedValue({
      movement: MOVEMENT, groupLegs: [MOVEMENT, { ...MOVEMENT, movementId: 22, direction: "OUT" }],
      reversal: { reversalOfMovementId: null, reversedByMovementId: 25 }
    });
  });

  it("registers all inquiry pages under inventory.view", () => {
    for (const definition of [stocksDefinition, lotsDefinition, movementsDefinition]) {
      expect(definition.requires).toEqual({ permissions: ["inventory.view"] });
      expect(definition.menu.group).toBe("inventory");
    }
  });

  it("restores Stock URL filters and drills from a complete SKU aggregate into buckets", async () => {
    inventoryService.listStockAggregates.mockResolvedValue({
      rows: [SUMMARY, {
        ...SUMMARY, sku: { skuId: 7, code: "SKU-7", name: "Case" },
        baseUom: { uomId: 9, uomCode: "BOX" }, totalOnHand: 8
      }],
      rowsNumber: 2
    });
    const { wrapper, body } = await mountPage(
      StocksPage,
      stocksDefinition,
      "?page=2&sortBy=totalOnHand&descending=true&q=SKU-3&warehouseId=1&availability=ZERO_ATP"
    );
    expect(inventoryService.listStockAggregates).toHaveBeenCalledWith(expect.objectContaining({
      page: 2, sortBy: "totalOnHand", descending: true, filter: "SKU-3", warehouseId: 1,
      availability: "ZERO_ATP", signal: expect.any(AbortSignal)
    }));
    expect(wrapper.text()).toContain("未覆蓋 4");
    const skuRow = code => wrapper.findAll("tbody tr").find(row => row.find("td").text() === code);
    const ea = skuRow("SKU-3").findAll("td");
    expect([...ea.slice(2, 5), ...ea.slice(6, 9)].map(cell => cell.text())).toEqual([
      "30 EA", "20 EA", "12 EA", "6 EA", "4 EA", "0 EA"
    ]);
    expect(ea[5].findAll('span:not([aria-hidden="true"])').map(cell => cell.text())).toEqual(["0 EA", "（未覆蓋 4 EA）"]);
    expect(skuRow("SKU-7").findAll("td")[2].text()).toBe("8 BOX");

    await body.find('button[aria-label="查看 SKU-3 庫存明細"]').trigger("click");
    await flushPromises();
    expect(inventoryService.listStocks).toHaveBeenCalledWith(expect.objectContaining({ skuId: 3, warehouseId: 1 }));
    expect(wrapper.text()).toContain("SKU-3 Widget 的庫存明細");
    expect(wrapper.text()).toContain("已過期 2026-09-27");
    const summaryCards = wrapper.get('[aria-label="SKU 數量摘要"]').findAll(".text-h6");
    expect(summaryCards.map(card => card.text())).toEqual(["30 EA", "20 EA", "12 EA", "0 EA", "6 EA", "4 EA", "0 EA"]);
    const bucket = wrapper.findAll("tbody tr").find(row => row.text().includes("LOT-4"));
    expect(bucket.findAll("td").map(cell => cell.text()).filter(value => value.endsWith(" EA"))).toEqual(["10 EA", "3 EA", "7 EA"]);

    inventoryService.getStock.mockResolvedValueOnce({ ...BUCKET, recentMovements: [MOVEMENT] });
    const recent = bucket.get('button[aria-label="查看 A-01 LOT-4 可用庫存近期異動"]');
    recent.element.focus();
    await recent.trigger("click");
    await flushPromises();
    expect(inventoryService.getStock).toHaveBeenCalledWith(12, { signal: expect.any(AbortSignal) });
    const panel = wrapper.get('section[aria-labelledby="recent-movements-heading"]');
    expect(panel.text()).toContain("RECEIVING / GOODS_RECEIPT / GR-42");
    expect(panel.get('a[href="/inventory/movements?movementId=21"]').text()).toContain("異動 21");
    expect(document.activeElement).toBe(panel.get("h3").element);
    await panel.get('button[aria-label="關閉近期異動"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('section[aria-labelledby="recent-movements-heading"]').exists()).toBe(false);
    expect(document.activeElement).toBe(recent.element);
  });

  it("UAT-110 restores keyboard focus to the SKU that opened Stock details", async () => {
    const { wrapper, body } = await mountPage(StocksPage, stocksDefinition);
    try {
      const opener = body.get('button[aria-label="查看 SKU-3 庫存明細"]');
      opener.element.focus();
      await opener.trigger("click");
      await flushPromises();
      const close = body.findAll("button").find(button => button.text().includes("關閉明細"));
      close.element.focus();
      await close.trigger("click");
      await flushPromises();
      expect(wrapper.find("#bucket-heading").exists()).toBe(false);
      expect(document.activeElement).toBe(opener.element);
    } finally { wrapper.unmount(); }
  });

  it("aborts a stale Stock aggregate request when filters change", async () => {
    let finishFirst;
    const signals = [];
    inventoryService.listStockAggregates
      .mockImplementationOnce(({ signal }) => {
        signals.push(signal);
        return new Promise((resolve) => { finishFirst = resolve; });
      })
      .mockImplementation(({ signal }) => {
        signals.push(signal);
        return Promise.resolve({ rows: [SUMMARY], rowsNumber: 1 });
      });
    const { wrapper } = await mountPage(StocksPage, stocksDefinition);
    wrapper.findAllComponents(ReferencePicker).find((picker) => picker.props("label") === "倉庫")
      .vm.$emit("update:modelValue", { id: 1, code: "WH-A", name: "Main" });
    await flushPromises();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    finishFirst({ rows: [], rowsNumber: 0 });
  });

  it("shows Lot expiry state with icon text and keeps distinct quantities", async () => {
    const { wrapper } = await mountPage(LotsPage, lotsDefinition, "?expiryState=EXPIRED&warehouseId=1&page=2");
    expect(inventoryService.listLots).toHaveBeenCalledWith(expect.objectContaining({
      page: 2, expiryState: "EXPIRED", warehouseId: 1, signal: expect.any(AbortSignal)
    }));
    expect(wrapper.text()).toContain("已過期（-1 日）");
    for (const label of ["在庫數量", "可用", "隔離數量", "損壞"]) {
      expect(wrapper.text()).toContain(label);
    }
  });

  async function openReservations() {
    inventoryService.listReservations.mockResolvedValue({ rows: [], rowsNumber: 0 });
    const { wrapper } = await mountPage(ReservationsPage, reservationDefinition,
      "?warehouseId=2&createdFrom=2026-12-01&createdTo=2026-12-01&uncovered=true&q=SKU&page=2&sortBy=skuCode&descending=false");
    useSessionStore(wrapper.vm.$pinia).user = { id: 1, roles: [], permissions: ["inventory.view"] };
    await flushPromises();
    return { wrapper, button: () => wrapper.findAll("button").find(b => b.text().includes("匯出預留 CSV")) };
  }

  it("FR-REPORT-006 exports the applied reservation search, warehouse, day boundaries and uncovered filter", async () => {
    const { wrapper, button } = await openReservations();
    try {
      inventoryService.exportReservations.mockRejectedValueOnce(new Error("下載失敗"));
      await button().trigger("click"); await flushPromises();
      const shared = { status: "ACTIVE,PARTIALLY_CONSUMED", warehouseId: 2, uncovered: true, sortBy: "skuCode",
        descending: false, createdFrom: Date.parse("2026-12-01T00:00:00+08:00"), createdTo: Date.parse("2026-12-01T23:59:59.999+08:00") };
      expect(inventoryService.listReservations).toHaveBeenCalledWith(expect.objectContaining({ ...shared, page: 2, filter: "SKU" }));
      expect(inventoryService.exportReservations).toHaveBeenCalledExactlyOnceWith({ ...shared, q: "SKU", signal: expect.any(AbortSignal) });
    } finally { wrapper.unmount(); }
  });

  it("FR-REPORT-006 hides download while typing and rejects stale and failed reservation lists", async () => {
    const { wrapper, button } = await openReservations();
    try {
      expect(button()).toBeDefined();
      const search = wrapper.get('input[aria-label="搜尋 SKU 或來源識別"]');
      search.element.value = "changed";
      await search.trigger("input");
      expect(button()).toBeUndefined();
      search.element.value = "SKU";
      await search.trigger("input");
      const old = Promise.withResolvers();
      inventoryService.listReservations.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("查詢失敗"));
      const from = wrapper.findAll('input[type="date"]')[0];
      await from.setValue("2026-11-01"); await flushPromises();
      expect(button()).toBeUndefined();
      await from.setValue("2026-11-02"); await flushPromises();
      old.resolve({ rows: [], rowsNumber: 0 }); await flushPromises();
      expect(wrapper.text()).toContain("查詢失敗");
      expect(button()).toBeUndefined();
    } finally { wrapper.unmount(); }
  });

  async function openExpiry(query) {
    const { wrapper } = await mountPage(LotsPage, lotsDefinition, query);
    const session = useSessionStore(wrapper.vm.$pinia);
    session.user = { id: 1, roles: [], permissions: ["inventory.view"] };
    await flushPromises();
    const download = () => wrapper.findAll("button").find(b => b.text().includes("匯出效期 CSV"));
    return { wrapper, session, download };
  }

  it("offers expiry export only for expired and within-days views with valid identifiers", async () => {
    for (const query of ["", "?expiryState=UNEXPIRED", "?expiryState=EXPIRED&skuId=bad", "?expiryState=EXPIRED&warehouseId=-1"]) {
      const { wrapper, download } = await openExpiry(query);
      expect(download()).toBeUndefined();
      wrapper.unmount();
    }
    const { wrapper, download } = await openExpiry("?expiryState=EXPIRED");
    expect(download()).toBeDefined();
    expect(inventoryService.exportExpiry).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("exports the expired list filters and sort without a page, cost or unrelated URL fields", async () => {
    const { wrapper, download } = await openExpiry("?expiryState=EXPIRED&skuId=3&warehouseId=1&lot=LOT-4&status=DAMAGED" +
      "&expiryFrom=2026-01-01&expiryTo=2026-09-30&page=2&sortBy=expiryDate&descending=true&withinDays=99&cost=1");
    inventoryService.exportExpiry.mockRejectedValueOnce(new Error("暫時無法下載"));
    await download().trigger("click");
    await flushPromises();
    expect(inventoryService.exportExpiry).toHaveBeenCalledExactlyOnceWith({
      expiryState: "EXPIRED", skuId: 3, warehouseId: 1, lot: "LOT-4", status: "DAMAGED",
      expiryFrom: "2026-01-01", expiryTo: "2026-09-30", sortBy: "expiryDate", descending: true,
      signal: expect.any(AbortSignal)
    });
    expect(wrapper.get('[role="alert"]').text()).toBe("暫時無法下載");
    wrapper.unmount();
  });

  it("preserves a zero-day expiry window and blocks invalid day counts instead of exporting a fallback", async () => {
    const { wrapper, download } = await openExpiry("?expiryState=WITHIN_DAYS&withinDays=0");
    inventoryService.exportExpiry.mockRejectedValueOnce(new Error("未能下載"));
    await download().trigger("click");
    await flushPromises();
    expect(inventoryService.exportExpiry).toHaveBeenCalledWith(expect.objectContaining({ expiryState: "WITHIN_DAYS", withinDays: 0 }));
    const input = wrapper.get('input[aria-label="到期日數"]');
    for (const invalid of ["", "-1", "36501", "1.5", "abc"]) {
      await input.setValue(invalid);
      await flushPromises();
      expect(download()).toBeUndefined();
    }
    await input.setValue("30");
    await flushPromises();
    expect(download()).toBeDefined();
    expect(wrapper.text()).not.toContain("未能下載");
    wrapper.unmount();
  });

  it("withholds expiry download for a pending label edit, failed listing and stale response", async () => {
    let finish;
    inventoryService.listLots.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { wrapper, download } = await openExpiry("?expiryState=EXPIRED");
    expect(download()).toBeUndefined();
    inventoryService.listLots.mockRejectedValueOnce(new Error("查詢失敗"));
    await wrapper.get('input[aria-label="SKU ID"]').setValue("3");
    await flushPromises();
    finish({ rows: [LOT], rowsNumber: 1 });
    await flushPromises();
    expect(download()).toBeUndefined();
    await wrapper.get('input[aria-label="SKU ID"]').setValue("4");
    await flushPromises();
    expect(download()).toBeDefined();
    const lotInput = wrapper.get('input[aria-label="批號"]');
    lotInput.element.value = "new";
    await lotInput.trigger("input");
    expect(download()).toBeUndefined();
    await lotInput.trigger("change");
    await flushPromises();
    expect(inventoryService.listLots).toHaveBeenLastCalledWith(expect.objectContaining({ lot: "new" }));
    expect(download()).toBeDefined();
    wrapper.unmount();
  });

  it("cancels the in-flight expiry CSV on loss of view and never saves a late blob", async () => {
    let finish;
    inventoryService.exportExpiry.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { wrapper, session, download } = await openExpiry("?expiryState=WITHIN_DAYS");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      await download().trigger("click");
      const { signal, withinDays } = inventoryService.exportExpiry.mock.calls[0][0];
      expect(withinDays).toBe(30);
      expect(signal.aborted).toBe(false);
      session.user = { id: 1, roles: [], permissions: [] };
      await flushPromises();
      expect(signal.aborted).toBe(true);
      expect(download()).toBeUndefined();
      finish({ blob: new Blob(["late"]), fileName: "inventory-expiry.csv" });
      await flushPromises();
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      wrapper.unmount();
    }
  });

  it("opens Movement source, group legs and reversal links from restorable URL state", async () => {
    const { wrapper, body, router } = await mountPage(MovementsPage, movementsDefinition, "?sourceModule=RECEIVING&page=2");
    expect(inventoryService.listMovements).toHaveBeenCalledWith(expect.objectContaining({
      page: 2, sourceModule: "RECEIVING", signal: expect.any(AbortSignal)
    }));
    await body.find('button[aria-label="查看異動 21"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("RECEIVING / GOODS_RECEIPT / GR-42 / 行 1 / 事件 posted-1");
    expect(wrapper.text()).toContain("同組異動明細");
    expect(wrapper.text()).toContain("沖銷異動 25");
    expect(router.currentRoute.value.query.movementId).toBe("21");
    const stockLink = () => wrapper.get('a[href^="/inventory/stocks?"]').attributes("href");
    const linkQuery = href => Object.fromEntries(new URL(href, "https://example.test").searchParams);
    expect(linkQuery(stockLink())).toEqual({
      skuId: "3", warehouseId: "1", binId: "2", lot: "LOT-4", status: "AVAILABLE"
    });
    expect(linkQuery(wrapper.get('a[href^="/inventory/lots?"]').attributes("href"))).toEqual({
      skuId: "3", warehouseId: "1", lot: "LOT-4"
    });

    const transit = { ...MOVEMENT, movementId: 22, locationKind: "IN_TRANSIT", bin: null, lot: null };
    inventoryService.getMovement.mockResolvedValueOnce({
      movement: transit, groupLegs: [transit], reversal: { reversalOfMovementId: null, reversedByMovementId: null }
    });
    await body.get('button[aria-label="查看同組異動 22"]').trigger("click");
    await flushPromises();
    expect(linkQuery(stockLink())).toEqual({ skuId: "3", warehouseId: "1" });
    expect(wrapper.find('a[href^="/inventory/lots?"]').exists()).toBe(false);
  });
});
