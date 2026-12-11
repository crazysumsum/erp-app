import process from "node:process";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer } from "vite";
import { createSupplierHarness, PASSWORD } from "../../../server/test/integration/supplierHttpHarness.js";
import { ADMIN, runRunner, scratchDatabase } from "../../../server/test/integration/supplierScratchDatabase.js";

test("RQ-09 forced password change, sign-in and reloading two conflicting assignments", async ({ page }) => {
  const port = Number(process.env.UM_TEST_CLIENT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Set UM_TEST_CLIENT_PORT to an unused loopback port");
  const origin = "http://127.0.0.1:" + port;
  const unexpected = [], httpErrors = [];
  page.on("pageerror", error => unexpected.push(error.message));
  page.on("requestfailed", r => { if (r.failure()?.errorText !== "net::ERR_ABORTED") unexpected.push(r.failure()?.errorText); });
  page.on("console", msg => {
    if (["warning", "error"].includes(msg.type()) && !msg.text().startsWith("Failed to load resource")) unexpected.push(msg.text());
  });
  page.on("response", r => { if (r.status() >= 400) httpErrors.push([new URL(r.url()).pathname, r.status()]); });
  let dispose, h, vite;
  try {
    const { name, connection: db } = await scratchDatabase({ after: cleanup => { dispose = cleanup; } });
    await runRunner(name);
    process.env.CLIENT_URL = origin;
    h = createSupplierHarness("rq09", { database: { database: name, ...ADMIN } });
    await h.start();
    process.env.VITE_API_BASE_URL = h.url;
    vite = await createServer({ root: fileURLToPath(new URL("../../", import.meta.url)), logLevel: "error",
      server: { host: "127.0.0.1", port, strictPort: true } });
    await vite.listen();
    const permissions = ["user.mgmt", "role.mgmt", "business_master.view"];
    const actor = await h.makeUser("editor", permissions);
    const peer = await h.makeUser("peer", permissions);
    const target = await h.makeUser("target", []);
    const [[role]] = await db.query("SELECT id, name FROM roles WHERE name = ?", [target.username]);
    const [[extra]] = await db.query("SELECT id FROM permissions WHERE name = 'business_master.view'");
    await db.execute("UPDATE users SET must_change_password=1, temporary_password_expires_at=? WHERE id=?", [Date.now()+3600000, actor.userId]);
    const newPassword = "Updated-Rq09-Password-1!";
    async function signIn(password) {
      await page.getByLabel("帳號", { exact: true }).fill(actor.username);
      await page.getByLabel("密碼", { exact: true }).fill(password);
      await page.getByRole("button", { name: "登入", exact: true }).click();
    }
    await page.goto(origin + "/login");
    await signIn(PASSWORD);
    await page.waitForURL("**/device/pending");
    await db.execute("UPDATE user_devices SET status='approved' WHERE user_id=? AND status='pending'", [actor.userId]);
    await page.getByRole("button", { name: "返回登入" }).click();
    await signIn(PASSWORD);
    await expect(page.getByRole("heading", { name: "首次登入必須修改密碼" })).toBeVisible();
    await page.goto(origin + "/system/users");
    await page.waitForURL("**/password/change");
    await page.getByLabel("目前密碼", { exact: true }).fill(PASSWORD);
    await page.getByLabel("新密碼", { exact: true }).fill(newPassword);
    await page.getByLabel("確認新密碼", { exact: true }).fill(newPassword);
    await page.getByRole("button", { name: "更新密碼" }).click();
    await page.waitForURL("**/login");
    await signIn(newPassword);
    await page.waitForURL(u => u.pathname === "/");

    const userPath = "/api/v1/users/" + target.userId + "/roles/assign";
    const rolePath = "/api/v1/roles/" + role.id + "/permissions/assign";
    async function conflict({ screen, action, targetName, path, peerBody, reloadPath, message, readGrants, afterPeer, afterEdit }) {
      await page.goto(origin + screen);
      async function openDialog() {
        await page.getByRole("button", { name: "「" + targetName + "」的操作" }).click();
        await page.getByText(action, { exact: true }).click();
      }
      await openDialog();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading")).toBeVisible();
      const other = await h.send(peer, { method: "POST", path, authType: "jwt-device-password" }, {
        body: { ...peerBody, reason: "Peer assignment from second session" }
      });
      expect(other.status, other.code).toBe(200);
      await dialog.getByLabel("原因", { exact: true }).fill("Review concurrent update");
      await dialog.getByLabel("你的密碼").fill(newPassword);
      // One failed reload must leave the original precondition in place for a retry.
      const reloadUrl = url => url.pathname === reloadPath;
      await page.route(reloadUrl, route => route.fulfill({
        status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "Fixture unavailable" } })
      }), { times: 1 });
      const failedRead = page.waitForResponse(r => new URL(r.url()).pathname === reloadPath && r.status() === 503);
      await dialog.getByRole("button", { name: "儲存" }).click();
      await failedRead;
      expect(await readGrants()).toEqual(afterPeer);
      const stale = page.waitForResponse(r => new URL(r.url()).pathname === path && r.status() === 409);
      const reload = page.waitForResponse(r => new URL(r.url()).pathname === reloadPath && r.request().method() === "GET" && r.status() === 200);
      await dialog.getByRole("button", { name: "儲存" }).click();
      expect((await (await stale).json()).error.code).toBe("ASSIGNMENT_STALE");
      await reload;
      await expect(dialog.getByText(message)).toBeVisible();
      const granted = path === userPath
        ? dialog.getByRole("checkbox", { name: target.username, exact: true })
        : dialog.getByRole("checkbox", { name: /^business_master\.view / });
      const expected = path === userPath ? "false" : "true";
      await expect(granted, "Refreshed assignment shown to the editor").toHaveAttribute("aria-checked", expected);
      async function saveCurrent() {
        await dialog.getByLabel("原因", { exact: true }).fill("Confirm reviewed assignments");
        await dialog.getByLabel("你的密碼").fill(newPassword);
        const saved = page.waitForResponse(r => new URL(r.url()).pathname === path && r.status() === 200);
        await dialog.getByRole("button", { name: "儲存" }).click();
        await saved;
        await expect(dialog).toHaveCount(0);
      }
      await saveCurrent();
      expect(await readGrants()).toEqual(afterPeer);
      await openDialog();
      await granted.click();
      await saveCurrent();
      expect(await readGrants()).toEqual(afterEdit);
    }
    await conflict({ screen: "/system/users", action: "配置角色", targetName: target.username, path: userPath,
      peerBody: { roleIds: [], expectedRoleIds: [role.id] }, reloadPath: "/api/v1/users/" + target.userId,
      readGrants: async () => (await db.query("SELECT role_id FROM user_roles WHERE user_id=?", [target.userId]))[0].map(r => Number(r.role_id)),
      afterPeer: [], afterEdit: [Number(role.id)],
      message: "其他人已變更此用戶的角色。畫面已更新，請重新選擇。" });
    await conflict({ screen: "/system/roles", action: "配置權限", targetName: role.name, path: rolePath,
      peerBody: { permissionIds: [extra.id], expectedPermissionIds: [] }, reloadPath: "/api/v1/roles",
      readGrants: async () => (await db.query("SELECT permission_id FROM role_permissions WHERE role_id=?", [role.id]))[0].map(r => Number(r.permission_id)),
      afterPeer: [Number(extra.id)], afterEdit: [],
      message: "其他人已變更此角色的權限。畫面已更新，請重新選擇。" });
    expect(httpErrors).toEqual([
      ["/api/v1/user/login", 403],
      [userPath, 409], ["/api/v1/users/" + target.userId, 503], [userPath, 409],
      [rolePath, 409], ["/api/v1/roles", 503], [rolePath, 409]
    ]);
    expect(unexpected).toEqual([]);
  } finally {
    try { await vite?.close(); } finally {
      try { await h?.stop(); } finally { await dispose?.(); }
    }
  }
});
