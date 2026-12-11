import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createSupplierHarness } from "../integration/supplierHttpHarness.js";
import { ADMIN, runRunner, scratchDatabase } from "../integration/supplierScratchDatabase.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const termRoute = { method: "POST", path: "/api/v1/business-master/payment-terms", idempotent: true };
const permissions = ["business_master.view", "business_master.mgmt"];

function immediate(code) {
  return { code, name: code, description: "", calculationType: "IMMEDIATE", dueDays: null };
}

// A private migrated schema keeps native database failure injection away from concurrent suites.
async function withCatalogue(t, work) {
  const { name, connection } = await scratchDatabase(t);
  await runRunner(name);
  const h = createSupplierHarness("bm-evidence", { database: { database: name, ...ADMIN } });
  try {
    await h.start();
    await work(h, connection);
  } finally {
    await h.stop();
  }
}

nativeTest("BM-b failure to insert an audit row rolls back the catalogue command and preserves its response request ID", async t => {
  await withCatalogue(t, async (h, db) => {
    const actor = await h.makeUser("editor", permissions);
    const body = immediate("AUDIT-FAIL");
    await db.query("CREATE TRIGGER fail_bm_audit BEFORE INSERT ON business_master_audit_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture audit failure'");
    const rejected = await h.send(actor, termRoute, { body });
    assert.equal(rejected.status, 500);
    assert.ok(rejected.headers.get("x-request-id"));
    assert.equal(rejected.json.meta.requestId, rejected.headers.get("x-request-id"));
    assert.doesNotMatch(rejected.text, /fixture audit failure/i);
    assert.deepEqual((await db.execute("SELECT id FROM payment_terms WHERE code_key=?", [body.code]))[0], []);
    assert.deepEqual((await db.execute("SELECT id FROM business_master_audit_logs WHERE actor_user_id=?", [actor.userId]))[0], []);
    await db.query("DROP TRIGGER fail_bm_audit");
    assert.equal((await h.send(actor, termRoute, { body })).status, 201);
  });
});

nativeTest("NFR-004 a failed historical payment term read preserves the supplier reference and recovers the inactive term on retry", async t => {
  await withCatalogue(t, async (h, db) => {
    const viewer = await h.makeUser("viewer", ["supplier.view"]);
    const id = await h.seedSupplier("HIST-BM", "Historical catalogue fixture");
    const [term] = await db.execute("INSERT INTO payment_terms (code,code_key,name,calculation_type,due_days,status,version,created_at,updated_at) VALUES ('HIST','HIST','Historical net 7','NET_DAYS',7,'INACTIVE',1,?,?)", [Date.now(), Date.now()]);
    await db.execute("UPDATE suppliers SET default_payment_term_id=? WHERE id=?", [term.insertId, id]);
    const detail = () => h.send(viewer, h.route("GET /api/v1/suppliers/:id"), { ids: { id } });
    const original = await detail();
    assert.equal(original.status, 200);
    assert.equal(original.json.data.defaultPaymentTerm.status, "INACTIVE");
    await db.query("RENAME TABLE payment_terms TO held_historical_terms");
    try {
      const failed = await detail();
      assert.ok(failed.status >= 500 && failed.status < 600, String(failed.status));
      assert.ok(failed.json.error.code);
      assert.equal(failed.json.data, undefined);
      const [[stored]] = await db.execute("SELECT default_payment_term_id FROM suppliers WHERE id=?", [id]);
      assert.equal(Number(stored.default_payment_term_id), Number(term.insertId));
    } finally {
      await db.query("RENAME TABLE held_historical_terms TO payment_terms");
    }
    const restored = await detail();
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.json.data.defaultPaymentTerm, original.json.data.defaultPaymentTerm);
  });
});

nativeTest("FW-b the MySQL idempotency store isolates the same key by authenticated user and route", async t => {
  await withCatalogue(t, async h => {
    const first = await h.makeUser("first", permissions);
    const second = await h.makeUser("second", permissions);
    const key = randomUUID();
    const send = (actor, route, body) => h.send(actor, route, { body, idempotencyKey: key });
    const firstBody = immediate("SCOPE-FIRST"), secondBody = immediate("SCOPE-SECOND");
    const one = await send(first, termRoute, firstBody);
    const two = await send(second, termRoute, secondBody);
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    assert.notEqual(one.json.data.id, two.json.data.id);
    const calcRoute = { ...termRoute, path: termRoute.path + "/" + one.json.data.id + "/calculate" };
    const calculation = { baseDate: "2026-11-30", expectedVersion: 1 };
    const calculated = await send(first, calcRoute, calculation);
    assert.equal(calculated.status, 200);
    assert.equal(calculated.json.data.dueDate, calculation.baseDate);
    for (const [actor, route, body, previous] of [[first, termRoute, firstBody, one], [second, termRoute, secondBody, two], [first, calcRoute, calculation, calculated]]) {
      assert.notEqual(previous.headers.get("idempotency-replayed"), "true");
      const replay = await send(actor, route, body);
      assert.equal(replay.status, previous.status);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.deepEqual(replay.json.data, previous.json.data);
    }
  });
});

nativeTest("FW-a a registered job resumes on the next real timer tick after a failure in the same runtime", { timeout: 15000 }, async t => {
  const h = createSupplierHarness("fw-schedule");
  t.after(() => h.stop());
  await h.start();
  const scheduler = h.application.services.require("scheduler");
  const retried = Promise.withResolvers();
  const name = "evidence.retry";
  let attempts = 0;
  class RetryJob {
    static jobs = [{ name, method: "run", scope: "instance", runOnStart: true, intervalMs: 100, timeoutMs: 2000 }];
    async run() {
      attempts += 1;
      if (attempts === 1) throw new Error("planned first-tick failure");
      retried.resolve(scheduler.stats.get(name).failures);
    }
  }
  scheduler.register(new RetryJob());
  assert.equal(await retried.promise, 1);
  assert.equal(attempts, 2);
});
