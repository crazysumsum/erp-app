import assert from "node:assert/strict";
import test from "node:test";
import { scheduleOrders } from "../../src/modules/hktvmall/orderSchedule.js";
import { ADMIN, scratchDatabase, runRunner } from "./supplierScratchDatabase.js";
import { createSupplierHarness } from "./supplierHttpHarness.js";
import { fakeMall, seedSettings } from "../hktvmall/fixture.js";
import { orderWorker, orderDetail, pageReply, detailReply } from "../hktvmall/orderFixture.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;

integrationTest(
  "HKTVmall operator queues signed pulls, reconciles partial pages and creates one Sales order per external ID",
  async (t) => {
    const mall = await fakeMall();
    t.after(mall.close);
    Object.assign(process.env, mall.env);
    const { name, connection: db } = await scratchDatabase(t);
    await runRunner(name);
    const h = createSupplierHarness("mallorder", { database: { ...ADMIN, database: name } });
    const worker = await orderWorker(name, db);
    try {
      await h.start();
      const operator = await h.makeUser("operator", ["hktvmall.view", "hktvmall.operation"]);
      const admin = await h.makeUser("admin", ["hktvmall.view", "hktvmall.settings", "hktvmall.log.view"]);
      const call = (user, path, body, device = true) =>
        h.send(
          user,
          { path: "/api/v1/hktvmall/" + path, method: body ? "POST" : "GET", authType: "jwt-device-password" },
          { body, device, password: path.startsWith("stores/") }
        );
      const input = await seedSettings(db);
      const saved = await call(admin, "stores/save", { ...input, secret: mall.secret });
      assert.equal(saved.status, 200, saved.code);
      const storeId = saved.json.data.store.id;
      const range = { storeId, start: Date.UTC(2026, 10, 11, 16), end: Date.UTC(2026, 10, 12, 16) };
      const pull = () => call(operator, "orders/pull", range);
      assert.equal((await pull()).status, 409);
      assert.equal((await call(admin, "stores/enable", { id: storeId, version: 1 })).status, 200);
      assert.equal((await call(admin, "orders/pull", range)).status, 403);
      assert.notEqual((await call(operator, "orders/pull", range, false)).status, 200);
      assert.equal((await call(operator, "orders/pull", { ...range, start: range.start - 7 * 86400000 })).status, 400);
      const first = await pull();
      assert.equal(first.status, 200, first.code);
      assert.equal((await pull()).status, 409);
      assert.equal(mall.calls.length, 1);
      const a = "H261112000001-H8888881",
        b = "H261112000002-H8888881",
        c = "H261112000003-H8888881";
      mall.responses.push(pageReply([a], 1, 2), pageReply([a, b, c], 2, 2), detailReply([orderDetail(a)], [{ orderId: b }]));
      await worker.pull();
      const list = async () => (await call(operator, "orders?storeId=" + storeId)).json.data;
      const initial = await list();
      const {
        runs: [run],
        orders
      } = initial;
      assert.equal(run.status, "PARTIAL", JSON.stringify(run));
      assert.equal(run.added, 3);
      assert.equal(run.failed, 2);
      assert.deepEqual(mall.calls[1].body, {
        orderDateStart: "2026-11-12 00:00:00",
        orderDateEnd: "2026-11-13 00:00:00",
        pageSize: 100,
        page: 1
      });
      assert.deepEqual(mall.calls[3].body, { subOrderNumbers: [a, b, c] });
      const accepted = orders.find((o) => o.number === a);
      assert.equal(accepted.status, "SUBMITTED", JSON.stringify(accepted));
      assert.equal(accepted.deliveryMethod, "merchant-delivery");
      assert.equal(accepted.orderedAt, range.start + 7200000);
      assert.equal(orders.filter((o) => o.code === "DETAIL_MISSING").length, 2);
      const rawPath = "orders/raw?storeId=" + storeId + "&orderId=" + accepted.id;
      assert.equal((await call(operator, rawPath)).status, 403);
      assert.deepEqual((await call(admin, rawPath)).json.data.items[0].payload, orderDetail(a));
      await worker.sales();
      await worker.pull();
      const created = (await list()).orders.find((o) => o.number === a);
      assert.equal(created.status, "ORDER_CREATED", JSON.stringify(created));
      assert.ok(created.salesNumber && created.completedAt);
      const [[sku]] = await db.query("SELECT sku_code FROM item_skus");
      assert.equal(sku.sku_code, "H8888881_S_SYNTH");
      await db.query("DELETE FROM hktvmall_order_raw WHERE order_id=?", [accepted.id]);
      const invalid = orderDetail(b, { deliveryMethod: "倉庫", consignmentEntries: [] });
      mall.responses.push(pageReply([a, b, c]), detailReply([invalid, orderDetail(c, { deliveryMethod: "x".repeat(41) })]));
      assert.equal((await pull()).status, 200);
      await worker.pull();
      const next = await list();
      assert.equal(next.runs[0].added, 0);
      assert.deepEqual(mall.calls.at(-1).body, { subOrderNumbers: [b, c] });
      const broken = next.orders.find((o) => o.number === b);
      assert.equal(broken.code, "EMPTY_ORDER");
      assert.equal(broken.deliveryMethod, "");
      assert.equal(next.orders.find((o) => o.number === c).deliveryMethod, "");
      const retry = { storeId, orderId: broken.id, attempt: broken.attempt };
      assert.equal((await call(operator, "orders/retry", retry)).status, 200);
      await worker.sales();
      await worker.pull();
      assert.equal((await call(operator, "orders/retry", retry)).status, 409);
      const final = await list();
      assert.equal(final.orders.filter((o) => o.status === "ORDER_CREATED").length, 2);
      assert.equal(final.orders.find((o) => o.number === b).attempt, 2);
      assert.equal((await db.query("SELECT COUNT(*) n FROM sales_orders"))[0][0].n, 2);
      assert.equal((await db.query("SELECT COUNT(*) n FROM item_skus"))[0][0].n, 1);
      assert.equal((await db.query("SELECT order_synced_through FROM hktvmall_stores"))[0][0].order_synced_through, null);
      assert.equal((await db.query("SELECT COUNT(*) n FROM hktvmall_job_runs WHERE trigger_type='AUTO'"))[0][0].n, 0);

      await t.test(
        "HKTVmall distinguishes upstream outages from five missing details, then permits operator recovery",
        async () => {
          const number = "H261112000004-H8888881";
          const row = async () => (await db.query("SELECT * FROM hktvmall_orders WHERE sub_order_number=?", [number]))[0][0];
          const onePull = async (...replies) => {
            mall.responses.push(...replies);
            assert.equal((await pull()).status, 200);
            await worker.pull();
            return (await list()).runs[0];
          };
          assert.equal((await onePull({ status: 401 }, { status: 401 })).code, "HTTP_401");
          assert.equal((await onePull(pageReply([number]), { status: 429 })).code, "RATE_LIMITED");
          assert.equal((await row()).detail_attempts, 0);
          await db.query("UPDATE hktvmall_orders SET detail_attempts=4 WHERE sub_order_number=?", [number]);
          assert.equal((await onePull(pageReply([number]), detailReply([]))).status, "PARTIAL");
          const rejected = await row();
          assert.equal(rejected.status, "FAILED");
          assert.equal(rejected.detail_attempts, 5);
          assert.equal(rejected.failure_code, "DETAIL_REJECTED");
          const calls = mall.calls.length;
          await worker.pull();
          assert.equal(mall.calls.length, calls);
          const [term] = await db.query(
            "INSERT INTO payment_terms (code,code_key,name,calculation_type,due_days,status,version,created_at,updated_at) VALUES ('NET30','NET30','Synthetic','NET_DAYS',30,'ACTIVE',1,1,1)"
          );
          await db.execute("UPDATE customers SET default_payment_term_id=? WHERE id=?", [term.insertId, input.customerId]);
          assert.equal((await call(operator, "orders/retry", { storeId, orderId: rejected.id, attempt: 1 })).status, 200);
          mall.responses.push(detailReply([orderDetail(number)]));
          await worker.pull();
          assert.equal((await row()).detail_attempts, 0);
          assert.equal((await row()).status, "SUBMITTED");
          await worker.sales();
          await db.execute("UPDATE hktvmall_orders SET failure_code='TECHNICAL_RETRY' WHERE id=?", [rejected.id]);
          await worker.pull();
          assert.equal((await row()).status, "SUBMITTED");
          await db.execute("UPDATE hktvmall_orders SET updated_at=updated_at-300001 WHERE id=?", [rejected.id]);
          await worker.pull();
          const done = await row();
          assert.equal(done.status, "ORDER_CREATED");
          assert.equal(done.attempt_no, 2);
          assert.equal(
            (await db.query("SELECT payment_term_id FROM sales_orders WHERE id=?", [done.sales_order_id]))[0][0]
              .payment_term_id,
            term.insertId
          );
          assert.equal(mall.calls.length, calls + 1);
          assert.equal((await pull()).status, 200);
          assert.equal((await call(admin, "stores/disable", { id: storeId, version: 2 })).status, 200);
          await worker.pull();
          assert.equal((await list()).runs[0].code, "STORE_DISABLED");
          assert.equal(mall.calls.length, calls + 1);
        }
      );
      await t.test("HKTVmall fences automatic pulls across workers and advances only fully read pages", async () => {
        const storeState = async () => (await db.query("SELECT * FROM hktvmall_stores WHERE id=?", [storeId]))[0][0];
        assert.equal((await call(operator, "stores")).json.data.autoPullEnabled, false);
        const action = { storeId, version: 4 };
        assert.equal((await call(admin, "stores/enable", { id: storeId, version: 3 })).status, 200);
        assert.equal((await call(admin, "orders/retry-all", action)).status, 403);
        assert.equal((await call(operator, "orders/retry-all", { ...action, version: 3 })).status, 409);
        assert.equal((await call(operator, "orders/retry-all", action)).status, 200);
        await worker.pull();
        assert.equal((await list()).orders.find((o) => o.number === b).attempt, 3);
        assert.equal((await storeState()).order_synced_through, null);
        await db.execute(
          "INSERT INTO hktvmall_job_runs (store_id,job_type,trigger_type,status,created_at,started_at) VALUES (?,'ORDER_PULL','MANUAL','RUNNING',1,1)",
          [storeId]
        );
        await worker.pull();
        assert.equal((await list()).runs[0].code, "INTERRUPTED");
        // Keep the unrelated waybill timer outside this order scheduler case.
        await db.execute("UPDATE hktvmall_stores SET next_waybill_pull_at=? WHERE id=?", [Date.now() + 3600000, storeId]);
        process.env.HKTVMALL_AUTO_PULL_ENABLED = "true";
        const firstWorker = await orderWorker(name, db);
        const otherWorker = await orderWorker(name, db);
        try {
          const count = mall.calls.length;
          mall.responses.push(pageReply([], 1, 0));
          await Promise.all([firstWorker.pull(), otherWorker.pull()]);
          await otherWorker.pull();
          assert.equal(mall.calls.length, count + 1);
          const firstRun = (await list()).runs[0];
          assert.equal(firstRun.source, "AUTO");
          assert.equal(firstRun.status, "SUCCEEDED", JSON.stringify(firstRun));
          assert.equal(firstRun.end - firstRun.start, 180 * 60000);
          assert.equal((await storeState()).order_synced_through, firstRun.end);
          const through = firstRun.end - 48 * 3600000;
          await db.execute("UPDATE hktvmall_stores SET next_order_pull_at=0,order_synced_through=? WHERE id=?", [
            through,
            storeId
          ]);
          mall.responses.push(pageReply([a], 1, 2), { status: 503 });
          await firstWorker.pull();
          const failed = (await list()).runs[0];
          assert.equal(failed.code, "HTTP_503");
          assert.equal(failed.start, through - 600000);
          assert.equal(failed.end - failed.start, 86400000);
          assert.equal((await storeState()).order_synced_through, through);
          const info = (await call(operator, "stores")).json.data.stores[0];
          assert.equal(info.failures, 1);
          assert.ok(info.lastSuccess);
          await db.execute("UPDATE hktvmall_stores SET next_order_pull_at=0 WHERE id=?", [storeId]);
          mall.responses.push(pageReply([a]));
          await otherWorker.pull();
          const advanced = await storeState();
          assert.equal(advanced.order_synced_through, failed.end);
          assert.equal((await call(operator, "stores")).json.data.stores[0].failures, 0);
          assert.ok(advanced.next_order_pull_at <= Date.now() + 60000);
          assert.equal((await call(admin, "stores/disable", { id: storeId, version: 4 })).status, 200);
          await db.execute("UPDATE hktvmall_stores SET next_order_pull_at=0 WHERE id=?", [storeId]);
          await firstWorker.pull();
          assert.equal(mall.calls.length, count + 4);
        } finally {
          await firstWorker.close();
          await otherWorker.close();
          process.env.HKTVMALL_AUTO_PULL_ENABLED = "false";
        }
      });
      await t.test("HKTVmall stops paging when a store changes or is disabled during a pull", async () => {
        assert.equal((await call(admin, "stores/enable", { id: storeId, version: 5 })).status, 200);
        for (const [enabled, code] of [[1, "STORE_CHANGED"], [0, "STORE_DISABLED"]]) {
          const count = mall.calls.length;
          mall.responses.push({
            ...pageReply([a], 1, 2),
            beforeReply: () =>
              db.execute("UPDATE hktvmall_stores SET is_enabled=?,version=version+1 WHERE id=?", [enabled, storeId])
          });
          assert.equal((await pull()).status, 200);
          await worker.pull();
          const run = (await list()).runs[0];
          assert.equal(run.status, "FAILED");
          assert.equal(run.code, code);
          assert.equal(mall.calls.length, count + 1);
        }
      });
      await t.test("HKTVmall leaves fetched orders untouched while their store is disabled", async () => {
        const [order] = await db.execute(
          `INSERT INTO hktvmall_orders (store_id,sub_order_number,status,first_fetched_at,created_at,updated_at)
           VALUES (?,'H261112009999-H8888881','DETAIL_FETCHED',1,1,1)`,
          [storeId]
        );
        const count = mall.calls.length;
        await worker.pull();
        const [[row]] = await db.query("SELECT status,failure_code,updated_at FROM hktvmall_orders WHERE id=?", [
          order.insertId
        ]);
        assert.deepEqual(row, { status: "DETAIL_FETCHED", failure_code: "", updated_at: 1 });
        assert.equal(mall.calls.length, count);
      });
      await t.test("HKTVmall rejects a stale scheduler claim after the first pull finishes", async (t) => {
        process.env.HKTVMALL_AUTO_PULL_ENABLED = "true";
        t.after(() => {
          process.env.HKTVMALL_AUTO_PULL_ENABLED = "false";
        });
        const auto = await orderWorker(name, db);
        t.after(auto.close);
        await db.execute(
          "UPDATE hktvmall_stores SET is_enabled=1,next_order_pull_at=0,order_synced_through=NULL WHERE id=?",
          [storeId]
        );
        const now = Date.now();
        const signal = new AbortController().signal;
        const delayed = {
          async query(...args) {
            const due = await h.db.query(...args);
            // Complete a competing tick before this one can claim its snapshot of due stores.
            await scheduleOrders(h.db, now, signal);
            mall.responses.push(pageReply([], 1, 0));
            await auto.pull();
            return due;
          },
          withTransaction: h.db.withTransaction.bind(h.db)
        };
        await scheduleOrders(delayed, now + 1, signal);
        const [runs] = await db.query(
          "SELECT status FROM hktvmall_job_runs WHERE store_id=? AND trigger_type='AUTO' AND created_at>=?",
          [storeId, now]
        );
        assert.deepEqual(runs, [{ status: "SUCCEEDED" }]);
      });
      assert.ok(mall.calls.every((c) => c.valid));
    } finally {
      await worker.close();
      await h.stop();
    }
  }
);
