import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthorizationError,
  createAuthorizationPolicyRegistry
} from "../src/framework/authorization/authorizationPolicyRegistry.js";

const route = { method: "POST", path: "/api/v1/orders" };

test("parameterized permission policy reads permissions from JWT claims", async () => {
  const registry = createAuthorizationPolicyRegistry();
  const policies = registry.normalize(
    [
      "authenticated",
      {
        name: "hasPermission",
        options: {
          permissions: ["order.create", "inventory.reserve"],
          match: "all"
        }
      }
    ],
    "post /api/v1/orders"
  );
  const allowedRequest = {
    auth: {
      type: "jwt",
      claims: { permissions: ["order.create", "inventory.reserve"] }
    }
  };

  assert.equal(await registry.authorize(policies, allowedRequest, route), true);

  await assert.rejects(
    () =>
      registry.authorize(
        policies,
        {
          auth: { type: "jwt", claims: { permissions: ["order.create"] } }
        },
        route
      ),
    AuthorizationError
  );
});

test("authenticated is judged by having claims, not by which strategy produced them", async () => {
  const registry = createAuthorizationPolicyRegistry();
  const policies = registry.normalize(["authenticated"], "post /api/v1/orders");

  // "jwt-device"（JwtDeviceAuthStrategy）跟 "jwt" 一樣核發身份，理應一樣算
  // 已認證——這裡不寫死認得哪些字串，換一個新的策略名稱不需要跟著改這裡。
  assert.equal(
    await registry.authorize(policies, { auth: { type: "jwt-device", claims: { sub: "7" } } }, route),
    true
  );

  // "public" 策略不核發身份，沒有 claims，理應被擋下。
  await assert.rejects(
    () => registry.authorize(policies, { auth: { type: "public" } }, route),
    AuthorizationError
  );
});

test("authorization policy options are rejected during startup validation", () => {
  const registry = createAuthorizationPolicyRegistry();

  assert.throws(
    () =>
      registry.normalize(
        [{ name: "hasRole", options: { roles: [], unknown: true } }],
        "get /api/v1/admin"
      ),
    /unknown options/
  );
  assert.throws(
    () =>
      registry.normalize(
        [{ name: "allowAll", options: { unexpected: true } }],
        "get /api/v1/public"
      ),
    /does not accept options/
  );
});

test("permission sets require one complete group of JWT claims", async () => {
  const registry = createAuthorizationPolicyRegistry();
  const sets = [["order.view", "order.edit"], ["order.view", "order.approve", "order.export"]];
  const policies = registry.normalize([{ name: "hasPermissionSets", options: { sets } }]);
  for (const permissions of sets) {
    assert.equal(await registry.authorize(policies, { auth: { claims: { permissions } } }, route), true);
  }
  for (const permissions of [["order.edit"], ["order.view", "order.approve"]]) {
    await assert.rejects(registry.authorize(policies, { auth: { claims: { permissions } } }, route), AuthorizationError);
  }
  await assert.rejects(registry.authorize(policies, { auth: {} }, route), AuthorizationError);
});

test("permission set options reject invalid groups and freeze normalized values", () => {
  const registry = createAuthorizationPolicyRegistry();
  const policy = (sets) => [{ name: "hasPermissionSets", options: { sets } }];
  for (const sets of [[], [[]], [["order.view", 1]], [[" "]], ["order.view"]]) {
    assert.throws(() => registry.normalize(policy(sets)), /option sets/);
  }
  const [{ options }] = registry.normalize(policy([[" order.view ", "order.view"]]));
  assert.deepEqual(options, { sets: [["order.view"]] });
  assert.ok(Object.isFrozen(options));
  assert.ok(Object.isFrozen(options.sets));
  assert.ok(Object.isFrozen(options.sets[0]));
});
