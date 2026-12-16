import { deepFreeze } from "../framework/api/normalizeApiDefaultsConfig.js";

export const financialVoidAuth = {
  authType: "jwt-password",
  idempotencyPreparation: true,
  logging: { bodyCapture: "none" }
};

// Authentication and route authorization run on every attempt, before the cache lookup.
// Use the same credential-free input for the fingerprint and the business command.
export function prepareFinancialVoid(req) {
  const { password: _password, ...body } = req.input.body;
  const input = deepFreeze({ params: req.input.params, query: req.input.query, body });
  req.input = Object.freeze({ ...input, headers: req.input.headers });
  return { input, replay: sendCachedResponse => sendCachedResponse() };
}
