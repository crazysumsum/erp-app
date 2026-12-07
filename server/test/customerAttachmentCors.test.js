import assert from "node:assert/strict";
import test from "node:test";
import cors from "cors";
import express from "express";
import securityConfig from "../config/security.js";
import { normalizeSecurityConfig } from "../src/framework/security/normalizeSecurityConfig.js";
import { createCorsOptions } from "../src/framework/security/securityMiddleware.js";

test("customer attachment preflight permits the session header from an allowed origin", async (t) => {
  const security = normalizeSecurityConfig(securityConfig);
  const [origin] = security.cors.allowedOrigins;
  const app = express();
  app.use(cors(createCorsOptions(security)));

  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/customers/1/attachments/1/preview`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization,x-customer-attachment-session"
    }
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  const headers = response.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/,\s*/u);
  assert.ok(headers?.includes("authorization"), "preflight allows the authorization header");
  assert.ok(headers?.includes("x-customer-attachment-session"), "preflight allows the attachment session header");
});
