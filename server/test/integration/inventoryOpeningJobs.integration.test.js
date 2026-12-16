import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import mysql from "mysql2/promise";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

describe("Inventory opening job summaries", { skip: process.env.DB_INTEGRATION_TESTS !== "1", concurrency: false }, () => {
  let app, db, url, token, userId, roleId, total;
  const name = "opening-" + randomUUID().slice(0, 12);
  const ids = [];
  const permissions = ["inventory.view", "inventory.mgmt"];

  after(async () => {
    try {
      await app?.shutdown("opening_job_list_complete");
    } finally {
      if (db) {
        try {
          for (const id of ids) await db.execute("DELETE FROM inventory_opening_jobs WHERE id=?", [id]);
          if (userId) await db.execute("DELETE FROM user_roles WHERE user_id=?", [userId]);
          if (roleId) await db.execute("DELETE FROM role_permissions WHERE role_id=?", [roleId]);
          if (userId) await db.execute("DELETE FROM users WHERE id=?", [userId]);
          if (roleId) await db.execute("DELETE FROM roles WHERE id=?", [roleId]);
        } finally { await db.end(); }
      }
    }
  });

  before(async () => {
    const { DB_NAME: database, DB_SOCKET_PATH: socketPath, DB_USER: user, DB_PASSWORD: password } = process.env;
    assert.ok((process.env.GITHUB_ACTIONS === "true" && database === "erp_dev") ||
      (database === "erp_inventory_opening_list" && socketPath?.includes("/erp-inventory-opening-list-")));
    assert.equal(user, "erp_user");
    const endpoint = socketPath ? { socketPath } : { host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306) };
    db = await mysql.createConnection({ ...endpoint, database, user, password });
    const config = defaultConfigurationSource();
    app = await createApplication({
      configurationSource: { ...config, application: { ...config.application, host: "127.0.0.1", port: 0 },
        jwt: { ...config.jwt, secret: randomBytes(32).toString("hex") } },
      handlerRegistryOptions: { moduleUrls: [new URL("../../src/handlers/inventory/openingHandlers.js", import.meta.url).href] }
    });
    const [[identity]] = await app.services.require("mysqldatabase").query(
      "SELECT CURRENT_USER() AS account, @@log_bin AS binlog, DATABASE() AS db");
    assert.match(identity.account, /^erp_user@/);
    assert.equal(identity.binlog, 1);
    assert.equal(identity.db, database);
    const [role] = await db.execute("INSERT INTO roles(name,created_at) VALUES (?,1)", [name]);
    roleId = role.insertId;
    const [actor] = await db.execute("INSERT INTO users(username,password_hash,created_at,updated_at) VALUES (?,'disabled',1,1)", [name]);
    userId = actor.insertId;
    await db.execute("INSERT INTO user_roles(user_id,role_id) VALUES (?,?)", [userId, roleId]);
    await db.execute("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE name IN (?,?)",
      [roleId, ...permissions]);
    for (const status of ["INVALID", "READY"]) {
      const [result] = await db.execute(
        `INSERT INTO inventory_opening_jobs
          (status,source_file_hash,source_file_size,precheck_snapshot_hash,ready_rows,diagnostics,created_at,created_by)
          VALUES (?, ?, 8, ?, ?, ?, 100, ?)`,
        [status, randomBytes(32).toString("hex"), status === "READY" ? "f".repeat(64) : null,
          status === "READY" ? 1 : 0, JSON.stringify({ errors: [], skippedRows: [] }), status === "READY" ? userId : null]);
      ids.push(result.insertId);
    }
    const [[count]] = await db.query("SELECT COUNT(*) AS total FROM inventory_opening_jobs");
    total = Number(count.total);
    url = (await app.start()).url + "/api/v1/inventory/opening/jobs";
    const version = await app.services.require("tokenRevocation").currentVersion(String(userId));
    token = (grants, roles = [name]) => app.services.require("jwt").issue({ roles, permissions: grants },
      { subject: String(userId), version, authTime: Math.floor(Date.now() / 1000) });
  });

  async function get(path, jwt = token(permissions)) {
    const response = await fetch(url + path, { headers: { Authorization: "Bearer " + jwt } });
    return { status: response.status, body: await response.json() };
  }

  test("Opening jobs page by descending id and match detail visibility without exposing detail fields", async () => {
    const first = await get("");
    assert.equal(first.status, 200);
    assert.deepEqual([first.body.data.page, first.body.data.pageSize, first.body.data.total], [1, 20, total]);
    assert.deepEqual(first.body.data.items.slice(0, 2).map(item => item.id), [ids[1], ids[0]]);
    for (const [page, id] of [[1, ids[1]], [2, ids[0]]]) {
      const list = await get("?pageSize=1&page=" + page);
      const detail = await get("/" + id);
      assert.equal(list.status, 200);
      assert.equal(detail.status, 200);
      const { status, readyRows } = detail.body.data;
      assert.deepEqual(list.body.data, { page, pageSize: 1, total,
        items: [{ id, status, createdAt: 100, completedAt: null, readyRows }] });
    }
    const empty = await get("?pageSize=1&page=" + (total + 1));
    assert.deepEqual(empty.body.data, { items: [], page: total + 1, pageSize: 1, total });
  });

  test("Opening jobs reject out-of-range pages and unsupported query keys", async () => {
    for (const path of ["?page=0", "?pageSize=101", "?actorId=1"]) {
      assert.equal((await get(path)).status, 400);
    }
  });

  test("Opening jobs reject view-only and stale credentials just like a single job", async () => {
    const stale = token(permissions, ["stale"]);
    for (const jwt of [token(["inventory.view"]), stale]) {
      for (const path of ["", "/" + ids[0]]) {
        const result = await get(path, jwt);
        assert.equal(result.status, 403);
        assert.equal(result.body.data, undefined);
        if (jwt === stale) assert.equal(result.body.error.code, "PERMISSION_STALE");
      }
    }
  });
});
