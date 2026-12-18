import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rm, lstat, symlink, rename } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import path from "node:path";
import test from "node:test";
import { setup } from "../sales/phase2/fixtures.js";
import { prepareDiskTempDirectory } from "../../src/framework/upload/normalizeUploadConfig.js";
import { up } from "../../database/migrations/0144_create_sales_export_jobs.js";
import { encodeExportFilters, checkFilterError, SALES_EXPORT_COLUMNS } from "../../src/modules/sales/SalesExportService.js";
import { SalesOrderService } from "../../src/modules/sales/SalesOrderService.js";
import { SalesInquiryService } from "../../src/modules/sales/SalesInquiryService.js";

const native = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
async function fixture(t) {
  const f = await setup(t);
  const service = f.app.services.require("salesJobs").exports;
  const root = prepareDiskTempDirectory("storage/sales-export-test-" + randomUUID());
  service.root = root;
  const scheduler = f.app.services.require("scheduler");
  const { url } = await f.app.start();
  f.beforeParents.push(async () => {
    await f.app.shutdown("export_test_done");
    await f.db.execute("DELETE FROM sales_export_jobs WHERE created_by=?", [f.userId]);
    await rm(root, { recursive: true, force: true });
  });
  const create = (filters = {}, eventId = randomUUID()) =>
    service.create({
      claims: f.claims,
      eventId,
      input: { scope: "ACTIVE", filters: { customerId: f.customerId, ...filters } },
    });
  const run = async (id) => {
    await scheduler.execute(scheduler.jobs.get("sales.exportWorker"));
    const [[row]] = await f.db.query("SELECT * FROM sales_export_jobs WHERE id=?", [id]);
    return row;
  };
  return { ...f, service, create, run, root, url, scheduler };
}

native("FR-114 migration re-entry restores session locks and enforces both JSON byte boundaries", async (t) => {
  const f = await fixture(t);
  const lock = async () => Number((await f.db.query("SELECT @@SESSION.lock_wait_timeout AS n"))[0][0].n);
  const before = await lock();
  await up(f.db);
  assert.equal(await lock(), before);
  const insert = async (json, scope = "ACTIVE", status = "QUEUED") => {
    const [result] = await f.db.execute(
      "INSERT INTO sales_export_jobs(scope,filters,filters_hash,status,created_by,created_at) VALUES(?,?,?,?,?,?)",
      [scope, json, "a".repeat(64), status, f.userId, f.now]
    );
    return (
      await f.db.query(
        "SELECT filters, LENGTH(CAST(filters AS CHAR CHARSET utf8mb4)) AS n,row_count,file_path,error_code FROM sales_export_jobs WHERE id=?",
        [result.insertId]
      )
    )[0][0];
  };
  // Simulate metadata drift without changing the shared installation.
  await assert.rejects(
    up({
      async query(sql, args) {
        const result = await f.db.query(sql, args);
        if (sql.includes("information_schema.statistics")) result[0].pop();
        return result;
      },
    }),
    /Incompatible existing Sales schema/u
  );
  assert.equal(await lock(), before);
  const edge = { q: "a".repeat(8184) };
  assert.deepEqual((await insert(encodeExportFilters(edge))).filters, edge);
  const max = await insert(JSON.stringify({ q: "a".repeat(16375) }));
  assert.equal(max.n, 16384);
  assert.deepEqual([Number(max.row_count), max.file_path, max.error_code], [0, "", ""]);
  await assert.rejects(insert(JSON.stringify({ q: "a".repeat(16376) })), (error) => {
    assert.equal(error.errno, 3819);
    assert.throws(() => checkFilterError(error), { statusCode: 400 });
    return true;
  });
  const owner = "removed-" + randomUUID().slice(0, 8);
  const [user] = await f.db.execute(
    "INSERT INTO users(username,password_hash,display_name,created_at,updated_at) VALUES(?,'synthetic',?,?,?)",
    [owner, owner, f.now, f.now]
  );
  const [job] = await f.db.execute(
    "INSERT INTO sales_export_jobs(scope,filters,filters_hash,status,created_by,created_at) VALUES('ACTIVE','{}',?,'FAILED',?,?)",
    ["a".repeat(64), user.insertId, f.now]
  );
  await f.db.execute("DELETE FROM users WHERE id=?", [user.insertId]);
  assert.equal(
    (await f.db.query("SELECT created_by FROM sales_export_jobs WHERE id=?", [job.insertId]))[0][0].created_by,
    null
  );
  await f.db.execute("DELETE FROM sales_export_jobs WHERE id=?", [job.insertId]);
  for (const [json, scope, status] of [
    ["[]"],
    ["{}", "ARCHIVE"],
    ["{}", "ACTIVE", "PROCESSING"],
    ["{}", "ACTIVE", "OTHER"],
  ]) {
    await assert.rejects(insert(json, scope, status), { errno: 3819 });
  }
});

native(
  "FR-114/115 export replays once and matches all active views, exact amounts, CSV safety and private download",
  async (t) => {
    const f = await fixture(t),
      event = randomUUID();
    await f.db.execute("UPDATE sales_orders SET customer_name_snapshot=? WHERE id=?", ['=x,"test"', f.request.id]);
    const first = await f.create({}, event);
    await assert.rejects(f.service.runBatch({ signal: new AbortController().signal }), { statusCode: 503 });
    assert.equal((await f.create({}, event)).id, first.id);
    await assert.rejects(f.create({ view: "mine" }, event), { code: "SALES_EVENT_CONFLICT" });
    const inquiry = new SalesInquiryService(f);
    for (const view of ["all", "mine", "outstanding", "backorder", "finalized"]) {
      const job = view === "all" ? first : await f.create({ view });
      assert.equal(job.status, "QUEUED");
      await assert.rejects(f.service.resolveDownload({ claims: f.claims, id: job.id }), { code: "SALES_STATE_CONFLICT" });
      const row = await f.run(job.id);
      assert.equal(row.status, "COMPLETED", row.error_code);
      const expected = await inquiry.list({ claims: f.claims, input: { customerId: f.customerId, view } });
      const csv = parse(await readFile(path.join(f.root, row.file_path)), { bom: true });
      assert.deepEqual(csv.shift(), SALES_EXPORT_COLUMNS);
      assert.deepEqual(
        csv.map((r) => r[0]),
        expected.items.map((r) => r.number)
      );
      if (csv.length) {
        assert.equal(csv[0][5], '\'=x,"test"');
        assert.equal(csv[0][11], expected.items[0].totalAmount);
        assert.equal(csv[0][12], expected.items[0].quantities.baseUomCode);
        assert.equal(csv[0][13], "10");
        assert.deepEqual(
          csv[0].slice(12),
          SALES_EXPORT_COLUMNS.slice(12).map((key) => expected.items[0].quantities[key])
        );
      }
      assert.equal(Number(row.expires_at) - Number(row.completed_at), 604800000);
      assert.equal((await lstat(path.join(f.root, row.file_path))).mode & 0o777, 0o600);
    }
    const result = await f.service.list({ claims: f.claims });
    assert.equal(result.total, 5);
    assert.ok(!JSON.stringify(result).includes("file_path"));
    const args = { id: first.id, claims: f.claims };
    const { stream } = await f.service.resolveDownload(args);
    let csv = "";
    for await (const chunk of stream) csv += chunk.toString();
    assert.ok(csv.includes("baseUomCode"));
    await f.db.execute("UPDATE sales_export_jobs SET expires_at=1 WHERE id=?", [first.id]);
    assert.equal((await f.service.get(args)).status, "EXPIRED");
    await assert.rejects(f.service.resolveDownload(args), { statusCode: 410 });
    await f.scheduler.execute(f.scheduler.jobs.get("sales.fileRetention"));
    const [[expired]] = await f.db.query("SELECT status,file_path FROM sales_export_jobs WHERE id=?", [first.id]);
    assert.deepEqual(expired, { status: "EXPIRED", file_path: "" });
    const [audit] = await f.db.query(
      "SELECT action,details FROM sales_audit_logs WHERE target_type='EXPORT_JOB' AND target_id=? ORDER BY id",
      [first.id]
    );
    assert.deepEqual(
      audit.map((r) => r.action),
      ["sales_export.created", "sales_export.completed", "sales_export.downloaded", "sales_export.expired"]
    );
    for (const row of audit) assert.deepEqual(Object.keys(row.details).sort(), ["filtersHash", "rowCount", "scope"]);
  }
);

native(
  "FR-116 expired attempts can be reclaimed but invalid filters, revoked permission and excess rows cannot publish",
  async (t) => {
    const f = await fixture(t);
    const first = await f.create();
    await f.db.execute(
      "UPDATE sales_export_jobs SET status='PROCESSING',lease_owner=?,lease_until=1,started_at=1 WHERE id=?",
      [randomUUID(), first.id]
    );
    const retry = await f.run(first.id);
    assert.equal(retry.status, "COMPLETED");
    assert.ok(Number(retry.started_at) > 1);
    const second = await f.create();
    await f.db.execute("UPDATE sales_export_jobs SET filters_hash=? WHERE id=?", ["b".repeat(64), second.id]);
    assert.equal((await f.run(second.id)).error_code, "SALES_INPUT_INVALID");
    const third = await f.create();
    f.service.maxRows = 0;
    assert.equal((await f.run(third.id)).error_code, "SALES_EXPORT_ROW_LIMIT_EXCEEDED");
    const last = await f.create();
    await f.db.execute("DELETE FROM role_permissions WHERE role_id=?", [f.roleId]);
    const denied = await f.run(last.id);
    assert.equal(denied.status, "FAILED");
    assert.equal(denied.error_code, "FORBIDDEN");
    assert.equal(denied.file_path, "");
    await assert.rejects(f.service.resolveDownload({ claims: f.claims, id: first.id }), { statusCode: 403 });
  }
);

native("FR-115 rechecks ownership, rejects symlinks and withholds files on failed download audit", async (t) => {
  const f = await fixture(t);
  const id = (await f.create()).id,
    row = await f.run(id);
  const args = { id, claims: f.claims };
  const name = "other-" + randomUUID().slice(0, 8);
  const other = await f.insert("users", {
    username: name,
    password_hash: "synthetic",
    display_name: name,
    created_at: f.now,
    updated_at: f.now,
  });
  await f.db.execute("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [other, f.roleId]);
  f.beforeParents.push(() => f.db.execute("DELETE FROM user_roles WHERE user_id=?", [other]));
  const foreign = { id, claims: { ...f.claims, actorId: other } };
  assert.equal((await f.service.list(foreign)).total, 0);
  await assert.rejects(f.service.get(foreign), { statusCode: 404 });
  await assert.rejects(f.service.resolveDownload(foreign), { statusCode: 404 });
  f.service.audit = {
    async record() {
      throw Error("audit unavailable");
    },
  };
  await assert.rejects(f.service.resolveDownload(args), { statusCode: 503 });
  const file = path.join(f.root, row.file_path);
  await rename(file, file + ".bak");
  await symlink(file + ".bak", file);
  await assert.rejects(f.service.resolveDownload(args), { statusCode: 503 });
  await f.db.execute("UPDATE sales_export_jobs SET expires_at=1 WHERE id=?", [id]);
  await f.scheduler.execute(f.scheduler.jobs.get("sales.fileRetention"));
  const [[durable]] = await f.db.query("SELECT file_path,status FROM sales_export_jobs WHERE id=?", [id]);
  assert.deepEqual(durable, { file_path: row.file_path, status: "COMPLETED" });
  assert.ok((await lstat(file + ".bak")).isFile());
});

native("FR-116 publish acknowledgement loss keeps the committed file and only one completion", async (t) => {
  const f = await fixture(t),
    job = await f.create();
  const withTransaction = f.database.withTransaction.bind(f.database);
  let lost = false;
  f.service.database = {
    async withTransaction(work, options) {
      let publish = false;
      const value = await withTransaction(async (tx) => {
        const execute = tx.execute.bind(tx);
        tx.execute = (sql, ...args) => {
          if (sql.startsWith("UPDATE sales_export_jobs SET status='COMPLETED'")) publish = true;
          return execute(sql, ...args);
        };
        return work(tx);
      }, options);
      if (publish) {
        lost = true;
        throw Object.assign(new Error("lost ack"), { code: "DATABASE_TRANSACTION_INDETERMINATE" });
      }
      return value;
    },
  };
  const row = await f.run(job.id);
  assert.equal(lost, true);
  assert.equal(row.status, "COMPLETED");
  assert.ok((await lstat(path.join(f.root, row.file_path))).isFile());
  const [actions] = await f.db.query(
    "SELECT action FROM sales_audit_logs WHERE target_id=? AND target_type='EXPORT_JOB' ORDER BY id",
    [job.id]
  );
  assert.deepEqual(
    actions.map((r) => r.action),
    ["sales_export.created", "sales_export.completed"]
  );
});

native("FR-114 stable equal sort values span batches, with no totals for mixed units", async (t) => {
  const f = await fixture(t);
  const mixedUom = await f.insert("item_uoms", {
    code: "kg-" + randomUUID().slice(0, 8),
    name: "Kilogram",
    status: "active",
    created_at: f.now,
    updated_at: f.now,
  });
  const mixedSku = await f.insert("item_skus", {
    item_id: f.itemId,
    sku_code: "mixed-" + randomUUID(),
    sku_name: "Mixed unit synthetic",
    status: "active",
    sellable: 1,
    inventory_tracked: 1,
    created_at: f.now,
    updated_at: f.now,
  });
  const mixedSkuUom = await f.insert("item_sku_uoms", {
    sku_id: mixedSku,
    uom_id: mixedUom,
    to_base_factor: 1,
    is_base: 1,
    is_default_sale: 1,
    created_at: f.now,
    updated_at: f.now,
  });
  const { salesOrder: mixed } = await new SalesOrderService(f).create({
    claims: f.claims,
    input: {
      eventId: randomUUID(),
      customerId: f.customerId,
      currencyCode: f.currency,
      fulfillmentWarehouseId: f.warehouseId,
      orderDate: f.time.fileDate(),
      lines: [
        { skuId: f.skuId, skuUomId: f.skuUomId, quantity: "10.000000", unitSellingPrice: "1.0000" },
        { skuId: mixedSku, skuUomId: mixedSkuUom, quantity: "2.000000", unitSellingPrice: "1.0000" },
      ],
    },
  });
  const job = await f.create({ view: "mine", sortBy: "customerCode", descending: false });
  const withTransaction = f.database.withTransaction.bind(f.database);
  let pages = 0;
  f.service.database = {
    withTransaction: (work, options) =>
      withTransaction(async (tx) => {
        const query = tx.query.bind(tx);
        tx.query = (sql, ...args) => {
          if (sql.includes(" AS value FROM sales_orders")) {
            pages++;
            sql = sql.replace(/LIMIT 500$/u, "LIMIT 1");
          }
          return query(sql, ...args);
        };
        return work(tx);
      }, options),
  };

  const row = await f.run(job.id);
  assert.equal(row.status, "COMPLETED");
  assert.equal(pages, 3);
  const csv = parse(await readFile(path.join(f.root, row.file_path)), { bom: true, columns: true });
  const expected = await new SalesInquiryService(f).list({ claims: f.claims, input: job.filters });
  assert.deepEqual(
    csv.map((r) => r.number),
    expected.items.map((r) => r.number)
  );
  assert.equal(csv.length, 2);
  assert.equal(csv[1].number, mixed.number);
  assert.equal(csv[0].orderedBaseQuantity, "10");
  for (const key of SALES_EXPORT_COLUMNS.slice(12)) assert.equal(csv[1][key], "");
});

native("FR-116 unknown publication and unsettled read retain the attempt for safe takeover", async (t) => {
  const f = await fixture(t),
    job = await f.create();
  const original = f.service.database;
  const withTransaction = original.withTransaction.bind(original);
  let unresolved = false;
  f.service.database = {
    withTransaction(work, options) {
      if (unresolved) throw Error("read unavailable");
      return withTransaction(async (tx) => {
        const execute = tx.execute.bind(tx);
        tx.execute = (sql, ...args) => {
          if (sql.startsWith("UPDATE sales_export_jobs SET status='COMPLETED'")) {
            unresolved = true;
            throw Object.assign(new Error("unknown"), { code: "DATABASE_TRANSACTION_INDETERMINATE" });
          }
          return execute(sql, ...args);
        };
        return work(tx);
      }, options);
    },
  };
  const pending = await f.run(job.id);
  assert.equal(unresolved, true);
  assert.equal(pending.status, "PROCESSING");
  const previous = path.join(f.root, String(job.id), pending.lease_owner + ".csv");
  assert.ok((await lstat(previous)).isFile());
  f.service.database = original;
  await f.db.execute("UPDATE sales_export_jobs SET lease_until=1 WHERE id=?", [job.id]);
  assert.equal((await f.run(job.id)).status, "COMPLETED");
  await assert.rejects(lstat(previous), { code: "ENOENT" });
});
