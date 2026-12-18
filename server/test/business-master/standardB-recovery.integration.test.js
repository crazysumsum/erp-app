import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { createBusinessMasterAdminService } from "../../src/modules/businessMaster/businessMasterFactory.js";
import { MySqlDatabaseService } from "../../src/services/mysqldatabase/MySqlDatabaseService.js";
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

nativeTest("fifth window catalogue edits, impact confirmation and caller-owned projections use native MySQL", async t => {
  await withCatalogue(t, async (h, db) => {
    const actor = await h.makeUser("fifth", permissions);
    const provider = h.application.services.require("businessMaster").provider;
    async function send(method, path, body) {
      const headers = { authorization: "Bearer " + actor.token };
      if (body) Object.assign(headers, { "content-type": "application/json", "idempotency-key": randomUUID() });
      const response = await fetch(h.url + path, { method, headers, body: JSON.stringify(body) });
      const text = await response.text();
      const json = JSON.parse(text);
      return { status: response.status, json, text, code: json.error?.code };
    }
    const root = "/api/v1/business-master";
    const currencies = root + "/currencies";
    const terms = root + "/payment-terms";
    const currency = { code: "BWP", name: "Fifth currency", decimalPlaces: 2 };
    const term = { ...immediate("FIFTH-" + "T".repeat(44)), name: "N".repeat(100), description: "D".repeat(500) };
    const c = await send("POST", currencies, currency);
    const p = await send("POST", terms, term);
    assert.equal(c.status, 201, c.text);
    assert.equal(p.status, 201, p.text);
    const currencyPath = currencies + "/" + currency.code;
    const termPath = terms + "/" + p.json.data.id;
    assert.equal((await send("POST", currencies, currency)).status, 409);
    assert.equal((await send("POST", terms, { ...term, code: "Ｆ" + term.code.slice(1).toLowerCase() })).status, 409);
    async function counts() {
      const [[row]] = await db.query("SELECT (SELECT COUNT(*) FROM payment_terms) AS terms, (SELECT COUNT(*) FROM business_master_audit_logs) AS audit");
      return row;
    }
    const beforeValidation = await counts();
    for (const invalid of [{ code: term.code + "X" }, { name: term.name + "N" }, { description: term.description + "D" }, { extra: true }]) {
      assert.equal((await send("POST", terms, { ...term, ...invalid })).status, 400);
    }
    assert.equal((await send("GET", terms + "?sort=unsupported")).status, 400);
    assert.deepEqual(await counts(), beforeValidation);
    for (const [path, body] of [[currencyPath, { name: "Fifth renamed" }], [termPath, { name: "Fifth renamed", description: "Text & more" }]]) {
      const original = (await send("GET", path)).json.data;
      const edit = await send("PATCH", path, { ...body, version: 1 });
      assert.equal(edit.status, 200, edit.text);
      assert.deepEqual(edit.json.data, { ...original, ...body, version: 2, updatedAt: edit.json.data.updatedAt });
      assert.equal((await send("PATCH", path, { ...body, name: "Fifth stale", version: 1 })).code, "VERSION_CONFLICT");
      assert.equal((await send("PATCH", path, { ...body, version: 2 })).code, "NO_CHANGE");
      assert.equal((await send("PATCH", path, { ...body, version: 2, code: "OTHER" })).status, 400);
      assert.equal((await send("PATCH", path, { version: 2 })).status, 400);
    }
    async function confirm(path, endpoint, operation, version, change) {
      const preview = await send("POST", path + "/impact-preview", { version, operation, proposedChange: change });
      assert.equal(preview.status, 200, preview.text);
      const data = preview.json.data;
      assert.equal(data.operation, operation);
      assert.deepEqual(data.proposedChange, operation === "DEACTIVATE" ? { status: "INACTIVE" } : change);
      assert.ok(data.expiresAt > data.issuedAt);
      assert.ok(data.results.length > 0);
      const command = await send("POST", path + "/" + endpoint, { ...change, version, reason: "Fifth window", impactToken: data.impactToken });
      assert.equal(command.status, 200, command.text);
      assert.equal(command.json.data.version, version + 1);
      return command.json.data;
    }
    // Expire a genuine preview on an isolated registry using its real clock and checkers.
    const admin = createBusinessMasterAdminService(h.application.services);
    const subject = { actorId: actor.userId, entityType: "CURRENCY", entityKey: currency.code, version: 2,
      operation: "CHANGE_PRECISION", proposedChange: { decimalPlaces: 3 } };
    const registry = admin.impactRegistry;
    registry.tokenTtlMs = 1;
    const expires = await registry.preview(subject);
    while (registry.time.nowMs() <= expires.expiresAt) await new Promise(resolve => { setImmediate(resolve); });
    await assert.rejects(registry.confirm({ ...subject, impactToken: expires.impactToken }), { publicCode: "IMPACT_TOKEN_EXPIRED" });
    const valid = await send("POST", currencyPath + "/impact-preview", {
      version: 2, operation: subject.operation, proposedChange: subject.proposedChange
    });
    assert.equal(valid.status, 200);
    await db.query("RENAME TABLE ar_receipts TO fifth_held_receipts");
    try {
      const refused = await send("POST", currencyPath + "/change-precision", {
        decimalPlaces: 3, version: 2, reason: "Fifth unavailable consumer", impactToken: valid.json.data.impactToken
      });
      assert.equal(refused.code, "IMPACT_CHECK_UNAVAILABLE");
      assert.equal((await send("GET", currencyPath)).json.data.version, 2);
    } finally { await db.query("RENAME TABLE fifth_held_receipts TO ar_receipts"); }
    const supplier = await h.seedSupplier("FIFTH-FK", "Fifth reference");
    await db.execute("UPDATE suppliers SET default_currency_code=?, default_payment_term_id=? WHERE id=?", [currency.code, p.json.data.id, supplier]);
    await assert.rejects(db.execute("DELETE FROM currencies WHERE code=?", [currency.code]), { errno: 1644, sqlState: "45000", sqlMessage: "currencies rows cannot be deleted" });
    await assert.rejects(db.execute("DELETE FROM payment_terms WHERE id=?", [p.json.data.id]), { errno: 1644, sqlState: "45000", sqlMessage: "payment_terms rows cannot be deleted" });
    for (const path of [currencyPath, termPath]) {
      const deletion = await send("DELETE", path);
      assert.ok([401, 404, 405].includes(deletion.status), deletion.text);
      assert.equal((await send("GET", path)).json.data.version, 2);
    }
    await confirm(currencyPath, "change-precision", "CHANGE_PRECISION", 2, { decimalPlaces: 3 });
    await confirm(termPath, "change-rule", "CHANGE_RULE", 2, { calculationType: "NET_DAYS", dueDays: 5 });
    const checks = [
      ["assertCurrencyUsableInTransaction", { code: currency.code }, { code: currency.code, decimalPlaces: 3 }, "CURRENCY_NOT_ACTIVE"],
      ["assertPaymentTermUsableInTransaction", { id: p.json.data.id }, { id: p.json.data.id, code: term.code, calculationType: "NET_DAYS", dueDays: 5 }, "PAYMENT_TERM_NOT_ACTIVE"]
    ];
    for (const [method, key, fields] of checks) {
      await assert.rejects(provider[method](null, key), TypeError);
      await h.db.withTransaction(async tx => {
        assert.deepEqual(await provider[method](tx, key), { ...fields, name: "Fifth renamed", version: 3, status: "ACTIVE" });
        await assert.rejects(provider[method](tx, { ...key, expectedVersion: 2 }), { publicCode: "VERSION_CONFLICT" });
      });
    }
    await confirm(currencyPath, "deactivate", "DEACTIVATE", 3, {});
    await confirm(termPath, "deactivate", "DEACTIVATE", 3, {});
    for (const [method, key, fields, error] of checks) {
      await h.db.withTransaction(async tx => {
        await assert.rejects(provider[method](tx, key), { publicCode: error });
        assert.deepEqual(await provider[method](tx, { ...key, purpose: "history" }), { ...fields, name: "Fifth renamed", version: 4, status: "INACTIVE" });
      });
    }
    const listed = await send("GET", terms + "?q=FIFTH&status=INACTIVE&pageSize=10&page=1");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.data.items.map(item => item.id), [p.json.data.id]);
    const second = await send("GET", terms + "?q=FIFTH&status=INACTIVE&pageSize=10&page=2");
    assert.deepEqual(second.json.data, { total: 1, page: 2, pageSize: 10, items: [] });
  });
});

nativeTest("fifth window native transaction deadline, clock and revocation refresh", async t => {
  await withCatalogue(t, async (h, db) => {
    const services = h.application.services;
    const clock = services.require("time");
    // A separate pool with a known absent schema must fail before it can serve.
    const invalid = new MySqlDatabaseService({ services, config: {
      ...services.config, database: { ...services.config.database, database: "fifth_absent_" + randomUUID().slice(0, 8) }
    } });
    try { await assert.rejects(invalid.initialize(), error => error.code === "DATABASE_OPERATION_FAILED" || error.code === "ER_BAD_DB_ERROR"); }
    finally { await invalid.shutdown(); }
    const lock = "fifth_query_" + randomUUID();
    await db.execute("SELECT GET_LOCK(?, 0)", [lock]);
    try {
      await assert.rejects(h.db.query("SELECT GET_LOCK(?, 2)", [lock], { timeoutMs: 100 }), error =>
        ["DATABASE_OPERATION_TIMEOUT", "DATABASE_QUERY_TIMEOUT", "PROTOCOL_SEQUENCE_TIMEOUT"].includes(error.code) ||
        error.cause?.code === "PROTOCOL_SEQUENCE_TIMEOUT");
    } finally { await db.execute("SELECT RELEASE_LOCK(?)", [lock]); }
    assert.equal(await h.db.healthCheck(), true);
    const start = clock.now();
    const ms = clock.nowMs();
    assert.ok(start instanceof Date && start.getTime() <= ms && ms <= Date.now());
    const instant = new Date("2026-12-10T16:05:00Z");
    assert.match(clock.timestamp(instant), /^2026-12-11T00:05:00(?:\.000)?\+08:00$/);
    assert.equal(clock.fileDate(instant), "2026-12-11");
    const revocation = services.require("tokenRevocation");
    const subject = "fifth-" + randomUUID();
    assert.equal(await revocation.currentVersion(subject), 0);
    await revocation.revoke(subject, { reason: "fifth window" });
    await db.execute("UPDATE fr_token_versions SET version = version + 1 WHERE subject = ?", [subject]);
    await revocation.refresh();
    assert.equal(await revocation.currentVersion(subject), 2);
    assert.equal(await revocation.isRevoked({ sub: subject, ver: 0 }), true);
    assert.equal(await revocation.isRevoked({ sub: subject, ver: 1 }), true);
    assert.equal(await revocation.isRevoked({ sub: subject, ver: 2 }), false);
    assert.equal(await h.db.healthCheck(), true);
    await db.query("CREATE TABLE fifth_deadline (marker INT PRIMARY KEY) ENGINE=InnoDB");
    await db.query("INSERT INTO fifth_deadline VALUES (0)");
    let inserted = false;
    const context = services.require("context");
    const runTransaction = () => h.db.withTransaction(async (tx, { signal }) => {
      assert.deepEqual((await tx.query("SELECT marker FROM fifth_deadline"))[0].map(row => row.marker), [0]);
      await db.query("DELETE FROM fifth_deadline WHERE marker = 0");
      assert.deepEqual((await tx.query("SELECT marker FROM fifth_deadline"))[0], []);
      assert.equal(context.require().databaseTransaction, tx);
      await tx.execute("INSERT INTO fifth_deadline VALUES (?)", [1]);
      inserted = true;
      // Keep the callback pending until the real transaction deadline cancels its signal.
      await new Promise(resolve => { signal.addEventListener("abort", resolve, { once: true }); });
    }, { isolationLevel: "READ COMMITTED", timeoutMs: 300 });
    await assert.rejects(context.storage.run({}, runTransaction), { code: "DATABASE_TRANSACTION_TIMEOUT" });
    assert.equal(inserted, true);
    const viewer = await h.makeUser("fifth-log", ["business_master.view"]);
    const listing = await h.send(viewer, { method: "GET", path: "/api/v1/business-master/currencies" });
    assert.equal(listing.status, 200);
    const requestId = listing.headers.get("x-request-id");
    await services.require("logging").loggers.flush();
    assert.ok(requestId);
    for (const [directory, event] of [["requests", "http.request.completed"], ["system", "database.connection.verified"]]) {
      const folder = path.join(h.logRoot, directory);
      const files = (await readdir(folder)).filter(file => file.endsWith(".log"));
      const lines = await Promise.all(files.map(file => readFile(path.join(folder, file), "utf8")));
      const records = lines.flatMap(line => line.trim().split("\n").map(row => JSON.parse(row)));
      const record = records.find(row => row.event === event && (directory !== "requests" || row.context.requestId === requestId));
      assert.ok(record, event);
      assert.deepEqual(Object.keys(record).sort(), ["context", "event", "level", "message", "timestamp"]);
    }
    assert.deepEqual((await db.query("SELECT marker FROM fifth_deadline"))[0], []);
    assert.equal(await h.db.healthCheck(), true);
  });
});
