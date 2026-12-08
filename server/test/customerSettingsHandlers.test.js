import assert from "node:assert/strict";
import test from "node:test";

import {
  GetCustomerSettingsHandler,
  GetCustomerSettingsHistoryHandler,
  UpdateCustomerSettingsHandler
} from "../src/handlers/customer-settings/settingsHandlers.js";

test("Customer settings routes require the distinct view-plus-settings policy and a high-risk update", () => {
  for (const Handler of [GetCustomerSettingsHandler, UpdateCustomerSettingsHandler]) {
    assert.deepEqual(Handler.api.authorizationPolicies[0].options.permissions, ["customer.view", "customer.settings"]);
    for (const schema of Object.values(Handler.api.requestSchema)) assert.equal(schema.additionalProperties, false);
  }
  assert.equal(GetCustomerSettingsHandler.api.path, "/api/v1/customer-settings");
  assert.equal(UpdateCustomerSettingsHandler.api.path, "/api/v1/customer-settings/update");
  assert.equal(UpdateCustomerSettingsHandler.api.authType, "jwt-device-password");
  assert.deepEqual(Object.keys(UpdateCustomerSettingsHandler.api.requestSchema.body.properties).sort(), ["password", "reason", "requireActivationApproval", "version"]);
});

test("Customer settings history uses the settings policy and a closed fixed-page contract", () => {
  const { api } = GetCustomerSettingsHistoryHandler;
  assert.equal(api.method, "GET");
  assert.equal(api.path, "/api/v1/customer-settings/history");
  assert.equal(api.authType, undefined);
  assert.deepEqual(api.authorizationPolicies, GetCustomerSettingsHandler.api.authorizationPolicies);
  assert.deepEqual(api.requestSchema.query, {
    type: "object", additionalProperties: false,
    properties: { page: { type: "integer", minimum: 1, maximum: 10000 } }
  });
  const result = api.responseSchema[200];
  assert.equal(result.additionalProperties, false);
  assert.equal(result.properties.pageSize.const, 20);
  const item = result.properties.items.items;
  assert.equal(item.additionalProperties, false);
  assert.deepEqual(Object.keys(item.properties), ["id", "occurredAt", "actorUsername", "reason", "before", "after"]);
  for (const field of ["before", "after"]) {
    assert.deepEqual(item.properties[field], {
      type: "object", additionalProperties: false, required: ["requireActivationApproval"],
      properties: { requireActivationApproval: { type: ["boolean", "null"] } }
    });
  }
});
