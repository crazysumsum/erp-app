import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { expect, it, vi } from "vitest";

vi.mock("@/services/ap.js", () => ({ default: { listInvoicedReceipts: vi.fn().mockResolvedValue([]) } }));
import ap from "@/services/ap.js";
import Create, { page } from "@/pages/ap/ApInvoiceCreatePage.vue";
import { useSessionStore } from "@/stores/session.js";

it("AP lets finance select partially reversed and confirmed receipts in the same search", async () => {
  const receipts = [[1, "CONFIRMED"], [2, "PARTIALLY_REVERSED"], [3, "REVERSED"]].map(([id, status]) => ({
    id, status, number: `GR-${id}`, supplierId: 1, supplierCode: "S1", supplierName: "供應商", currencyCode: "HKD"
  }));
  const fetchReceipts = vi.fn(async (url) => {
    const statuses = new URL(url).searchParams.getAll("status");
    const items = receipts.filter((receipt) => statuses.includes(receipt.status));
    return Response.json({ success: true, data: { items, total: items.length } });
  });
  const pinia = createPinia();
  setActivePinia(pinia);
  useSessionStore().user = { id: 1, permissions: ["ap.view", "ap.invoice.mgmt", "purchasing.view"], roles: [] };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { ...page, component: Create }, { path: "/ap/invoices", component: { render: () => null } }
  ] });
  await router.push(page.path);
  vi.stubGlobal("fetch", fetchReceipts);
  let wrapper;
  try {
    wrapper = mount(Create, { global: { plugins: [Quasar, router, pinia] } });
    await wrapper.get('form[role="search"]').trigger("submit");
    await flushPromises();
    expect(wrapper.get('[role="checkbox"][aria-label="選擇 GR-1"]').exists()).toBe(true);
    await wrapper.get('[role="checkbox"][aria-label="選擇 GR-2"]').trigger("click");
    expect(wrapper.text()).toContain("已選 1 張收貨");
    expect(wrapper.find('[aria-label="選擇 GR-3"]').exists()).toBe(false);
    const { pathname, searchParams } = new URL(fetchReceipts.mock.calls[0][0]);
    expect(pathname).toBe("/api/v1/goods-receipts");
    expect(searchParams.getAll("status")).toEqual(["CONFIRMED", "PARTIALLY_REVERSED"]);
    expect(searchParams.has("status[]")).toBe(false);
    expect(ap.listInvoicedReceipts).toHaveBeenCalledWith([1, 2], { signal: expect.any(AbortSignal) });
  } finally {
    wrapper?.unmount();
    vi.unstubAllGlobals();
  }
});
