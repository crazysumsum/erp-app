import assert from "node:assert/strict";
import test from "node:test";
import { lookupTrackingNumber } from "../../src/modules/hktvmall/tracking.js";
import { scheduleWaybills } from "../../src/modules/hktvmall/orderSchedule.js";
import { ADMIN, scratchDatabase, runRunner } from "./supplierScratchDatabase.js";
import { createSupplierHarness } from "./supplierHttpHarness.js";
import { fakeMall, seedSettings } from "../hktvmall/fixture.js";
import { orderWorker, orderDetail, detailReply } from "../hktvmall/orderFixture.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const documentReply = (label) => ({ body: { code: "success", data: "<p>" + label + "</p>" } });

integrationTest("HKTVmall keeps single waybills distinct from refreshed print batches and restricts access", async (t) => {
  const mall = await fakeMall();
  t.after(mall.close);
  Object.assign(process.env, mall.env);
  const { name, connection: db } = await scratchDatabase(t);
  await runRunner(name);
  const h = createSupplierHarness("mallbill", { database: { database: name, ...ADMIN } });
  const worker = await orderWorker(name, db);
  try {
    await h.start();
    const admin = await h.makeUser("manager", ["hktvmall.view", "hktvmall.settings"]);
    const operator = await h.makeUser("operator", ["hktvmall.view", "hktvmall.operation"]);
    const call = (user, path, body) =>
      h.send(
        user,
        { path: "/api/v1/hktvmall/" + path, method: body ? "POST" : "GET", authType: "jwt-device-password" },
        { body, password: path.startsWith("stores/") }
      );
    const settings = await seedSettings(db);
    const save = await call(admin, "stores/save", { ...settings, secret: mall.secret });
    assert.equal(save.status, 200, save.code);
    const storeId = save.json.data.store.id;
    assert.equal((await call(admin, "stores/enable", { id: storeId, version: 1 })).status, 200);
    const now = Date.now(),
      day = 86400000;
    const numbers = ["H261112010001-H8888881", "H261112010002-H8888881"];
    for (const number of numbers)
      await db.execute(
        "INSERT INTO hktvmall_orders (store_id,sub_order_number,consignment_code,tracking_id,status,platform_order_at,first_fetched_at,created_at,updated_at) VALUES (?,?,'321','OLD','ORDER_CREATED',?,?,?,?)",
        [storeId, number, now - 60000, now, now, now]
      );
    const range = { storeId, start: now - day, end: now };
    const rows = async () => (await db.query("SELECT * FROM hktvmall_orders ORDER BY id"))[0];
    const history = async () => (await call(operator, "orders?storeId=" + storeId)).json.data.runs;
    const refresh = (prefix) => detailReply(numbers.map((n, i) => orderDetail(n, { trackingId: prefix + i })));
    const read = (user, id) => call(user, "orders/waybill?storeId=" + storeId + "&id=" + id);
    const refetch = (orderId) => call(operator, "orders/refetch", { storeId, orderId, attempt: 1 });
    const generate = () => call(operator, "orders/print", { ...range, onlyUnprinted: true });
    assert.equal((await call(admin, "orders/waybills", range)).status, 403);
    assert.equal((await call(operator, "orders/waybills", range)).status, 200);
    assert.equal((await call(operator, "orders/waybills", range)).status, 409);
    mall.responses.push(refresh("S"), documentReply("First"), documentReply("Second"));
    await worker.pull();
    const singles = await rows();
    assert.equal((await history())[0].succeeded, 2);
    assert.equal(singles[0].waybill_tracking_id, "S0");
    assert.equal(singles[1].waybill_tracking_id, "S1");
    assert.notEqual(singles[0].waybill_id, singles[1].waybill_id);
    assert.equal((await read(admin, singles[0].waybill_id)).status, 403);
    assert.equal((await read(operator, singles[0].waybill_id)).json.data.html, "<p>First</p>");
    const queued = await generate();
    assert.equal(queued.status, 200, queued.code);
    mall.responses.push(refresh("P"), documentReply("Batch"));
    await worker.pull();
    assert.deepEqual(mall.calls.at(-1).body, { suborderNumbers: numbers.join(","), waybill: "P0,P1", paperSize: "A5" });
    const printed = await rows();
    assert.deepEqual(
      printed.map((o) => o.waybill_id),
      singles.map((o) => o.waybill_id)
    );
    assert.equal(printed[0].tracking_id, "P0");
    await t.test("HKTVmall suggests only a unique valid current tracking number in the caller transaction", async () => {
      await db.beginTransaction();
      try {
        await db.execute("UPDATE hktvmall_orders SET sales_order_id=101 WHERE id=?", [printed[0].id]);
        await db.execute("UPDATE hktvmall_orders SET sales_order_id=102 WHERE id=?", [printed[1].id]);
        assert.equal(await lookupTrackingNumber(db, 101), "P0");
        assert.equal(await lookupTrackingNumber(db, 102), "P1");
        assert.equal(await lookupTrackingNumber(db, 103), null);
        await db.execute("UPDATE hktvmall_orders SET tracking_id='X,Y' WHERE id=?", [printed[0].id]);
        assert.equal(await lookupTrackingNumber(db, 101), null);
        await db.execute("UPDATE hktvmall_orders SET sales_order_id=102,tracking_id='P0' WHERE id=?", [printed[0].id]);
        assert.equal(await lookupTrackingNumber(db, 102), null);
      } finally {
        await db.rollback();
      }
    });
    assert.ok(printed.every((o) => o.waybill_printed_at));
    const path = "orders/documents?storeId=" + storeId + "&runId=" + queued.json.data.runId;
    assert.equal((await call(admin, path)).status, 403);
    const [batch] = (await call(operator, path)).json.data.items;
    assert.equal(batch.numbers, numbers.join(","));
    assert.equal(batch.orderCount, 2);
    assert.equal((await read(operator, batch.id)).json.data.html, "<p>Batch</p>");
    assert.equal((await call(operator, "orders/waybill?storeId=999&id=" + batch.id)).status, 404);
    const calls = mall.calls.length;
    assert.equal((await generate()).status, 200);
    await worker.pull();
    assert.equal(mall.calls.length, calls);
    assert.equal((await history())[0].found, 0);
    assert.ok(
      !(
        await db.query("SELECT response_body FROM hktvmall_api_logs WHERE waybill_id=?", [batch.id])
      )[0][0].response_body.includes("<p>")
    );

    await t.test("HKTVmall retries only rejected automatic labels and refreshes tracking before recovery", async () => {
      await db.execute("UPDATE hktvmall_stores SET next_order_pull_at=? WHERE id=?", [now + day, storeId]);
      await db.execute("UPDATE hktvmall_orders SET waybill_status='NONE',waybill_id=NULL,waybill_attempts=4 WHERE id=?", [
        singles[0].id
      ]);
      await worker.pull();
      assert.equal(mall.calls.length, calls);
      process.env.HKTVMALL_AUTO_PULL_ENABLED = "true";
      const auto = await orderWorker(name, db);
      try {
        mall.responses.push(refresh("R"), { status: 429 });
        await auto.pull();
        assert.equal((await rows())[0].waybill_attempts, 4);
        assert.equal((await history())[0].code, "RATE_LIMITED");
        await db.execute("UPDATE hktvmall_stores SET next_waybill_pull_at=0");
        mall.responses.push(refresh("N"), { body: { code: "fail", message: "Synthetic private text" } });
        await auto.pull();
        assert.equal((await rows())[0].waybill_status, "FAILED");
        assert.equal((await rows())[0].waybill_attempts, 5);
        assert.equal(mall.calls.at(-1).body.waybill, "N0");
        await db.execute("UPDATE hktvmall_stores SET next_waybill_pull_at=0");
        await auto.pull();
        assert.equal(mall.calls.length, calls + 4);
        mall.responses.push(refresh("M"), documentReply("Recovered"), documentReply("New"));
        assert.equal((await call(operator, "orders/waybills", range)).status, 200);
        await auto.pull();
        const recovered = (await rows())[0];
        assert.equal(recovered.waybill_attempts, 0);
        assert.equal(recovered.waybill_tracking_id, "M0");
        assert.equal(recovered.waybill_status, "FETCHED");
        assert.equal((await read(operator, singles[0].waybill_id)).json.data.html, "<p>First</p>");
      } finally {
        await auto.close();
        process.env.HKTVMALL_AUTO_PULL_ENABLED = "false";
      }
    });
    await t.test(
      "HKTVmall purges expired private data and run history without losing permanent order identity",
      async (t) => {
        const oldest = now - 15 * day;
        const current = (await rows())[0];
        await db.execute("UPDATE hktvmall_waybills SET fetched_at=? WHERE id=?", [oldest, current.waybill_id]);
        await db.execute("UPDATE hktvmall_api_logs SET called_at=? WHERE waybill_id=?", [oldest, current.waybill_id]);
        const [job] = await db.execute(
          "INSERT INTO hktvmall_job_runs (store_id,job_type,trigger_type,status,created_at) VALUES (?,'ORDER_PULL','MANUAL','FAILED',?)",
          [storeId, now - 91 * day]
        );
        const [failed] = await db.execute(
          "INSERT INTO hktvmall_orders (store_id,sub_order_number,status,first_fetched_at,created_at,updated_at) VALUES (?,'H261112010003-H8888881','FAILED',?,?,?)",
          [storeId, oldest, oldest, oldest]
        );
        await db.execute(
          "INSERT INTO hktvmall_order_raw (order_id,store_id,payload,payload_sha256,fetched_at) VALUES (?,?,JSON_OBJECT(),SHA2('{}',256),?)",
          [failed.insertId, storeId, oldest]
        );
        await t.test("HKTVmall refuses to refetch a failed order while its raw data exists", async () => {
          const result = await refetch(failed.insertId);
          assert.equal(result.status, 409);
          assert.equal(result.code, "HKTVMALL_REFETCH_CONFLICT");
        });
        await worker.purge();
        assert.equal((await db.query("SELECT COUNT(*) n FROM hktvmall_job_runs WHERE id=?", [job.insertId]))[0][0].n, 0);
        assert.equal(
          (await db.query("SELECT COUNT(*) n FROM hktvmall_api_logs WHERE waybill_id=?", [current.waybill_id]))[0][0].n,
          0
        );
        assert.equal((await db.query("SELECT COUNT(*) n FROM hktvmall_order_raw"))[0][0].n, 0);
        const retained = await rows();
        assert.equal(retained.length, 3);
        assert.equal(retained[0].waybill_id, null);
        assert.equal(retained[0].status, "ORDER_CREATED");
        assert.equal((await read(operator, batch.id)).status, 200);
        assert.equal((await refetch(current.id)).status, 409);
        assert.equal((await refetch(failed.insertId)).status, 200);
        assert.equal((await rows())[2].attempt_no, 2);
        mall.responses.push(detailReply([orderDetail("H261112010003-H8888881")]));
        await worker.pull();
        assert.equal((await rows())[2].status, "SUBMITTED");
        assert.equal((await refetch(failed.insertId)).status, 409);
      }
    );
    // Keep only the first order in the manual selection window.
    await db.execute("UPDATE hktvmall_orders SET platform_order_at=? WHERE id=?", [now - 2 * day, singles[1].id]);
    await db.execute("UPDATE hktvmall_orders SET waybill_status='NONE',waybill_attempts=2 WHERE id=?", [singles[0].id]);
    const manual = async (detail, ...replies) => {
      const count = mall.calls.length;
      assert.equal((await call(operator, "orders/waybills", range)).status, 200);
      mall.responses.push(detailReply([orderDetail(numbers[0], detail)]), ...replies);
      await worker.pull();
      const [run] = await history();
      assert.equal(run.failed, 1);
      assert.equal(run.code, "WAYBILL_INCOMPLETE");
      assert.equal(mall.calls.length, count + 1 + replies.length);
      assert.deepEqual(mall.calls[count].body.subOrderNumbers, [numbers[0]]);
      return (await rows())[0];
    };
    await t.test("HKTVmall does not count a manual waybill rejection as an automatic attempt", async () => {
      const order = await manual({ trackingId: "MANUAL" }, { body: { code: "fail" } });
      assert.equal(mall.calls.at(-1).body.waybill, "MANUAL");
      assert.equal(order.waybill_attempts, 2);
      assert.equal(order.waybill_status, "NONE");
    });
    await t.test("HKTVmall ignores tracking from a different consignment", async () => {
      const previous = (await rows())[0].tracking_id;
      const order = await manual({ consignmentCode: "654", trackingId: "OTHER" });
      assert.equal(order.tracking_id, previous);
    });
    await t.test("HKTVmall does not send a tracking ID containing a comma", async () => {
      const order = await manual({ trackingId: "ONE,TWO" });
      assert.equal(order.tracking_id, null);
    });
    await t.test("HKTVmall stops queued automatic waybills when automatic pulls are switched off", async () => {
      await db.execute("UPDATE hktvmall_stores SET next_waybill_pull_at=0 WHERE id=?", [storeId]);
      await scheduleWaybills(h.db, Date.now(), new AbortController().signal);
      const [queued] = await history();
      assert.equal(queued.kind, "WAYBILL_PULL");
      assert.equal(queued.source, "AUTO");
      assert.equal(queued.status, "QUEUED");
      const count = mall.calls.length;
      await worker.pull();
      const [stopped] = await history();
      assert.equal(stopped.id, queued.id);
      assert.equal(stopped.status, "FAILED");
      assert.equal(stopped.code, "AUTO_DISABLED");
      assert.equal(mall.calls.length, count);
    });
    await t.test("HKTVmall preserves the attempt when refetching a DETAIL_FETCHED order", async () => {
      const [order] = await db.execute(
        `INSERT INTO hktvmall_orders (store_id,sub_order_number,status,first_fetched_at,created_at,updated_at)
         VALUES (?,'H261112010004-H8888881','DETAIL_FETCHED',?,?,?)`,
        [storeId, now, now, now]
      );
      assert.equal((await refetch(order.insertId)).status, 200);
      const [[row]] = await db.query("SELECT status,attempt_no FROM hktvmall_orders WHERE id=?", [order.insertId]);
      assert.deepEqual(row, { status: "DISCOVERED", attempt_no: 1 });
    });
  } finally {
    await worker.close();
    await h.stop();
  }
});
