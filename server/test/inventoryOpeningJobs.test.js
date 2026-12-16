import assert from "node:assert/strict";
import test from "node:test";
import { InventoryOpeningService } from "../src/modules/inventory/opening/InventoryOpeningService.js";

function fixture(rows, rejectAt) {
  const events = [];
  const signal = new AbortController().signal;
  const tx = { async query(sql) {
    events.push("read");
    assert.match(sql, /ORDER BY id DESC LIMIT \? OFFSET \?/);
    assert.doesNotMatch(sql, /source_file|diagnostics|created_by|FOR UPDATE/i);
    return [rows];
  } };
  const database = { async withTransaction(work, options) {
    assert.equal(options.signal, signal);
    assert.equal(options.isolationLevel, "READ COMMITTED");
    return work(tx);
  } };
  const service = new InventoryOpeningService({ database });
  const options = { signal, async authorize(connection) {
    assert.equal(connection, tx);
    events.push("auth");
    if (events.length === rejectAt) throw new Error("access revoked");
  } };
  return { events, list: query => service.list(query, options) };
}

test("Opening jobs expose only the five summary fields and use default pagination", async () => {
  const f = fixture([{ id: "3", status: "COMPLETED", ready_rows: 2, created_at: "100", completed_at: "200",
    total: "1", diagnostics: "hidden", source_file_hash: "hidden" }]);
  assert.deepEqual(await f.list({}), { page: 1, pageSize: 20, total: 1,
    items: [{ id: 3, status: "COMPLETED", readyRows: 2, createdAt: 100, completedAt: 200 }] });
  assert.deepEqual(f.events, ["auth", "read", "auth"]);
});

test("Opening jobs keep totals on an empty page without projecting a null job", async () => {
  const f = fixture([{ id: null, total: "2" }]);
  assert.deepEqual(await f.list({ page: 2, pageSize: 100 }), { page: 2, pageSize: 100, total: 2, items: [] });
});

test("Opening jobs reject invalid pagination and unsafe offsets before SQL", async () => {
  const f = fixture([]);
  for (const query of [{ page: 0 }, { pageSize: 101 }, { page: 1.5 }, { page: Number.MAX_SAFE_INTEGER, pageSize: 2 }]) {
    await assert.rejects(f.list(query), { code: "INVENTORY_INPUT_INVALID" });
  }
  assert.ok(!f.events.includes("read"));
});

test("Opening jobs require fresh authorization both before and after the query", async () => {
  const before = fixture([], 1);
  await assert.rejects(before.list({}), /access revoked/);
  assert.deepEqual(before.events, ["auth"]);
  const after = fixture([{ id: null, total: 0 }], 3);
  await assert.rejects(after.list({}), /access revoked/);
  assert.deepEqual(after.events, ["auth", "read", "auth"]);
});
