import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import FulfillmentsPage, { page as fulfillmentsPage } from "@/pages/fulfillment/FulfillmentsPage.vue";
import ShipmentsPage, { page as shipmentsPage } from "@/pages/fulfillment/ShipmentsPage.vue";
import fulfillment from "@/services/fulfillment.js";
import shipment from "@/services/shipment.js";
import { searchWarehouseReferences } from "@/services/referenceLookups.js";
import { useSessionStore } from "@/stores/session.js";

vi.mock("@/services/fulfillment.js", async original => ({
  ...await original(),
  default: { listFulfillments: vi.fn() }
}));
vi.mock("@/services/shipment.js", async original => ({
  ...await original(),
  default: { listShipments: vi.fn() }
}));
vi.mock("@/services/referenceLookups.js", () => ({
  searchCustomerReferences: vi.fn(),
  searchWarehouseReferences: vi.fn()
}));

const warehouse = { id: 23, code: "WH-X10", name: "九龍貨倉" };
let wrapper;

beforeEach(() => {
  vi.resetAllMocks();
  const emptyList = { items: [], total: 0, page: 1, pageSize: 20, hasMore: false, nextCursor: null };
  fulfillment.listFulfillments.mockResolvedValue(emptyList);
  shipment.listShipments.mockResolvedValue(emptyList);
  searchWarehouseReferences.mockImplementation(async query => (
    [warehouse.code, warehouse.name].includes(query) ? [warehouse] : []
  ));
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
});

async function checkWarehouseFilter(component, path, list) {
  const pinia = createPinia();
  useSessionStore(pinia).user = { id: 1, roles: [], permissions: ["fulfillment.view"] };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ["/fulfillments", "/shipments", "/fulfillment/queue"].map(page => ({ path: page, component }))
  });
  await router.push({ path, query: { salesOrderId: "7" } });
  wrapper = mount(component, { global: { plugins: [pinia, Quasar, router] }, attachTo: document.body });
  await flushPromises();

  const input = wrapper.get('input[aria-label="倉庫代碼、名稱或 ID"]');
  const selectButton = label => wrapper.findAll("button").find(button => button.text() === label);
  const body = new DOMWrapper(document.body);
  for (const query of [warehouse.code, warehouse.name]) {
    input.element.focus();
    await input.setValue(query);
    await vi.waitFor(() => expect(body.findAll('[role="option"]').some(
      option => option.text() === "WH-X10 — 九龍貨倉"
    )).toBe(true));
    expect(searchWarehouseReferences).toHaveBeenLastCalledWith(query, expect.any(AbortSignal));
    await body.findAll('[role="option"]').find(option => option.text() === "WH-X10 — 九龍貨倉").trigger("click");
    expect(router.currentRoute.value.query.warehouseId).toBeUndefined();
    await selectButton("搜尋").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query.warehouseId).toBe("23");
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ warehouseId: 23, salesOrderId: 7 }));
    await selectButton("清除篩選").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query.warehouseId).toBeUndefined();
    expect(list.mock.lastCall[0]).not.toHaveProperty("warehouseId");
    await router.replace({ query: { salesOrderId: "7" } });
    await flushPromises();
  }

  await input.setValue("456");
  await input.trigger("keydown", { key: "Enter", keyCode: 13 });
  await selectButton("搜尋").trigger("click");
  await flushPromises();
  expect(router.currentRoute.value.query.warehouseId).toBe("456");
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ warehouseId: 456, salesOrderId: 7 }));
  await selectButton("清除篩選").trigger("click");
  await flushPromises();
  expect(router.currentRoute.value.query.warehouseId).toBeUndefined();
  expect(list.mock.lastCall[0]).not.toHaveProperty("warehouseId");
}

it("filters the Fulfillment list by warehouse name, code or exact entered ID and clears it", async () => {
  await checkWarehouseFilter(FulfillmentsPage, fulfillmentsPage.path, fulfillment.listFulfillments);
});

it("filters the Shipment list by warehouse name, code or exact entered ID and clears it", async () => {
  await checkWarehouseFilter(ShipmentsPage, shipmentsPage.path, shipment.listShipments);
});
