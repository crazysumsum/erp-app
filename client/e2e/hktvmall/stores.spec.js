import process from "node:process";
import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { ADMIN, scratchDatabase, runRunner } from "../../../server/test/integration/supplierScratchDatabase.js";
import { createSupplierHarness, PASSWORD } from "../../../server/test/integration/supplierHttpHarness.js";
import { fakeMall, seedSettings } from "../../../server/test/hktvmall/fixture.js";

import { orderWorker, orderDetail, pageReply, detailReply } from "../../../server/test/hktvmall/orderFixture.js";

test("store settings require permission and persist without exposing credentials", async ({ page }) => {
  const port = Number(process.env.HKTVMALL_TEST_CLIENT_PORT ?? 24761);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Set HKTVMALL_TEST_CLIENT_PORT to an unused loopback port");
  const mall = await fakeMall();
  const origin = "http://127.0.0.1:" + port;
  Object.assign(process.env, mall.env, { CLIENT_URL: origin });
  let cleanup, h, vite, worker;
  try {
    const { name, connection: db } = await scratchDatabase({
      after: (fn) => {
        cleanup = fn;
      }
    });
    await runRunner(name);
    const settings = await seedSettings(db);
    worker = await orderWorker(name, db);
    h = createSupplierHarness("mallui", { database: { database: name, ...ADMIN } });
    await h.start();
    const admin = await h.makeUser("editor", [
      "hktvmall.view",
      "hktvmall.settings",
      "hktvmall.operation",
      "hktvmall.log.view"
    ]);
    const viewer = await h.makeUser("viewer", ["hktvmall.view"]);
    process.env.VITE_API_BASE_URL = h.url;
    vite = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      logLevel: "error",
      server: { host: "127.0.0.1", port, strictPort: true }
    });
    await vite.listen();
    const issues = [],
      pending = [];
    page.on("console", (m) => {
      if (m.location().url === h.url + "/api/v1/user/login" && m.text().includes("403")) return;
      if (["error", "warning"].includes(m.type())) issues.push(m.text());
    });
    page.on("pageerror", (e) => issues.push(e.message));
    page.on("response", (r) => {
      if (r.status() === 403 && r.url() === h.url + "/api/v1/user/login") pending.push(r.status());
      else if (r.status() >= 400) issues.push([r.status(), new URL(r.url()).pathname]);
    });
    page.on("requestfailed", (r) => {
      if (r.failure()?.errorText !== "net::ERR_ABORTED") issues.push(r.url());
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const field = (name) => page.getByLabel(name, { exact: true });
    async function login(user) {
      const signIn = async () => {
        await field("帳號").fill(user.username);
        await field("密碼").fill(PASSWORD);
        await button("登入").click();
      };
      await page.goto(origin + "/login");
      await signIn();
      await page.waitForURL("**/device/pending");
      await db.execute("UPDATE user_devices SET status='approved' WHERE user_id=? AND status='pending'", [user.userId]);
      await button("返回登入").click();
      await signIn();
      await page.waitForURL((u) => u.pathname === "/");
      await page.goto(origin + "/system/hktvmall");
      await expect(page.getByRole("heading", { name: "HKTVmall 店舖" })).toBeVisible();
    }
    async function confirm(name) {
      await button(name).click();
      await field("你的密碼").fill(PASSWORD);
      await button("確認").click();
    }
    await login(admin);
    await expect(page.getByText("尚未新增店舖")).toBeVisible();
    await expect(page.getByText(/自動取單及自動取運單未開啟/)).toBeVisible();
    await button("新增店舖").click();
    await button("儲存").click();
    await expect(page.getByText("請輸入店舖代碼")).toBeVisible();
    await field("店舖代碼").fill("H8888881");
    await field("店舖名稱").fill("Test Shop");
    for (const [label, value] of [
      ["ERP 客戶", "Mall Customer"],
      ["出貨倉", "Mall Warehouse"],
      ["末級分類", "Mall Category"],
      ["基本單位", "Mall Piece"]
    ]) {
      await page.getByRole("combobox", { name: label, exact: true }).click();
      await page.getByRole("option").filter({ hasText: value }).click();
    }
    await expect(page.getByText("客戶沒有預設付款條款", { exact: false })).toBeVisible();
    await field("UUID").fill(mall.secret.uuid);
    await field("RSA 私鑰").fill(mall.secret.privateKey);
    await confirm("儲存");
    await expect(button("編輯")).toBeVisible();
    await confirm("測試連線");
    await expect(page.getByText("店舖連線成功")).toBeVisible();
    await confirm("啟用");
    await expect(button("停用")).toBeVisible();
    await button("編輯").click();
    await expect(field("UUID")).toHaveValue("");
    await expect(field("RSA 私鑰")).toHaveValue("");
    await field("店舖名稱").fill("Shop Two");
    await confirm("儲存");
    await expect(page.getByText("Shop Two", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Shop Two", { exact: true })).toBeVisible();
    const viewOrders = () => page.getByRole("link", { name: "查看訂單", exact: true }).click();
    await viewOrders();
    await expect(page.getByText("沒有訂單", { exact: true })).toBeVisible();
    await expect(page.getByText(/自動取單及自動取運單未開啟/)).toBeVisible();
    await field("開始時間").fill("2026-11-01T00:00");
    await field("結束時間").fill("2026-11-13T00:00");
    await expect(button("手動取單")).toBeDisabled();
    await expect(page.getByText("一次最多可取七日訂單")).toBeVisible();
    await field("開始時間").fill("2026-11-12T00:00");
    const number = "H261112000007-H8888881";
    mall.responses.push(pageReply([number]), detailReply([orderDetail(number)]));
    await db.execute(
      "INSERT INTO customer_credit_profiles (customer_id,credit_status,last_change_reason,created_at,updated_at) VALUES (?,'on_hold','Synthetic',1,1)",
      [settings.customerId]
    );
    await button("手動取單").click();
    await button("確認").click();
    await expect(page.getByText(/排隊中/)).toBeVisible();
    await worker.pull();
    await button("重新載入").click();
    await expect(page.getByText(/CUSTOMER_CREDIT_ON_HOLD/)).toBeVisible();
    await page.getByRole("switch", { name: "只看待處理" }).click();
    await button("原始資料").click();
    await expect(page.getByText(/H8888881_S_SYNTH/)).toBeVisible();
    await button("關閉").click();
    await button("整間店舖重試").click();
    await expect(page.getByText(/包括其他頁面/)).toBeVisible();
    await button("確認").click();
    await expect(page.getByText(/排隊中/)).toBeVisible();
    await worker.pull();
    await button("重新載入").click();
    await expect(button("重試建單")).toBeEnabled();
    await db.execute("UPDATE customer_credit_profiles SET credit_status='normal' WHERE customer_id=?", [
      settings.customerId
    ]);
    await button("重試建單").click();
    await button("確認").click();
    await expect(page.getByText(/排隊中/)).toBeVisible();
    await worker.pull();
    await worker.sales();
    await worker.pull();
    await button("重新載入").click();
    await expect(page.getByText("沒有待處理訂單")).toBeVisible();
    await page.reload();
    await expect(page.getByText("已建單", { exact: true })).toBeVisible();
    await expect(page.getByText("merchant-delivery", { exact: false })).toBeVisible();
    await field("開始時間").fill("2026-11-12T00:00");
    await field("結束時間").fill("2026-11-13T00:00");
    const label = (text) => ({
      body: {
        code: "success",
        data: "<p>" + text + "</p><script>parent.document.title='leaked'</script><img src='/should-never-request'>"
      }
    });
    const requestBills = async (name, trackingId, text) => {
      mall.responses.push(detailReply([orderDetail(number, { trackingId })]), label(text));
      await button(name).click();
      await button("確認").click();
      await expect(page.getByText(/排隊中/)).toBeVisible();
      await worker.pull();
      await button("重新載入").click();
    };
    await requestBills("手動取運單", "S1", "Synthetic single");
    await button("查看運單").click();
    const frame = page.frameLocator('iframe[title="HKTVmall 運單"]');
    await expect(frame.getByText("Synthetic single")).toBeVisible();
    await expect(frame.locator("script,img[src]")).toHaveCount(0);
    await button("關閉").click();
    await requestBills("生成運單", "P2", "Synthetic batch");
    await expect(page.getByText("運單已過時", { exact: true })).toBeVisible();
    await button("查看文件").click();
    await expect(page.getByRole("dialog").getByText(number, { exact: true })).toBeVisible();
    await button("開啟").click();
    await expect(frame.getByText("Synthetic batch")).toBeVisible();
    await page.locator('iframe[title="HKTVmall 運單"]').evaluate((frame) => {
      frame.contentWindow.addEventListener("beforeprint", () => (frame.dataset.printed = "yes"));
    });
    await button("列印").click();
    await expect(page.locator('iframe[title="HKTVmall 運單"]')).toHaveAttribute("data-printed", "yes");
    await page.reload();
    await button("列印紀錄").click();
    await button("開啟").click();
    await expect(frame.getByText("Synthetic batch")).toBeVisible();
    await page.reload();
    await expect(page.getByText("運單已過時", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "店舖設定", exact: true }).click();
    await button("介面日誌").click();
    await page.getByRole("button", { name: "查看", exact: true }).first().click();
    await expect(page.getByText(/已遮蔽/)).toBeVisible();
    await page.context().clearCookies();
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await login(viewer);
    await expect(page.getByText("Shop Two", { exact: true })).toBeVisible();
    for (const name of ["新增店舖", "編輯", "介面日誌", "操作紀錄", "停用"]) await expect(button(name)).toHaveCount(0);
    await viewOrders();
    await expect(page.getByText("已建單", { exact: true })).toBeVisible();
    for (const name of [
      "手動取單",
      "重試建單",
      "整間店舖重試",
      "原始資料",
      "生成運單",
      "手動取運單",
      "列印紀錄",
      "查看運單"
    ])
      await expect(button(name)).toHaveCount(0);
    expect(pending).toEqual([403, 403]);
    expect(issues).toEqual([]);
  } finally {
    await vite?.close();
    await worker?.close();
    await h?.stop();
    await cleanup?.();
    mall.close();
  }
});
