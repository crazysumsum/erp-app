import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import mysql from "mysql2/promise";
import { readFulfillmentBacklog } from "../../src/modules/fulfillment/fulfillmentBacklog.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

async function fixture(t) {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), socketPath: process.env.DB_SOCKET_PATH,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  t.after(() => db.end());
  await db.query(`CREATE TEMPORARY TABLE shipments (
    status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    last_business_updated_at BIGINT UNSIGNED NOT NULL,
    INDEX idx_shipment_archive(status, last_business_updated_at)
  )`);
  return db;
}

integrationTest("Fulfillment backlog reports empty states without inventing a wait", async t => {
  const db = await fixture(t);
  assert.deepEqual(await readFulfillmentBacklog(db), {
    SHIPPING: { count: 0, oldestWaitMs: null }, REVERSING: { count: 0, oldestWaitMs: null }
  });
});

integrationTest("Fulfillment backlog separates active states and measures the oldest wait at DB time", async t => {
  const db = await fixture(t);
  await db.query("SET timestamp = 1700000000.123");
  await db.query(`INSERT INTO shipments VALUES
    ('SHIPPING',1700000000122),('SHIPPING',1699999700123),('REVERSING',1700000000123),
    ('SHIPPED',1),('REVERSED',1),('DRAFT',1),('CANCELLED',1)`);
  assert.deepEqual(await readFulfillmentBacklog(db), {
    SHIPPING: { count: 2, oldestWaitMs: 300000 }, REVERSING: { count: 1, oldestWaitMs: 0 }
  });
});

test("Fulfillment backlog CLI redacts a read failure and never reports false zeroes", async () => {
  const script = fileURLToPath(new URL("../../scripts/fulfillmentBacklog.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script], {
    env: { DB_USER: "erp_recon", DB_PASSWORD: "synthetic-private", DB_NAME: "synthetic_private",
      DB_SOCKET_PATH: "/dev/null/unavailable.sock" }
  }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.equal(error.stderr, '{"code":"FULFILLMENT_BACKLOG_UNAVAILABLE"}\n');
    return true;
  });
});
