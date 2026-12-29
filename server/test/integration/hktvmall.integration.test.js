import assert from "node:assert/strict";
import test from "node:test";
import { ADMIN, scratchDatabase, runRunner } from "./supplierScratchDatabase.js";
import { createSupplierHarness } from "./supplierHttpHarness.js";
import { fakeMall, seedSettings } from "../hktvmall/fixture.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest("HKTVmall migrations create seven tables and four ungranted permissions", async (t) => {
  const { name, connection: db } = await scratchDatabase(t);
  await runRunner(name);
  const [tables] = await db.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'hktvmall%'"
  );
  assert.deepEqual(
    tables.map((row) => row.name).sort(),
    ["api_logs", "audit_logs", "job_runs", "order_raw", "orders", "stores", "waybills"].map((key) => "hktvmall_" + key)
  );
  const [permissions] = await db.query(
    "SELECT p.name,rp.role_id FROM permissions p LEFT JOIN role_permissions rp ON p.id=rp.permission_id WHERE p.name LIKE 'hktvmall.%' ORDER BY p.name"
  );
  assert.deepEqual(
    permissions,
    ["log.view", "operation", "settings", "view"].map((key) => ({ name: "hktvmall." + key, role_id: null }))
  );
});

integrationTest("HKTVmall settings authorise, audit, recheck store identity and protect credentials", async (t) => {
  const mall = await fakeMall();
  t.after(mall.close);
  Object.assign(process.env, mall.env);
  const { name, connection: db } = await scratchDatabase(t);
  await runRunner(name);
  const h = createSupplierHarness("mall", { database: { database: name, ...ADMIN } });
  try {
    await h.start();
    const admin = await h.makeUser("admin", ["hktvmall.view", "hktvmall.settings"]);
    const viewer = await h.makeUser("viewer", ["hktvmall.view"]);
    const noView = await h.makeUser("noview", ["hktvmall.settings"]);
    const call = (user, path, body) =>
      h.send(
        user,
        { path: "/api/v1/hktvmall/" + path, method: body ? "POST" : "GET", authType: "jwt-device-password" },
        { body }
      );
    const input = await seedSettings(db);
    const options = await call(admin, "options");
    assert.equal(options.json.data.categories[0].id, input.autoSkuCategoryId);
    assert.equal((await call(admin, "customers?q=Mall")).json.data.items[0].id, input.customerId);
    assert.equal((await call(admin, "customers?q=Mall%09Customer")).status, 400);
    const logsUser = await h.makeUser("logs", ["hktvmall.view", "hktvmall.log.view"]);
    assert.equal((await call(viewer, "logs")).status, 403);
    assert.equal((await call(noView, "stores")).status, 403);
    assert.equal((await call(viewer, "audit")).status, 403);
    assert.equal((await call(viewer, "stores/save", input)).status, 403);
    assert.equal((await call(admin, "stores/save", { ...input, password: "wrong" })).code, "PASSWORD_INVALID");
    assert.equal((await call(admin, "stores/save", { ...input, storeName: "   " })).status, 400);
    assert.equal(
      (await call(admin, "stores/save", { ...input, secret: { ...mall.secret, privateKey: "invalid" } })).code,
      "HKTVMALL_INVALID_SECRET"
    );
    assert.equal((await db.query("SELECT COUNT(*) AS n FROM hktvmall_stores"))[0][0].n, 0);
    await db.execute(
      "INSERT INTO customer_credit_profiles (customer_id,credit_status,last_change_reason,created_at,updated_at) VALUES (?,'on_hold','Synthetic',1,1)",
      [input.customerId]
    );
    assert.equal((await call(admin, "stores/save", { ...input, orderPullIntervalMinutes: 0 })).status, 400);
    const create = await call(admin, "stores/save", { ...input, secret: mall.secret });
    assert.equal(create.status, 200, create.code);
    assert.equal(create.json.data.warnings.length, 4);
    assert.ok(create.json.data.warnings.includes("客戶信貸已凍結"));
    const [[row]] = await db.query("SELECT * FROM hktvmall_stores");
    assert.ok(row.credential_ciphertext);
    assert.equal(row.is_enabled, 0);
    const ref = { id: row.id, version: 1 };
    assert.equal((await call(admin, "stores/save", input)).status, 409);
    assert.equal((await call(admin, "stores/save", { ...input, ...ref, storeCode: "H8888882" })).status, 400);
    const second = await call(admin, "stores/save", { ...input, storeCode: "H8888882", storeName: "Second" });
    assert.equal(second.json.data.store.credentialsUpdatedAt, null);
    assert.equal((await call(admin, "stores/enable", { id: second.json.data.store.id, version: 1 })).status, 503);
    assert.equal((await call(admin, "stores/save", { ...input, ...ref, version: 2 })).status, 409);
    mall.responses.push({ body: { code: "success", data: [{ storefrontStoreCode: "OTHER" }] } });
    assert.equal((await call(admin, "stores/enable", ref)).status, 422);
    assert.equal((await call(admin, "stores/test", ref)).status, 200);
    assert.equal((await call(admin, "stores/enable", ref)).status, 200);
    assert.equal((await call(viewer, "stores")).json.data.stores[0].enabled, true);
    assert.equal((await call(admin, "stores/save", { ...input, id: row.id, version: 2, secret: mall.secret })).status, 200);
    const list = await call(viewer, "stores");
    assert.equal(list.json.data.stores[0].enabled, false);
    const audit = await call(admin, "audit");
    assert.equal(audit.status, 200);
    const [logs] = await db.query("SELECT * FROM hktvmall_api_logs ORDER BY id");
    assert.equal(logs.length, 3);
    assert.deepEqual(
      logs.map((log) => log.outcome),
      ["BUSINESS_FAIL", "SUCCESS", "SUCCESS"]
    );
    assert.ok(logs.every((log) => log.request_headers["x-auth-token"] === "[已遮蔽]"));
    await t.test("HKTVmall rejects and masks a successful response echoing the credential UUID", async () => {
      mall.responses.push({
        body: { code: "success", data: [{ storefrontStoreCode: input.storeCode }], message: mall.secret.uuid }
      });
      const result = await call(admin, "stores/test", { id: row.id, version: 3 });
      assert.equal(result.status, 422);
      assert.equal(result.code, "HKTVMALL_CONNECTION_FAILED");
      const [[echo]] = await db.query("SELECT outcome,response_body FROM hktvmall_api_logs ORDER BY id DESC LIMIT 1");
      assert.equal(echo.outcome, "BUSINESS_FAIL");
      assert.equal(echo.response_body, "[已遮蔽]");
    });
    assert.ok(mall.calls.every((c) => c.valid && c.path === "/oapi/api/store/details" && c.body === ""));
    const { HktvmallClient } = await import("../../src/modules/hktvmall/HktvmallClient.js");
    const { hktvmallConfig } = await import("../../config/hktvmall.js");
    const api = new HktvmallClient({ database: h.db, time: { nowMs: Date.now }, config: hktvmallConfig(mall.env) });
    mall.responses.push({ body: { code: "success", data: "<p>synthetic label</p>" } });
    const printed = await api.call(
      row,
      "PRINT_WAYBILL",
      { suborderNumbers: "H250101000001-H8888881", waybill: "123", paperSize: "A5" },
      { source: "PRINT", actorId: admin.userId }
    );
    const [[document]] = await db.query("SELECT * FROM hktvmall_waybills WHERE id=?", [printed.waybillId]);
    assert.equal(document.html, "<p>synthetic label</p>");
    assert.equal(document.api_log_id, printed.logId);
    const log = await call(logsUser, "logs?id=" + printed.logId);
    const metadata = JSON.parse(log.json.data.items[0].responseBody).data;
    assert.equal(metadata.waybill_id, document.id);
    assert.equal(metadata.html_sha256, document.html_sha256);
    assert.ok(!log.text.includes("synthetic label"));
    assert.equal((await call(admin, "stores/enable", { id: row.id, version: 3 })).status, 200);
    assert.equal((await call(admin, "stores/disable", { id: row.id, version: 4 })).status, 200);
    const [events] = await db.query("SELECT * FROM hktvmall_audit_logs ORDER BY id");
    assert.ok(events.some((e) => e.action === "store.credentials") && events.some((e) => e.action === "store.test"));
    const output = JSON.stringify([logs, events, list.json, create.json, audit.json]);
    assert.ok(!output.includes(mall.secret.uuid) && !output.includes("PRIVATE KEY") && !output.includes("eyJhbGci"));
    await assert.rejects(db.query("DELETE FROM hktvmall_audit_logs"), { sqlState: "45000" });
  } finally {
    await h.stop();
  }
});
