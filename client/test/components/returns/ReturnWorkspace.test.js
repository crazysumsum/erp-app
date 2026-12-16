import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { Quasar } from "quasar";
import { afterEach, expect, it, vi } from "vitest";
import ReturnWorkspace from "@/components/returns/ReturnWorkspace.vue";
import returns from "@/services/returns.js";

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

async function openDetail(kind) {
  vi.spyOn(returns, "detail").mockResolvedValue({
    id: "42", status: "CANCELLED", allowedActions: [],
    lines: [
      { id: "9071", lineNo: 1, sourceDetailId: "580", skuCode: "SKU-A", baseQuantity: "3" },
      { id: "9016", lineNo: 2, sourceDetailId: "581", skuCode: "SKU-B", baseQuantity: "7" }
    ]
  });
  const wrapper = mount(ReturnWorkspace, {
    props: { kind, id: "42" },
    global: { plugins: [Quasar, createPinia()], stubs: { PageHeader: true, RouterLink: true } }
  });
  await flushPromises();
  return wrapper.get('[aria-label="退貨明細"]');
}

it("shows the actual supplier return line ID beside each SKU on a cancelled return", async () => {
  const table = await openDetail("supplier");
  expect(table.get("thead th").text()).toBe("退貨行 ID");
  expect(table.findAll("tbody tr").map(row => [row.get("td").text(), row.get("th").text()]))
    .toEqual([["9071", "SKU-A"], ["9016", "SKU-B"]]);
});

it("keeps supplier return line IDs out of customer return details", async () => {
  const table = await openDetail("customer");
  expect(table.get("thead th").text()).toBe("SKU");
  expect(table.text()).not.toContain("退貨行 ID");
  expect(table.text()).not.toContain("9071");
});
