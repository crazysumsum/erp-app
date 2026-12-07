import { flushPromises, mount } from "@vue/test-utils";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { expect, it, vi } from "vitest";
import { createAuthGuard } from "@/framework/auth/routeGuard.js";
import SkuMarginPage, { page } from "@/pages/sales/SkuMarginPage.vue";
import skuMargin from "@/services/skuMargin.js";

vi.mock("@/services/skuMargin.js", () => ({ default: { read: vi.fn(), download: vi.fn() } }));

it("requires both permissions to show SKU margin and enables CSV for the applied report", async () => {
  const session = { isAuthenticated: true, permissions: ["ar.view"] };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { name: page.name, path: page.path, component: SkuMarginPage, meta: { requires: page.requires } },
      { name: "forbidden", path: "/403", component: { template: "<p>禁止存取</p>" } }
    ]
  });
  router.beforeEach(createAuthGuard(session));
  await router.push(page.path);
  const wrapper = mount(RouterView, { global: { plugins: [router, Quasar], stubs: { PageHeader: true } } });
  try {
    expect(router.currentRoute.value.name).toBe("forbidden");
    expect(wrapper.findComponent(SkuMarginPage).exists()).toBe(false);
    expect(skuMargin.read).not.toHaveBeenCalled();

    session.permissions.push("inventory.view");
    await router.push(page.path);
    await flushPromises();
    expect(wrapper.findComponent(SkuMarginPage).exists()).toBe(true);
    const csv = () => wrapper.findAll("button").find(button => button.text() === "匯出 CSV");
    expect(csv().element.disabled).toBe(true);

    const query = { dateFrom: "2026-11-01", dateTo: "2026-11-30", skuCode: "SKU-A" };
    skuMargin.read.mockResolvedValue({ rows: [], costStartDate: null });
    await router.push({ name: page.name, query });
    await flushPromises();
    expect(wrapper.text()).toContain("所選期間沒有符合條件的發票、貸項或成本異動");
    expect(csv().element.disabled).toBe(false);
    skuMargin.download.mockRejectedValue(new Error("測試匯出失敗"));
    await csv().trigger("click");
    await flushPromises();
    expect(skuMargin.download).toHaveBeenCalledWith(query, expect.any(AbortSignal));
    expect(wrapper.get('[role="alert"]').text()).toContain("測試匯出失敗");
  } finally {
    wrapper.unmount();
  }
});
