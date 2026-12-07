import { expect, test } from "vitest";
import { contentSecurityPolicy, contentSecurityPolicyHeader } from "../config/csp.js";

test("production CSP allows blob images and keeps all other directives restricted", () => {
  const apiOrigin = "https://api.example.test";
  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${apiOrigin}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ];

  expect(contentSecurityPolicy(apiOrigin).split("; ")).toEqual(directives);
  expect(contentSecurityPolicyHeader(apiOrigin).split("; ")).toEqual([
    ...directives,
    "frame-ancestors 'none'"
  ]);
});
