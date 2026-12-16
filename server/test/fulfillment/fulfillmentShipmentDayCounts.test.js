import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import mysql from "mysql2/promise";
import { shipmentDay, readShipmentDayCounts } from "../../scripts/fulfillmentShipmentDayCounts.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const zone = "Asia/Hong_Kong";

async function fixture(t) {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), socketPath: process.env.DB_SOCKET_PATH,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  t.after(() => db.end());
  await db.query(`CREATE TEMPORARY TABLE shipments (
    shipment_date DATE, status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, reversed_at BIGINT
  )`);
  return db;
}

test("Shipment day counts require a valid Hong Kong calendar day", () => {
  assert.equal(shipmentDay("2028-02-29", zone), "2028-02-29");
  assert.equal(shipmentDay("2027-01-01", zone), "2027-01-01");
  for (const value of [undefined, "", "2026-02-29", "2026-12-31T16:00:00Z"]) {
    assert.throws(() => shipmentDay(value, zone));
  }
  assert.throws(() => shipmentDay("2027-01-01", "UTC"));
});

nativeTest("Shipment day counts group later reversals by original shipment date and exclude nonfinal work", async t => {
  const db = await fixture(t);
  const nextMidnight = Date.parse("2026-12-31T16:00:00Z");
  await db.query(`INSERT INTO shipments VALUES
    ('2026-12-31','SHIPPED',NULL), ('2026-12-31','SHIPPED',NULL),
    ('2026-12-31','REVERSED',?), ('2026-12-31','REVERSING',NULL),
    ('2026-12-31','SHIPPING',NULL), (NULL,'DRAFT',NULL), (NULL,'CANCELLED',NULL),
    ('2027-01-01','SHIPPED',NULL)`, [nextMidnight]);
  assert.deepEqual(await readShipmentDayCounts(db, "2026-12-31"), { SHIPPED: 2, REVERSED: 1 });
  assert.deepEqual(await readShipmentDayCounts(db, "2027-01-01"), { SHIPPED: 1, REVERSED: 0 });
});

nativeTest("Shipment day counts distinguish an empty day from a redacted CLI read failure", async t => {
  const db = await fixture(t);
  assert.deepEqual(await readShipmentDayCounts(db, "2027-01-01"), { SHIPPED: 0, REVERSED: 0 });
  const script = fileURLToPath(new URL("../../scripts/fulfillmentShipmentDayCounts.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script, "2027-01-01"], {
    env: { APP_TIME_ZONE: zone, DB_USER: "erp_recon", DB_PASSWORD: "synthetic-private",
      DB_NAME: "synthetic_private", DB_SOCKET_PATH: "/dev/null/unavailable.sock" }
  }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.equal(error.stderr, '{"code":"SHIPMENT_DAY_COUNTS_UNAVAILABLE"}\n');
    return true;
  });
});
