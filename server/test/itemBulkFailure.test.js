import assert from "node:assert/strict";
import test from "node:test";
import { ApplicationError } from "../src/framework/errors/ApplicationError.js";
import { ItemAdminService } from "../src/modules/item/ItemAdminService.js";
import { MySqlDatabaseOperationError } from "../src/services/mysqldatabase/MySqlDatabaseService.js";

function bulk(fault) {
  const visited = [];
  const tx = {
    async query(sql, args) {
      if (sql.includes("FROM users")) return [[{ username: "Synthetic" }]];
      if (sql.includes("FROM roles") || sql.includes("FROM permissions") || sql.includes("FOR UPDATE")) return [[]];
      assert.match(sql, /SELECT sku_code, status, version FROM item_skus/u);
      visited.push(args[0]);
      if (args[0] === 2) throw fault;
      return [[{ sku_code: "SKU-" + args[0], status: "active", version: 1 }]];
    },
    async execute() { return [{ affectedRows: 1 }]; }
  };
  const service = new ItemAdminService({ database: { withTransaction: work => work(tx) }, logger: {}, time: { nowMs: () => 1 } });
  const result = service.bulkChangeStatus({
    actorId: 1, claimedRoles: [], claimedPermissions: [], action: "discontinue", targetType: "sku",
    targets: [1, 2, 3].map(id => ({ id, version: 1 })), reason: "Synthetic error boundary"
  });
  return { visited, result };
}

test("Item bulk never exposes unexpected error text or continues after an infrastructure failure", async () => {
  for (const fault of [
    new Error("synthetic private detail"),
    Object.assign(new Error("synthetic private detail"), { publicCode: "VERSION_CONFLICT", statusCode: 409 }),
    new ApplicationError("synthetic private detail", { publicCode: null, statusCode: 409 }),
    new ApplicationError("synthetic private detail", { publicMessage: null, statusCode: 409 }),
    new MySqlDatabaseOperationError("synthetic private detail", { code: "DATABASE_UNAVAILABLE" }),
    new MySqlDatabaseOperationError("synthetic database detail", { cause: Object.assign(new Error("deadlock"), { errno: 1213 }) })
  ]) {
    const { result, visited } = bulk(fault);
    await assert.rejects(result, error => {
      assert.doesNotMatch(JSON.stringify(error.publicDetails ?? {}), /synthetic private detail/u);
      assert.equal(error, fault);
      return true;
    });
    assert.deepEqual(visited, [1, 2]);
  }
});

test("Item bulk keeps public business issues and gathers the remaining targets", async () => {
  const { result, visited } = bulk(new ApplicationError("synthetic private detail", {
    statusCode: 409, publicCode: "VERSION_CONFLICT", publicMessage: "請重新整理"
  }));
  await assert.rejects(result, error => {
    assert.equal(error.publicCode, "BULK_STATUS_CHANGE_REJECTED");
    assert.deepEqual(error.publicDetails.issues, [{ id: 2, code: "VERSION_CONFLICT", message: "請重新整理" }]);
    return true;
  });
  assert.deepEqual(visited, [1, 2, 3]);
});
