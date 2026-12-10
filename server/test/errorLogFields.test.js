import assert from "node:assert/strict";
import test from "node:test";
import { BaseRequestHandler } from "../src/framework/api/BaseRequestHandler.js";
import { ConfigurationError } from "../src/framework/configuration/ConfigurationError.js";
import { errorLogFields } from "../src/framework/diagnostics/errorLogFields.js";
import { ApplicationError } from "../src/framework/errors/ApplicationError.js";
import { createErrorHandler } from "../src/framework/middleware/errorHandler.js";
import { normalizeLoggingConfig } from "../src/services/logging/normalizeLoggingConfig.js";
import loggingConfig from "../config/logging.js";
import { createTestTime } from "../test-support/createTestTime.js";

const options = environment => normalizeLoggingConfig(loggingConfig, { environment });
const raw = "synthetic setting\n    at synthetic private value";
const requestId = "local-test-id";

test("production and unknown environments retain diagnostic codes without raw error text", () => {
  const cause = Object.assign(new Error(raw), { code: "DRIVER_ERROR", errno: 123 });
  const error = Object.assign(new Error(raw, { cause }), { code: "WRITE_FAILED", statusCode: 503 });
  for (const environment of ["production", "staging", undefined]) {
    assert.deepEqual(errorLogFields(error, { ...options(environment), requestId }), {
      name: "Error", code: "WRITE_FAILED", statusCode: 503, requestId, cause: { code: "DRIVER_ERROR", errno: 123 }
    });
  }
  const invalid = new ConfigurationError([
    { section: "database", message: "port must be a positive integer" },
    { section: "database", message: "host is required" },
    { section: "logging", message: "level is invalid" }
  ]);
  for (const environment of ["production", "development"]) {
    const fields = errorLogFields(invalid, options(environment));
    assert.deepEqual(fields.sections, ["database", "logging"]);
    assert.equal(fields.code, "CONFIGURATION_INVALID");
    assert.equal(fields.message, invalid.message);
    assert.doesNotMatch(JSON.stringify(fields), /synthetic/);
  }
});

test("development and test diagnostics keep frames without including an untrusted message", () => {
  for (const environment of ["development", "test"]) {
    const fields = errorLogFields(new Error(raw), options(environment));
    assert.match(fields.stack, /\n\s+at /);
    assert.doesNotMatch(JSON.stringify(fields), /synthetic/);
  }
});

test("application errors retain their authored message and omit stacks in production", () => {
  const error = new ApplicationError("Operation unavailable", { code: "UNAVAILABLE", statusCode: 503 });
  assert.deepEqual(errorLogFields(error, options("production")), {
    name: "ApplicationError", code: "UNAVAILABLE", statusCode: 503, requestId: null, message: error.message
  });
});

function recordingLogger() {
  const entries = [];
  return { entries, isSensitiveField: () => false, error: (_event, _message, context) => entries.push(context.error) };
}

test("production error middleware records safe fields for unexpected errors", () => {
  const logger = recordingLogger();
  const error = Object.assign(new Error(raw), { code: "DRIVER_ERROR" });
  const handler = createErrorHandler({ logger, time: createTestTime(), ...options("production") });
  handler(error, { requestId, url: "/" }, { headersSent: true }, forwarded => assert.equal(forwarded, error));
  assert.deepEqual(logger.entries, [{ name: "Error", code: "DRIVER_ERROR", statusCode: 500, requestId, details: undefined }]);
});

test("production request handlers record error codes and the request ID", async () => {
  const logger = recordingLogger();
  const error = Object.assign(new Error(raw), { code: "DRIVER_ERROR" });
  class FailingHandler extends BaseRequestHandler {
    async execute() { throw error; }
  }
  const handler = new FailingHandler("test", { logging: { logger, config: { logging: options("production") } }, time: createTestTime() });
  await assert.rejects(handler.handle({ requestId, url: "/" }, {}), error);
  assert.deepEqual(logger.entries, [{ name: "Error", code: "DRIVER_ERROR", statusCode: null, requestId }]);
});
