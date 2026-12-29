import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { hktvmallConfig } from "../../config/hktvmall.js";
import { HktvmallClient } from "../../src/modules/hktvmall/HktvmallClient.js";
import { encryptCredentials } from "../../src/modules/hktvmall/credentials.js";
import { fakeMall } from "./fixture.js";

test("HKTVmall signs GET bodies and handles partial, redirected, duplicate, capped and aborted responses", async (t) => {
  const mall = await fakeMall();
  t.after(mall.close);
  const config = hktvmallConfig(mall.env);
  const store = { id: 1, store_code: "H8888881", crypto_context: randomUUID() };
  Object.assign(store, encryptCredentials(config, store, mall.secret));
  const writes = [];
  const database = {
    async execute(sql, values) {
      writes.push({ sql, values });
      return [{ insertId: 1 }];
    }
  };
  const client = new HktvmallClient({ database, config, time: { nowMs: Date.now }, limit: 256 });
  const subOrderNumbers = ["H250101000001-H8888881"];
  mall.responses.push(
    { body: { code: "success", data: { subOrderNumbers }, pagination: { page: 1, total: 2 } } },
    {
      body: {
        code: "fail",
        data: { successList: [{ orderId: subOrderNumbers[0] }], failList: [{ orderId: "H250101000002-H8888881" }] }
      }
    },
    { status: 429 },
    { status: 302, headers: { location: "/must-not-follow" } },
    { body: { status: -1, errorMessageList: ["Do not repeat the same action"] } },
    { body: { code: "success", data: { subOrderNumbers: ["H250101000001-OTHER"] } } },
    { body: { code: "success", message: "x".repeat(260) } },
    "disconnect",
    "timeout"
  );
  const disabled = new HktvmallClient({ database, config: hktvmallConfig({}), time: { nowMs: Date.now } });
  await assert.rejects(disabled.call(store, "GET_STORE_INFO"), { code: "HKTVMALL_DISABLED" });
  const aborted = AbortSignal.abort();
  await assert.rejects(client.call(store, "GET_ORDER", { page: 1 }, { signal: aborted }), { name: "AbortError" });
  assert.equal(mall.calls.length, 0);
  const page = await client.call(store, "GET_ORDER", { page: 1 });
  assert.equal(page.outcome, "SUCCESS");
  assert.equal(page.response.pagination.total, 2);
  const partial = await client.call(store, "GET_ORDER_DETAIL", { subOrderNumbers });
  assert.equal(partial.outcome, "BUSINESS_FAIL");
  assert.equal(partial.response.data.successList[0].orderId, subOrderNumbers[0]);
  assert.deepEqual(mall.calls[1], {
    valid: true,
    method: "GET",
    path: "/oapi/api/order/details",
    code: store.store_code,
    body: { subOrderNumbers }
  });
  for (const expected of [
    "RATE_LIMITED",
    "HTTP_ERROR",
    "DUPLICATE_CALL",
    "BUSINESS_FAIL",
    "BUSINESS_FAIL",
    "NETWORK_ERROR",
    "TIMEOUT"
  ]) {
    const result = await client.call(store, "GET_ORDER", { page: 1 }, { timeoutMs: expected === "TIMEOUT" ? 100 : 30000 });
    assert.equal(result.outcome, expected);
  }
  assert.equal(mall.calls.length, 9);
  assert.equal(writes.length, 18);
  assert.equal(writes[13].values[4], 1);
  assert.ok(writes.every(({ sql }, index) => (index % 2 ? sql.startsWith("UPDATE") : sql.startsWith("INSERT"))));
  assert.ok(!JSON.stringify(writes).includes("eyJhbGci"));
});
