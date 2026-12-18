import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ADMIN, runRunner, scratchDatabase } from "../integration/supplierScratchDatabase.js";
import { createSupplierHarness } from "../integration/supplierHttpHarness.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const currencies = "/api/v1/business-master/currencies";

nativeTest("BM-a currency enforces its code and precision contract without catalogue or audit writes on refusal", async t => {
  const { name } = await scratchDatabase(t);
  await runRunner(name);
  const h = createSupplierHarness("bm-a", { database: { ...ADMIN, database: name, socketPath: undefined } });
  try {
    await h.start();
    const actor = await h.makeUser("editor", ["business_master.view", "business_master.mgmt"]);
    const marker = `BM-a ${randomUUID()}`;
    const [present] = await h.db.query("SELECT code FROM currencies");
    const used = new Set(present.map(row => row.code));
    const codes = ["BWP", "GMD", "MWK", "MUR", "SCR", "WST", "TOP", "VUV"].filter(code => !used.has(code));
    assert.ok(codes.length >= 5, "five unused official codes for the five valid precisions");
    const base = { code: codes[0], name: marker, decimalPlaces: 2 };
    async function facts() {
      const [rows] = await h.db.query("SELECT code, decimal_places, status, version FROM currencies WHERE name = ? ORDER BY code", [marker]);
      const [audit] = await h.db.query("SELECT id FROM business_master_audit_logs WHERE actor_user_id = ? ORDER BY id", [actor.userId]);
      return { rows, audit };
    }
    const post = options => h.send(actor, { method: "POST", path: currencies }, {
      headers: { "Idempotency-Key": randomUUID() }, ...options
    });
    const before = await facts();
    for (const invalid of [
      { code: codes[0].toLowerCase() }, { code: "X1X" }, { code: "ZZZ" }, { code: "DEM" },
      { name: " " }, { decimalPlaces: -1 }, { decimalPlaces: 5 }, { decimalPlaces: 1.5 }, { decimalPlaces: null }
    ]) {
      const res = await post({ body: { ...base, ...invalid } });
      const after = await facts();
      assert.deepEqual({ status: res.status, rows: after.rows.length, audits: after.audit.length },
        { status: 400, rows: 0, audits: 0 }, JSON.stringify(invalid));
      assert.deepEqual(after, before);
    }
    assert.equal((await post({ raw: "{" })).status, 400);
    assert.deepEqual(await facts(), before);
    for (let precision = 0; precision <= 4; precision++) {
      const res = await post({ body: { ...base, code: codes[precision], decimalPlaces: precision } });
      assert.equal(res.status, 201);
      assert.equal(res.json.data.decimalPlaces, precision);
    }
    const created = await facts();
    assert.equal(created.rows.length, 5);
    assert.equal(created.audit.length, 5);
    const deletion = await h.send(actor, { method: "DELETE", path: currencies + "/" + codes[0] });
    assert.equal(deletion.status, 401);
    assert.equal(deletion.code, "Unauthorized Access");
    assert.deepEqual(await facts(), created);
  } finally {
    await h.stop();
  }
});
