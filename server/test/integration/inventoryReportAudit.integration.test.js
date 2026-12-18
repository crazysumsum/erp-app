import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { once } from "node:events";
import { ExportInventoryStocksHandler } from "../../src/handlers/inventory/reportHandlers.js";
import mysql from "mysql2/promise";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { inventoryError } from "../../src/modules/inventory/inventoryErrors.js";

describe("SEC-012 inventory CSV", { skip: process.env.DB_INTEGRATION_TESTS !== "1", concurrency: false }, () => {
  let app, db, observer, origin, token, userId;
  const username = "report-" + randomUUID().slice(0, 12);

  after(async () => {
    try { await app?.shutdown("report_audit_complete"); }
    finally { await observer?.end(); }
  });

  before(async () => {
    const { DB_NAME: database, DB_SOCKET_PATH: socketPath, DB_USER: user, DB_PASSWORD: password } = process.env;
    assert.ok((process.env.GITHUB_ACTIONS === "true" && database === "erp_dev") ||
      (database === "erp_inventory_sec012" && socketPath?.includes("/erp-inventory-sec012-")), "Requires isolated Inventory DB");
    assert.equal(user, "erp_user");
    const endpoint = socketPath ? { socketPath } : { host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306) };
    observer = await mysql.createConnection({ ...endpoint, database, user, password });
    const config = defaultConfigurationSource();
    app = await createApplication({
      configurationSource: { ...config, application: { ...config.application, host: "127.0.0.1", port: 0 },
        jwt: { ...config.jwt, secret: randomBytes(32).toString("hex") }, database: { ...config.database, connectionLimit: 1 } },
      handlerRegistryOptions: { moduleUrls: [new URL("../../src/handlers/inventory/reportHandlers.js", import.meta.url).href] }
    });
    db = app.services.require("mysqldatabase");
    const [[identity]] = await db.query("SELECT CURRENT_USER() AS account, @@log_bin AS binlog, DATABASE() AS db");
    assert.match(identity.account, /^erp_user@/);
    assert.equal(identity.binlog, 1);
    assert.equal(identity.db, database);
    const [role] = await observer.execute("INSERT INTO roles(name,created_at) VALUES (?,1)", [username]);
    const [actor] = await observer.execute("INSERT INTO users(username,password_hash,created_at,updated_at) VALUES (?,'disabled',1,1)", [username]);
    userId = actor.insertId;
    await observer.execute("INSERT INTO user_roles(user_id,role_id) VALUES (?,?)", [userId, role.insertId]);
    await observer.execute("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE name='inventory.view'", [role.insertId]);
    origin = (await app.start()).url;
    token = app.services.require("jwt").issue({ roles: [username], permissions: ["inventory.view"] }, {
      subject: String(userId), version: await app.services.require("tokenRevocation").currentVersion(String(userId)),
      authTime: Math.floor(Date.now() / 1000)
    });
  });

  function reportErrors(t) {
    const logger = app.services.require("logging").logger;
    const write = logger.error.bind(logger);
    const errors = [];
    t.mock.method(logger, "error", (event, ...args) => {
      if (event.startsWith("inventory.report.")) errors.push(event);
      return write(event, ...args);
    });
    return errors;
  }

  // Intercept only the report SELECT and its audit INSERT on this private app. All commits and readbacks use MySQL.
  async function request(t, path, { deny = false, tooLarge = false, failInsert = false, loseAck = false, bearer = token } = {}) {
    const events = [];
    let actorChecks = 0;
    const run = db.withTransaction.bind(db);
    t.mock.method(db, "withTransaction", async (work, options) => {
      let reportRead = false, audit = false;
      const result = await run(async (tx, context) => {
        const query = tx.query.bind(tx), execute = tx.execute.bind(tx);
        tx.query = async (sql, ...args) => {
          const rows = await query(sql, ...args);
          if (sql.includes("SELECT username FROM users WHERE id = ? AND status = 'active'")) actorChecks++;
          if (/FROM inventory_(stock_balances b|movements m|lots l)\b/.test(sql)) {
            reportRead = true;
            if (tooLarge) throw inventoryError("INVENTORY_REPORT_TOO_LARGE");
          }
          return rows;
        };
        tx.execute = async (sql, params, ...args) => {
          if (!sql.includes("INSERT INTO inventory_audit_logs")) return execute(sql, params, ...args);
          audit = true;
          events.push("insert");
          // A non-existent actor forces a genuine foreign-key error without changing grants or schema.
          if (failInsert) params = params.with(1, Number.MAX_SAFE_INTEGER);
          return execute(sql, params, ...args);
        };
        return work(tx, context);
      }, options);
      if (reportRead) events.push("read released");
      if (audit) {
        events.push("committed");
        if (loseAck) throw Object.assign(new Error("injected lost acknowledgement after actual commit"), {
          code: "DATABASE_TRANSACTION_INDETERMINATE"
        });
      }
      return result;
    });
    app.server.prependOnceListener("request", (_req, res) => {
      const send = res.writeHead.bind(res);
      res.writeHead = (...args) => { events.push("headers"); return send(...args); };
    });
    const auth = deny ? app.services.require("jwt").issue({ roles: [username], permissions: [] },
      { subject: String(userId), version: 0, authTime: Math.floor(Date.now() / 1000) }) : bearer;
    const prefix = path.startsWith("valuation") ? "/api/v1/inventory/" :
      path.startsWith("expiry") ? "/api/v1/inventory/exports/" : "/api/v1/inventory/reports/";
    const response = await fetch(origin + prefix + path, { headers: { Authorization: "Bearer " + auth } });
    const body = await response.text();
    const id = response.headers.get("x-request-id");
    assert.ok(id);
    const [rows] = await observer.execute("SELECT * FROM inventory_audit_logs WHERE request_id=? ORDER BY id", [id]);
    for (const row of rows) {
      assert.equal(Number(row.actor_user_id), userId);
      assert.equal(row.actor_label, username);
      assert.equal(row.correlation_id, id);
      assert.ok(Number(row.occurred_at) > 0);
      assert.equal(row.action, "inventory.export");
      assert.equal(row.target_type, "REPORT_EXPORT");
      assert.equal(row.target_id, null);
      assert.equal(row.reason_text, "");
      assert.equal(row.reason_category, row.before_summary.resultCode);
      assert.equal(row.after_summary, null);
      assert.doesNotMatch(JSON.stringify(row), /private-marker/);
    }
    if (response.status !== 200) {
      assert.equal(response.headers.has("content-disposition"), false);
      assert.match(response.headers.get("content-type"), /application\/json/);
    }
    return { response, body, rows, events, actorChecks };
  }

  for (const report of ["stocks", "movements"]) {
    test(report + " commits the sanitized audit before HTTP headers", async t => {
      const filter = report === "stocks" ? "lot=private-marker" : "sourceDocumentId=private-marker&postedFrom=1&postedTo=123";
      const { response, rows, events, body } = await request(t, report + "?" + filter);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-disposition"), new RegExp("inventory-" + report + "\\.csv"));
      assert.equal(body.trim().split("\n").length, 1);
      assert.deepEqual(events, ["read released", "insert", "committed", "headers"]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].target_label, "INVENTORY_" + report.toUpperCase() + "_CSV");
      assert.equal(rows[0].outcome, "SUCCEEDED");
      const details = rows[0].before_summary;
      assert.equal(details.resultCode, "EXPORT");
      assert.equal(details.rowCount, 0);
      if (report === "stocks") assert.equal(details.hasLotFilter, true);
      else {
        assert.equal(details.hasSourceDocumentIdFilter, true);
        assert.deepEqual([details.postedFromMs, details.postedToMs], [1, 123]);
      }
    });
  }

  test("denied report issues no export audit", async t => {
    const { response, rows, events } = await request(t, "stocks", { deny: true });
    assert.equal(response.status, 403);
    assert.deepEqual(events, ["headers"]);
    assert.deepEqual(rows, []);
  });

  for (const path of ["stocks?expiryFrom=2026-02-30", "movements?postedFrom=2&postedTo=1"]) {
    test(path + " rejects invalid input after authorization without an export audit", async t => {
      const { response, body, rows, events, actorChecks } = await request(t, path);
      assert.equal(actorChecks, 1);
      assert.equal(response.status, 400);
      assert.equal(JSON.parse(body).error.code, "INVENTORY_INPUT_INVALID");
      assert.deepEqual(rows.map(row => row.reason_category), []);
      assert.deepEqual(events, ["headers"]);
    });
  }

  test("client disconnect after validation persists QUERY_FAILED independently of the aborted request", { timeout: 10000 }, async t => {
    const client = new AbortController();
    const errors = reportErrors(t);
    const finished = Promise.withResolvers();
    const prototype = ExportInventoryStocksHandler.prototype;
    const execute = prototype.execute;
    t.mock.method(prototype, "execute", async function (req) {
      try { return await execute.call(this, req); }
      finally { finished.resolve(req); }
    });
    const run = db.withTransaction.bind(db);
    let requestSignal;
    t.mock.method(db, "withTransaction", (work, options) => run(async (tx, context) => {
      const query = tx.query.bind(tx);
      tx.query = async (sql, ...args) => {
        const rows = await query(sql, ...args);
        if (sql.includes("FROM inventory_stock_balances b")) {
          requestSignal = db.context.get().signal;
          const closed = once(requestSignal, "abort", { signal: AbortSignal.timeout(5000) });
          client.abort();
          await closed;
        }
        return rows;
      };
      return work(tx, context);
    }, options));
    await assert.rejects(fetch(origin + "/api/v1/inventory/reports/stocks", {
      signal: client.signal, headers: { Authorization: "Bearer " + token }
    }), { name: "AbortError" });
    const req = await finished.promise;
    assert.equal(requestSignal, req.requestTimeout.signal);
    assert.equal(requestSignal.aborted, true);
    const [rows] = await observer.execute(
      "SELECT outcome,reason_category FROM inventory_audit_logs WHERE request_id=? AND target_type='REPORT_EXPORT'", [req.requestId]);
    assert.deepEqual(rows, [{ outcome: "FAILED", reason_category: "QUERY_FAILED" }]);
    assert.deepEqual(errors, []);
  });

  test("audit FK failure returns 503 and no file", async t => {
    const errors = reportErrors(t);
    const { response, rows, body, events } = await request(t, "movements", { failInsert: true });
    assert.deepEqual(errors, ["inventory.report.audit_failed"]);
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(body).error.code, "SERVICE_UNAVAILABLE");
    assert.deepEqual(events, ["read released", "insert", "headers"]);
    assert.deepEqual(rows, []);
  });

  test("injected row limit preserves 422 and records FAILED without raw filters", async t => {
    const { response, rows, body, events } = await request(t, "stocks?lot=private-marker", { tooLarge: true });
    assert.equal(response.status, 422);
    assert.equal(JSON.parse(body).error.code, "INVENTORY_REPORT_TOO_LARGE");
    assert.deepEqual(events, ["insert", "committed", "headers"]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, "FAILED");
    assert.equal(rows[0].reason_category, "REPORT_TOO_LARGE");
    assert.equal(rows[0].before_summary.rowCount, null);
  });

  test("injected lost commit acknowledgement returns 503 without a compensating FAILED", async t => {
    const errors = reportErrors(t);
    const { response, rows, body, events } = await request(t, "stocks", { loseAck: true });
    assert.deepEqual(errors, ["inventory.report.audit_commit_indeterminate"]);
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(body).error.code, "SERVICE_UNAVAILABLE");
    assert.deepEqual(events, ["read released", "insert", "committed", "headers"]);
    assert.deepEqual(rows.map(row => row.outcome), ["SUCCEEDED"]);
  });

  test("Valuation CSV denies a quantity viewer without starting an export", async t => {
    const { response, events, rows } = await request(t, "valuation/export");
    assert.equal(response.status, 403);
    assert.deepEqual(events, ["headers"]);
    assert.deepEqual(rows, []);
  });

  describe("Valuation CSV audit", () => {
    const path = "valuation/export?skuCode=private-marker-" + randomUUID();
    let bearer;

    before(async () => {
      await observer.execute(`INSERT INTO role_permissions(role_id,permission_id)
        SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.name=? AND p.name='inventory.cost.view'`, [username]);
      bearer = app.services.require("jwt").issue({ roles: [username], permissions: ["inventory.view", "inventory.cost.view"] }, {
        subject: String(userId), version: await app.services.require("tokenRevocation").currentVersion(String(userId)),
        authTime: Math.floor(Date.now() / 1000)
      });
    });

    after(async () => {
      await observer.execute(`DELETE rp FROM role_permissions rp JOIN roles r ON r.id=rp.role_id
        JOIN permissions p ON p.id=rp.permission_id WHERE r.name=? AND p.name='inventory.cost.view'`, [username]);
    });

    test("Valuation CSV commits the verified actor before headers even for a total-only file", async t => {
      const { response, body, events, rows, actorChecks } = await request(t, path, { bearer });
      assert.equal(response.status, 200);
      assert.equal(actorChecks, 2);
      assert.match(response.headers.get("content-disposition"), /inventory-valuation\.csv/);
      assert.match(body, /\r\nTOTAL,,,,,,0\.0000\r\n$/);
      assert.deepEqual(events, ["read released", "insert", "committed", "headers"]);
      assert.deepEqual(rows.map(r => [r.target_label, r.outcome, r.before_summary]), [
        ["INVENTORY_VALUATION_CSV", "SUCCEEDED", {
          hasSkuFilter: true, hasWarehouseFilter: false, hasLotFilter: false, rowCount: 1, resultCode: "EXPORT"
        }]
      ]);
    });

    test("Valuation list and invalid CSV input do not write export audit", async t => {
      const list = await request(t, path.replace("/export", ""), { bearer });
      assert.equal(list.response.status, 200);
      assert.deepEqual(list.rows, []);
      const invalid = await request(t, path + "&page=1", { bearer });
      assert.equal(invalid.response.status, 400);
      assert.deepEqual(invalid.rows, []);
    });

    for (const fault of ["failInsert", "loseAck"]) {
      test("Valuation CSV returns 503 without a file or compensating audit on " + fault, async t => {
        const errors = reportErrors(t);
        const { response, body, rows, events } = await request(t, path, { bearer, [fault]: true });
        assert.equal(response.status, 503);
        assert.equal(JSON.parse(body).error.code, "SERVICE_UNAVAILABLE");
        const committed = fault === "loseAck";
        assert.deepEqual(errors, [committed ? "inventory.report.audit_commit_indeterminate" : "inventory.report.audit_failed"]);
        assert.deepEqual(events, ["read released", "insert", ...(committed ? ["committed"] : []), "headers"]);
        assert.deepEqual(rows.map(r => [r.target_label, r.outcome]), committed ? [["INVENTORY_VALUATION_CSV", "SUCCEEDED"]] : []);
      });
    }
  });

  describe("Expiry CSV", () => {
    const code = "EX" + randomBytes(5).toString("hex");
    const header = "skuCode,lotNumber,expiryDate,baseUomCode,totalOnHand,availableOnHand,quarantined,damaged";
    let skuId, warehouseId, tomorrow;
    const cleanup = [];

    before(async () => {
      async function insert(table, fields, values) {
        const [row] = await observer.query("INSERT INTO ?? (??) VALUES (?)", [table, fields.split(" "), values]);
        if (table === "item_sku_uoms") cleanup.unshift(["DELETE FROM item_sku_uoms WHERE sku_id=? AND uom_id=?", values.slice(0, 2)]);
        else cleanup.unshift(["DELETE FROM ?? WHERE id=?", [table, row.insertId]]);
        return row.insertId;
      }
      const today = app.services.require("time").fileDate();
      const day = n => new Date(Date.parse(today + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
      tomorrow = day(1);
      async function location(name) {
        const id = await insert("inventory_warehouses", "warehouse_code normalized_code warehouse_name created_at updated_at",
          [name, name, "Expiry fixture", 1, 1]);
        const bin = await insert("inventory_bins", "warehouse_id bin_code normalized_code created_at updated_at",
          [id, "B1", "B1", 1, 1]);
        return [id, bin];
      }
      const primary = await location(code);
      warehouseId = primary[0];
      const other = await location(code + "X");
      const uomId = await insert("item_uoms", "code name status created_at updated_at", [code, "Each", "active", 1, 1]);
      const itemId = await insert("items", "name product_type status created_at updated_at", ["Expiry", "standard", "active", 1, 1]);
      skuId = await insert("item_skus", "item_id sku_code sku_name tracking_policy inventory_tracked status created_at updated_at",
        [itemId, code, "Expiry", "batch_expiry", 1, "active", 1, 1]);
      await insert("item_sku_uoms", "sku_id uom_id to_base_factor is_base created_at updated_at", [skuId, uomId, 1, 1, 1, 1]);
      for (const [lot, expiry] of [["OLD", "2001-01-01"], ["SOON", tomorrow], ["LATER", day(5)]]) {
        const lotId = await insert("inventory_lots", "sku_id lot_number normalized_lot_number expiry_date first_receipt_date sku_code_snapshot created_at",
          [skuId, lot, lot, expiry, "2000-01-01", code, 1]);
        const quantities = [[primary, "AVAILABLE", 4], [primary, "QUARANTINED", 2], [primary, "DAMAGED", 1]];
        if (lot === "SOON") quantities.push([other, "QUARANTINED", 9]);
        for (const [place, status, count] of quantities) {
          await insert("inventory_stock_balances", "warehouse_id bin_id sku_id lot_id stock_status on_hand_quantity created_at updated_at",
            [...place, skuId, lotId, status, count, 1, 1]);
        }
      }
    });

    after(async () => {
      for (const [sql, params] of cleanup) await observer.query(sql, params);
    });

    test("Expiry CSV defaults to expired lots and sums all matching quantities", async t => {
      const { response, body, rows, events, actorChecks } = await request(t, "expiry?skuId=" + skuId);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-disposition"), /inventory-expiry\.csv/);
      assert.equal(actorChecks, 2);
      assert.equal(body, header + "\r\n" + code + ",OLD,2001-01-01," + code + ",7,4,2,1\r\n");
      assert.deepEqual(events, ["read released", "insert", "committed", "headers"]);
      assert.deepEqual(rows.map(r => [r.target_label, r.outcome, r.before_summary.rowCount]), [["INVENTORY_EXPIRY_CSV", "SUCCEEDED", 1]]);
    });

    test("Expiry CSV narrows the date window and warehouse status without disclosing filter values to audit", async t => {
      const { response, body, rows } = await request(t, "expiry?expiryState=WITHIN_DAYS&withinDays=2&status=QUARANTINED&warehouseId=" + warehouseId);
      assert.equal(response.status, 200);
      assert.equal(body, header + "\r\n" + code + ",SOON," + tomorrow + "," + code + ",2,0,2,0\r\n");
      assert.deepEqual(rows.map(r => r.before_summary), [{ hasWarehouseFilter: true, hasBinFilter: false, hasSkuFilter: false,
        hasStatusFilter: true, hasLotFilter: false, hasExpiryFilter: true, rowCount: 1, resultCode: "EXPORT" }]);
    });

    test("Expiry CSV rejects a reversed date range without an export audit", async t => {
      const { response, rows, body, actorChecks } = await request(t, "expiry?expiryFrom=2026-12-02&expiryTo=2026-12-01");
      assert.equal(response.status, 400);
      assert.equal(JSON.parse(body).error.code, "INVENTORY_INPUT_INVALID");
      assert.equal(actorChecks, 1);
      assert.deepEqual(rows, []);
    });

    test("Expiry CSV denies access without inventory.view and sends no file", async t => {
      const { response, events, rows } = await request(t, "expiry", { deny: true });
      assert.equal(response.status, 403);
      assert.deepEqual(events, ["headers"]);
      assert.deepEqual(rows, []);
    });
  });
});
