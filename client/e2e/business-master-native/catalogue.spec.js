import process from "node:process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer } from "vite";
import { createSupplierHarness, PASSWORD } from "../../../server/test/integration/supplierHttpHarness.js";
import { ADMIN, runRunner, scratchDatabase } from "../../../server/test/integration/supplierScratchDatabase.js";

const client = fileURLToPath(new URL("../../", import.meta.url));
const port = Number(process.env.BM_TEST_CLIENT_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Set BM_TEST_CLIENT_PORT to an unused loopback port");
const origin = "http://127.0.0.1:" + port;

test("BM-c catalogue keyboard workflow, recoverable error and credential redaction on four viewport widths", async ({ page }) => {
  let disposeSchema, h, vite;
  const consoleMessages = [], unexpected = [], responses = [];
  page.on("console", msg => {
    consoleMessages.push(msg.text());
    if (["warning", "error"].includes(msg.type()) && !msg.text().startsWith("Failed to load resource")) unexpected.push(msg.text());
  });
  page.on("pageerror", error => unexpected.push(error.name));
  page.on("response", response => {
    if (response.status() >= 400) responses.push([new URL(response.url()).pathname, response.status()]);
  });
  const keyboard = async control => {
    await control.focus();
    await expect(control).toBeFocused();
    await page.keyboard.press("Enter");
  };
  try {
    const { name, connection: db } = await scratchDatabase({ after: cleanup => { disposeSchema = cleanup; } });
    await runRunner(name);
    process.env.CLIENT_URL = origin;
    h = createSupplierHarness("bm-ui", { database: { database: name, ...ADMIN } });
    await h.start();
    process.env.VITE_API_BASE_URL = h.url;
    vite = await createServer({ root: client, logLevel: "error", server: { host: "127.0.0.1", port, strictPort: true } });
    await vite.listen();
    const actor = await h.makeUser("editor", ["business_master.view", "business_master.mgmt"]);
    await page.goto(origin + "/login");
    async function signIn() {
      await page.getByLabel("帳號", { exact: true }).fill(actor.username);
      await page.getByLabel("密碼", { exact: true }).fill(PASSWORD);
      await keyboard(page.getByRole("button", { name: "登入", exact: true }));
    }
    await signIn();
    await page.waitForURL("**/device/pending");
    await db.execute("UPDATE user_devices SET status='approved' WHERE user_id=? AND status='pending'", [actor.userId]);
    await keyboard(page.getByRole("button", { name: "返回登入" }));
    const loggedIn = page.waitForResponse(r => r.url().endsWith("/api/v1/user/login") && r.status() === 200);
    await signIn();
    const token = (await (await loggedIn).json()).data.token;
    await page.waitForURL(url => url.pathname === "/");
    for (const [width, code] of [[375, "BZD"], [768, "GMD"], [1024, "MWK"], [1440, "VUV"]]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(origin + "/system/business-master/currencies");
      await expect(page.getByText("Hong Kong Dollar", { exact: true })).toBeVisible();
      const search = page.getByLabel("搜尋代碼或名稱");
      await search.fill(code);
      await expect(page.getByText("Hong Kong Dollar", { exact: true })).toHaveCount(0);
      await keyboard(page.getByRole("button", { name: "新增貨幣" }));
      const input = page.getByLabel("ISO 4217 代碼");
      await input.fill(code);
      await page.keyboard.press("Tab");
      const label = page.getByLabel("名稱", { exact: true });
      await expect(label).toBeFocused();
      const initial = width === 375 ? "Fifth A & B (1 < 2)" : "Catalogue " + width;
      await label.fill(initial);
      const submit = page.getByRole("button", { name: "新增", exact: true });
      if (width === 375) {
        await db.query("CREATE TRIGGER fail_ui_audit BEFORE INSERT ON business_master_audit_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='temporary acceptance failure'");
        try {
          const rejected = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/business-master/currencies"));
          await keyboard(submit);
          expect((await rejected).status()).toBe(500);
          const alert = page.getByRole("dialog").locator('[role="alert"][tabindex="-1"]');
          await expect(alert).toContainText("系統發生錯誤，請稍後再試");
          await expect(alert).toBeFocused();
          await expect(input).toHaveValue(code);
        } finally { await db.query("DROP TRIGGER fail_ui_audit"); }
      }
      await keyboard(submit);
      await expect(page.getByText(initial, { exact: true })).toBeVisible();
      const actions = page.getByRole("button", { name: "「" + code + "」的操作" });
      await keyboard(actions);
      await keyboard(page.getByText("編輯名稱", { exact: true }).locator(".."));
      await page.getByLabel("名稱", { exact: true }).fill(initial + " edited");
      await keyboard(page.getByRole("button", { name: "儲存" }));
      await expect(page.getByText(initial + " edited", { exact: true })).toBeVisible();
      await keyboard(actions);
      if (width === 375) {
        const supplier = await h.seedSupplier("FIFTH-UI", "Fifth active default");
        await db.execute("UPDATE suppliers SET default_currency_code=? WHERE id=?", [code, supplier]);
      }
      await keyboard(page.getByText("停用", { exact: true }).locator(".."));
      const dialog = page.getByRole("dialog");
      if (width === 375) {
        const impact = dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: "supplier", exact: true }) });
        await expect(impact.getByRole("cell").nth(2)).toHaveText("1");
        await expect(dialog.getByText("停用後，請為 1 個仍使用此預設值的供應商或客戶改選其他值。", { exact: true })).toBeVisible();
      } else {
        await expect(dialog.getByRole("columnheader", { name: "Active defaults" })).toBeVisible();
        await expect(dialog.getByText(/仍使用此預設值/)).toHaveCount(0);
      }
      await page.getByLabel("變更原因").fill("Synthetic catalogue acceptance");
      await keyboard(page.getByRole("button", { name: "確認執行停用貨幣" }));
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const [[row]] = await db.execute("SELECT status,name FROM currencies WHERE code=?", [code]);
      expect(row).toEqual({ status: "INACTIVE", name: initial + " edited" });
    }
    expect(unexpected).toEqual([]);
    expect(responses).toEqual([["/api/v1/user/login", 403], ["/api/v1/business-master/currencies", 500]]);
    const [audits] = await db.query("SELECT * FROM business_master_audit_logs WHERE actor_user_id=?", [actor.userId]);
    expect(audits.length).toBe(12);
    const outputs = [JSON.stringify(audits), ...consoleMessages];
    for (const profile of ["requests", "system"]) {
      const dir = path.join(h.logRoot, profile);
      for (const file of await readdir(dir)) outputs.push(await readFile(path.join(dir, file), "utf8"));
    }
    for (const credential of [PASSWORD, token]) expect(outputs.every(text => !text.includes(credential))).toBe(true);
  } finally {
    try { await vite?.close(); } finally {
      try { await h?.stop(); } finally { await disposeSchema?.(); }
    }
  }
});
