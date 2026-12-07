import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultConfigurationSource,
  validateApplicationConfiguration
} from "../src/framework/configuration/applicationConfiguration.js";

test("the default API IP bucket allows 200 requests per second", () => {
  const { requestLimiter } = validateApplicationConfiguration(defaultConfigurationSource());

  assert.equal(requestLimiter.maxRequestsPerIpPerWindow, 200);
  assert.equal(requestLimiter.ipWindowMs, 1000);
});
