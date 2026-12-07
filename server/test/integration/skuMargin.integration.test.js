import assert from "node:assert/strict";
import test from "node:test";
import mysql from "mysql2/promise";
import { ExportSkuMarginHandler } from "../../src/handlers/reports/skuMarginHandlers.js";
import { readSkuMargin } from "../../src/modules/reports/skuMargin.js";
import { MySqlDatabaseService } from "../../src/services/mysqldatabase/MySqlDatabaseService.js";
import { arHttpFixture } from "../ar/arHttpFixture.js";
import { ADMIN_CONFIG, scratchDatabase } from "./supplierScratchDatabase.js";

const integration = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const dates = { dateFrom: "2026-11-01", dateTo: "2026-11-30" };

integration("SKU margin reconciles invoice, credit, issue, return and reversal values in one MySQL snapshot", async t => {
  const { name, connection } = await scratchDatabase(t);
  // Project the actual migrated column types, so a renamed or missing source column breaks the test.
  const columns = {
    ar_invoices: "id, currency_code, status, invoice_date",
    ar_invoice_lines: "id, invoice_id, shipment_line_id, sku_code_snapshot, quantity, line_amount",
    ar_credit_notes: "id, invoice_id, status, credit_date",
    ar_credit_note_lines: "credit_note_id, invoice_line_id, amount",
    shipment_issue_details: "id, shipment_line_id, inventory_movement_id",
    inventory_cost_entries: "movement_id, entry_kind, posted_at, value_delta_hkd",
    shipment_reversal_details: "reversal_id, shipment_issue_detail_id, inventory_reversal_movement_id",
    shipment_reversals: "id, status",
    customer_return_lines: "return_id, shipment_issue_detail_id, inventory_movement_id",
    customer_returns: "id, status"
  };
  for (const [table, fields] of Object.entries(columns)) {
    await connection.query("CREATE TABLE ?? AS SELECT " + fields + " FROM ??.?? WHERE FALSE", [table, process.env.DB_NAME, table]);
  }
  const pool = mysql.createPool({ ...ADMIN_CONFIG(), database: name });
  const db = new MySqlDatabaseService({ pool, config: { acquireTimeoutMs: 5000, queryTimeoutMs: 5000, transactionTimeoutMs: 10000 },
    context: { get: () => null, update: () => {} } });
  t.after(() => db.close());
  await connection.query(`
    INSERT INTO ar_invoices VALUES (1,'HKD','CONFIRMED','2026-11-01'),(2,'USD','CONFIRMED','2026-11-30'),
      (3,'HKD','VOID','2026-11-02'),(4,'HKD','CONFIRMED','2026-12-01');
    INSERT INTO ar_invoice_lines VALUES (10,1,20,'A',6,100.0123),(11,1,21,'A',2,15),(12,2,22,'A',3,30),
      (13,3,23,'VOID',1,10),(14,4,24,'LATER',1,10),(15,1,25,'B',1,8);
    INSERT INTO ar_credit_notes VALUES (1,1,'CONFIRMED','2026-11-02'),(2,1,'VOID','2026-11-02'),
      (3,2,'CONFIRMED','2026-11-30'),(4,1,'DRAFT','2026-11-02');
    INSERT INTO ar_credit_note_lines VALUES (1,10,8),(1,10,2),(2,10,90),(1,NULL,4),(3,NULL,2),(3,12,5),(4,10,1),(1,15,8);
    INSERT INTO shipment_issue_details VALUES (30,20,40),(31,20,41),(32,21,42),(33,21,43),(35,25,45);
    INSERT INTO shipment_reversals VALUES (50,'REVERSED');
    INSERT INTO shipment_reversal_details VALUES (50,30,60);
    INSERT INTO customer_returns VALUES (70,'POSTED'),(71,'DRAFT');
    INSERT INTO customer_return_lines VALUES (70,31,80),(71,31,81)
  `);
  const emptyLedger = await readSkuMargin(db, dates);
  assert.equal(emptyLedger.costStartDate, null);
  assert.ok(!emptyLedger.rows.some(row => row.kind === "sku"));
  const firstPosting = Date.parse("2026-10-31T16:10:00Z");
  await connection.query("INSERT INTO inventory_cost_entries VALUES ?", [[
    [40,"ISSUE",firstPosting,-30],[41,"ISSUE",firstPosting,-25],[42,"ISSUE",firstPosting,-4],
    [45,"ISSUE",firstPosting,-3],[60,"ISSUE_REVERSAL",firstPosting,5],[80,"CUSTOMER_RETURN",firstPosting,3],
    [81,"CUSTOMER_RETURN",firstPosting,2]
  ]]);
  let snapshotEstablished = false;
  const concurrent = { withTransaction: work => db.withTransaction(tx => work({
    async query(...args) {
      const result = await tx.query(...args);
      if (!snapshotEstablished) {
        // A separate, autocommitting connection confirms a credit after the first consistent read.
        await connection.query("UPDATE ar_credit_notes SET status='CONFIRMED' WHERE id=4");
        snapshotEstablished = true;
      }
      return result;
    }
  })) };
  const { rows, costStartDate } = await readSkuMargin(concurrent, dates);
  assert.equal(costStartDate, "2026-11-01");
  assert.equal(rows.length, 8);
  const row = (kind, sku = null, currency = "HKD") => rows.find(r => r.kind === kind && r.sku === sku && r.currency === currency);
  assert.deepEqual(row("sku","A"), { kind: "sku", sku: "A", currency: "HKD", quantity: "6", revenue: "90.0123",
    cost: "47.0000", profit: "43.0123", margin: "47.78" });
  assert.equal(row("sku","B").margin, null);
  assert.deepEqual([row("unknown","A").quantity, row("unknown","A").cost], ["2",null]);
  assert.deepEqual([row("foreign","A","USD").revenue, row("foreign","A","USD").profit], ["25.0000",null]);
  assert.equal(row("unallocated",null,"USD").revenue, "-2.0000");
  assert.equal(row("unallocated").revenue, "-4.0000");
  assert.equal(row("skuTotal").profit, "40.0123");
  assert.equal(row("companyTotal").profit, "36.0123");
  const filtered = await readSkuMargin(db, { ...dates, skuCode: "A" });
  assert.deepEqual(filtered.rows.map(r => r.kind), ["sku","unknown","foreign","skuTotal"]);
  assert.equal(filtered.rows[0].revenue, "89.0123");
  // Just below a rounding boundary. Rounding the division to eight decimals first gives 1.24%.
  await connection.query(`
    INSERT INTO ar_invoice_lines VALUES (16,1,26,'=SKU',1,1000000000);
    INSERT INTO shipment_issue_details VALUES (36,26,46);
    INSERT INTO inventory_cost_entries VALUES (46,'ISSUE',?,-987650000.0001)
  `, [firstPosting]);
  const exporter = new ExportSkuMarginHandler({ require: () => db });
  const exported = await exporter.execute({ input: { query: { ...dates, skuCode: "=SKU" } } });
  assert.ok(exported.buffer.toString("utf8").includes("已計毛利,'=SKU,HKD,1,1000000000.0000,987650000.0001,12349999.9999,1.23"));
  // r7: the credit and return belong to Dec 7 even though the invoice belongs to Dec 4.
  // The return lands just before the next HK midnight; the later shipment reversal lands exactly at midnight.
  await connection.query(`
    INSERT INTO ar_invoices VALUES (5,'HKD','CONFIRMED','2026-12-04'),(6,'HKD','CONFIRMED','2026-12-02');
    INSERT INTO ar_invoice_lines VALUES (17,5,27,'R7',4,60),(18,6,29,'PRE',2,20);
    INSERT INTO ar_credit_notes VALUES (5,5,'CONFIRMED','2026-12-07');
    INSERT INTO ar_credit_note_lines VALUES (5,17,15),(5,NULL,2);
    INSERT INTO shipment_issue_details VALUES (37,27,47),(38,28,48),(39,29,49);
    INSERT INTO customer_return_lines VALUES (70,37,82);
    INSERT INTO shipment_reversal_details VALUES (50,37,61),(50,39,62);
    INSERT INTO inventory_cost_entries VALUES (47,'ISSUE',?,-22.2857),(82,'CUSTOMER_RETURN',?,5.5714),
      (61,'ISSUE_REVERSAL',?,16.7143),(48,'ISSUE',?,-100),
      (49,'ISSUE',?,-12),(62,'ISSUE_REVERSAL',?,6)
  `, [Date.parse("2026-12-02T16:00:00Z"), Date.parse("2026-12-07T15:59:59.999Z"),
    Date.parse("2026-12-07T16:00:00Z"), Date.parse("2026-12-07T04:00:00Z"),
    Date.parse("2026-11-30T03:00:00Z"), Date.parse("2026-12-01T06:00:00Z")]);
  const daily = async (from, to = from, skuCode = "R7") => {
    const { rows } = await readSkuMargin(db, { dateFrom: from, dateTo: to, skuCode });
    return rows.map(({ kind, quantity, revenue, cost, profit, margin }) => [kind, quantity, revenue, cost, profit, margin]);
  };
  const expected = (...values) => ["sku", "skuTotal"].map(kind => [kind, ...values]);
  const noActivity = [["skuTotal","0","0.0000","0.0000","0.0000",null]];
  assert.deepEqual(await daily("2026-11-30","2026-12-01","PRE"), noActivity);
  assert.deepEqual(await daily("2026-12-02","2026-12-02","PRE"), expected("2","20.0000","6.0000","14.0000","70.00"));
  assert.deepEqual(await daily("2026-12-03"), noActivity);
  assert.deepEqual(await daily("2026-12-04"), expected("4","60.0000","22.2857","37.7143","62.86"));
  assert.deepEqual(await daily("2026-12-07"), expected("0","-15.0000","-5.5714","-9.4286",null));
  assert.deepEqual(await daily("2026-12-08"), expected("0","0.0000","-16.7143","16.7143",null));
  assert.deepEqual(await daily("2026-12-03","2026-12-07"), expected("4","45.0000","16.7143","28.2857","62.86"));
  const adjustmentDate = { dateFrom: "2026-12-07", dateTo: "2026-12-07" };
  const adjustment = (await readSkuMargin(db, adjustmentDate)).rows;
  assert.deepEqual(adjustment.map(r => [r.kind,r.revenue,r.cost]), [
    ["sku","-15.0000","-5.5714"],["unallocated","-2.0000",null],
    ["skuTotal","-15.0000","-5.5714"],["companyTotal","-17.0000","-5.5714"]
  ]);
  const adjustmentCsv = await exporter.execute({ input: { query: adjustmentDate } });
  assert.ok(adjustmentCsv.buffer.toString("utf8").includes("已計毛利,R7,HKD,0,-15.0000,-5.5714,-9.4286,—"));
  await assert.rejects(readSkuMargin(db, { ...dates, dateTo: "2027-11-02" }), { code: "REPORT_DATE_RANGE_INVALID" });
});

integration("both SKU margin endpoints require revenue and inventory permissions", async () => {
  const fixture = await arHttpFixture();
  const services = fixture.application.services;
  const subject = String(fixture.outsider.id);
  const version = await services.require("tokenRevocation").currentVersion(subject);
  for (const permissions of [["ar.view"], ["inventory.view"], ["ar.view","inventory.view"]]) {
    const token = await services.require("jwt").issue({ roles: fixture.outsider.claims.roles, permissions },
      { subject, version, authTime: Math.floor(Date.now() / 1000) });
    for (const suffix of ["", "/export"]) {
      const response = await fetch(fixture.url + "/api/v1/reports/sku-margin" + suffix + "?" + new URLSearchParams(dates),
        { headers: { authorization: "Bearer " + token } });
      assert.equal(response.status, permissions.length === 2 ? 200 : 403, await response.text());
    }
  }
});
