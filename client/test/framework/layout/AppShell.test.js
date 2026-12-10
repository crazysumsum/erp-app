import { nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { QDrawer, Quasar, Screen } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useSessionStore } from "@/stores/session.js";
import AppShell from "@/framework/layout/AppShell.vue";

function fixturePages() {
  return [
    {
      page: {
        name: "orderList",
        path: "/orders",
        title: "訂單管理",
        menu: { group: "system", order: 10, icon: "receipt" }
      },
      component: {}
    }
  ];
}

async function mountAppShell({ pages = fixturePages() } = {}) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/",
        component: AppShell,
        children: [{ path: "orders", name: "orderList", component: { template: "<div class='child'>訂單內容</div>" } }]
      }
    ]
  });
  await router.push("/orders");
  await router.isReady();

  const wrapper = mount(AppShell, {
    props: { pages },
    global: { plugins: [Quasar, router] }
  });

  return { wrapper, router };
}

describe("AppShell", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("渲染子路由嘅元件", async () => {
    vi.stubGlobal("localStorage", { removeItem: vi.fn() });
    onTestFinished(() => vi.unstubAllGlobals());
    const session = useSessionStore();
    session.user = { id: 1, name: "測試用戶" };
    const { wrapper } = await mountAppShell();

    expect(wrapper.find(".child").exists()).toBe(true);

    session.clear();
    await nextTick();
    expect(wrapper.find(".child").exists()).toBe(false);
  });

  it("Sidebar 顯示由 pages prop 算出嚟嘅菜單項目", async () => {
    const { wrapper } = await mountAppShell();

    expect(wrapper.text()).toContain("訂單管理");
  });

  it("窄畫面載入時 drawer 收埋，撳選單按鈕先開", async () => {
    const width = Screen.width;
    Screen.width = 375;
    try {
      const { wrapper } = await mountAppShell();
      const drawer = wrapper.findComponent(QDrawer);

      expect(drawer.props("modelValue")).toBe(false);

      await wrapper.find('button[aria-label="開關側邊欄"]').trigger("click");

      expect(drawer.props("modelValue")).toBe(true);
    } finally {
      Screen.width = width;
    }
  });

  it("撳 Topbar 嘅選單按鈕會切換 drawer 開關", async () => {
    const { wrapper } = await mountAppShell();
    const drawer = wrapper.findComponent(QDrawer);

    expect(drawer.props("modelValue")).toBe(true);

    await wrapper.find('button[aria-label="開關側邊欄"]').trigger("click");

    expect(drawer.props("modelValue")).toBe(false);
  });
});
