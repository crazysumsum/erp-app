import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import { BaseRequestHandler } from "../src/framework/api/BaseRequestHandler.js";
import {
  AuthenticationError,
  AuthStrategyRegistry,
  createAuthStrategyRegistry
} from "../src/framework/auth/authStrategyRegistry.js";
import jwtConfig from "../config/jwt.js";
import { createServiceContainer } from "../src/framework/services/createServiceContainer.js";
import { RequestContextService } from "../src/services/context/RequestContextService.js";
import {
  createApiDispatcher as createDispatcher,
  validateApiConfig
} from "../src/framework/middleware/apiDispatcher.js";
import { createErrorHandler } from "../src/framework/middleware/errorHandler.js";
import { ApplicationError } from "../src/framework/errors/ApplicationError.js";
import { skuCodeTaken } from "../src/modules/item/itemErrors.js";
import { IdempotencyService } from "../src/services/idempotency/IdempotencyService.js";
import { MemoryIdempotencyStore } from "../src/services/idempotency/IdempotencyStore.js";
import { normalizeIdempotencyConfig } from "../src/services/idempotency/normalizeIdempotencyConfig.js";
import {
  createTestTime,
  servicesWithTime
} from "../test-support/createTestTime.js";

const silentLogger = {
  debug: async () => {},
  info: async () => {},
  warn: async () => {},
  error: async () => {},
  isSensitiveField: () => false
};
const emptyRequestSchema = {};
const anySuccessResponseSchema = { 200: {} };
const time = createTestTime();
const requestContext = new RequestContextService({ services: servicesWithTime(time) });
// 策略現在是一般 service，所以測試也經由真實的 container 取得它們——
// 這條路徑與 Application Factory 完全相同。
// jwt 也是同一個目錄裡被發現的一般 service，不再由測試手動組裝。
const strategyContainer = await createServiceContainer({
  config: { jwt: jwtConfig },
  values: {
    // 策略宣告依賴 logging 以固定初始化順序，測試提供同形狀的替身。
    logging: { logger: silentLogger },
    // 撤銷檢查在 auth.jwt 裡，但這個檔案測的是 dispatcher 的分派與授權。
    // 撤銷本身有自己的測試，這裡用「什麼都沒被撤銷」的替身。
    tokenRevocation: {
      isRevoked: () => false,
      snapshotAgeSeconds: () => 0,
      snapshotUsable: () => true
    },
    // auth.jwtDevice 宣告依賴 deviceBinding，但那個 service 在 src/services/
    // deviceBinding/ 底下——discoveryOptions 把發現範圍縮到 auth/ 這一層，
    // 掃不到它。這裡不測設備簽章（那是 jwtDeviceAuthStrategy.test.js 的事），
    // 只要讓依賴圖能通過驗證。
    deviceBinding: {},
    // 同理：auth.jwtPassword 宣告依賴 mysqldatabase 與 time，一樣不在 auth/
    // 這個掃描範圍內。密碼再確認本身有自己的測試
    // （jwtPasswordAuthStrategy.test.js），這裡一樣只要讓依賴圖能通過驗證。
    mysqldatabase: {},
    // time 不能是空物件：auth.jwt 會用它算絕對 session 上限，每個帶 token 的
    // 請求都會走到。
    time: { nowMs: () => Date.now() }
  },
  discoveryOptions: {
    servicesDirectory: new URL("../src/services/auth/", import.meta.url)
  },
  options: {}
});
const jwtService = strategyContainer.require("jwt");
// 每個 token 都得帶簽發當下的撤銷版本號，否則 isRevoked() 會把它當成撤銷不掉
// 的 token 擋下來。這些測試沒有撤銷過任何人，所以一律是 0。
//
// authTime 同理：少了它 JwtAuthStrategy 算不出這條 session 有多老。一律給
// 「剛剛」，讓絕對上限那道檢查永遠通過——上限本身有自己的測試。
const issueAccessToken = (payload, options) =>
  jwtService.issue(payload, {
    version: 0,
    authTime: Math.floor(Date.now() / 1000),
    ...options
  });
const defaultAuthStrategies = createAuthStrategyRegistry({
  services: strategyContainer,
  logger: silentLogger
});
const apiRouteDefaults = {
  version: "v1",
  deprecation: {
    deprecated: false,
    deprecatedAt: null,
    sunsetAt: null,
    replacement: null
  },
  authorizationPolicies: [{ name: "allowAll", options: {} }],
  idempotency: { enabled: false }
};

/**
 * 記憶體版的 idempotency service。dispatcher 先前在沒有注入時會自己造一個
 * memory manager，那條後路已經拿掉——會靜默給出單實例語意的 idempotency，
 * 而多實例部署下那等於沒有 idempotency。所以測試要自己提供。
 */
function memoryIdempotency() {
  return new IdempotencyService({
    config: normalizeIdempotencyConfig({
      headerName: "Idempotency-Key",
      maxKeyLength: 128,
      defaultTtlMs: 60000,
      pendingLeaseMs: 120000,
      cacheableStatusCodes: [200, 201, 202, 204],
      storeAdapter: "memory",
      storeKeyPrefix: "test",
      memoryMaxEntries: 100
    }),
    store: new MemoryIdempotencyStore(),
    logger: silentLogger,
    context: requestContext
  });
}

function createApiDispatcher(options = {}) {
  return createDispatcher({
    strategies: defaultAuthStrategies,
    context: requestContext,
    idempotency: memoryIdempotency(),
    time,
    ...options
  });
}

test("ADJ031-HTTP-BOUNDARY preparation requires enabled idempotency and a handler hook", () => {
  const handler = new TestHandler("prepared", () => ({}));
  const route = { ...apiRouteDefaults, method: "POST", path: "/api/v1/prepared", description: "Prepared input.",
    authType: "public", handler: "prepared", requestSchema: {}, responseSchema: anySuccessResponseSchema,
    idempotency: { enabled: true }, idempotencyPreparation: true };
  const build = (candidate) => createApiDispatcher({ routes: [candidate], handlers: { prepared: handler }, logger: silentLogger });
  assert.throws(() => build(route), /prepareIdempotency/);
  handler.prepareIdempotency = async () => ({});
  for (const invalid of [false, null, "true", 1, {}, [], undefined]) {
    assert.throws(() => build({ ...route, idempotencyPreparation: invalid }), /idempotencyPreparation/);
  }
  assert.throws(() => build({ ...route, idempotency: { enabled: false } }), /idempotencyPreparation/);
  assert.doesNotThrow(() => build(route));
});

test("ADJ031-HTTP-BOUNDARY auth and strict schema precede preparation and cached replay", async (t) => {
  const events = [];
  let calls = 0, allowed = true;
  const strategies = new AuthStrategyRegistry().register("preparedAuth", async () => {
    events.push("auth");
    if (!allowed) throw new AuthenticationError("DENIED", "Denied");
    return { type: "preparedAuth", claims: { sub: "prepared-user" } };
  });
  const handler = new TestHandler("prepared", () => { calls += 1; return { calls }; });
  handler.prepareIdempotency = async (req) => {
    events.push("prepare");
    const input = Object.freeze({ params: Object.freeze({}), query: Object.freeze({}),
      body: Object.freeze({ quantity: req.input.body.quantity }) });
    return { input, replay: async (send) => { events.push("guard"); return send(); } };
  };
  const route = { ...apiRouteDefaults, method: "POST", path: "/api/v1/prepared", description: "Prepared input.",
    authType: "preparedAuth", handler: "prepared", idempotencyPreparation: true, inputCoercion: false,
    idempotency: { enabled: true, ttlMs: 604800000 }, responseSchema: anySuccessResponseSchema,
    requestSchema: { body: { type: "object", required: ["quantity", "password"], additionalProperties: false,
      properties: { quantity: { type: "integer", minimum: 1 }, password: { type: "string", minLength: 1 } } } } };
  const url = await startTestServer(t, createApiDispatcher({ routes: [route], handlers: { prepared: handler }, strategies, logger: silentLogger }));
  const post = (quantity, password) => fetch(url + route.path, { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "prepared" }, body: JSON.stringify({ quantity, password }) });
  const first = await post(1, "synthetic-one");
  assert.equal(first.status, 200);
  const original = await first.json();
  const replay = await post(1, "synthetic-two");
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(await replay.json(), original);
  assert.deepEqual(events, ["auth", "prepare", "auth", "prepare", "guard"]);
  events.length = 0;
  assert.equal((await post("1", "synthetic-two")).status, 400);
  assert.deepEqual(events, ["auth"]);
  events.length = 0;
  allowed = false;
  assert.equal((await post(1, "synthetic-two")).status, 401);
  assert.deepEqual(events, ["auth"]);
  assert.equal(calls, 1);
});

test("ADJ031-HTTP-BOUNDARY missing preparation never falls back to raw input or runs work", async (t) => {
  let calls = 0, begins = 0;
  const handler = new TestHandler("prepared", () => { calls += 1; return {}; });
  handler.prepareIdempotency = async () => undefined;
  const idempotency = memoryIdempotency();
  const begin = idempotency.store.begin.bind(idempotency.store);
  idempotency.store.begin = (...args) => { begins += 1; return begin(...args); };
  const route = { ...apiRouteDefaults, method: "POST", path: "/api/v1/missing-preparation", description: "Missing preparation.",
    authType: "public", handler: "prepared", requestSchema: {}, responseSchema: anySuccessResponseSchema,
    idempotency: { enabled: true }, idempotencyPreparation: true };
  const url = await startTestServer(t, createApiDispatcher({ routes: [route], handlers: { prepared: handler }, idempotency, logger: silentLogger }));
  const response = await fetch(url + route.path, { method: "POST", headers: { "idempotency-key": "missing" } });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error.code, "INTERNAL_SERVER_ERROR");
  assert.equal(calls, 0);
  assert.equal(begins, 0);
});

class TestHandler extends BaseRequestHandler {
  constructor(name, callback, logger = silentLogger) {
    super(name, { logger, time });
    this.callback = callback;
  }

  execute(req, res, next) {
    return this.callback(req, res, next);
  }
}

async function startTestServer(t, dispatcher, errorLogger = silentLogger) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.requestId = req.get("x-request-id") || "test-request-id";
    next();
  });
  app.use(requestContext.createMiddleware());
  app.use(dispatcher);
  app.use(createErrorHandler({ logger: errorLogger, time }));

  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  );

  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

test("dispatcher invokes a configured public API", async (t) => {
  const systemLogs = [];
  const logger = {
    debug: async () => {},
    warn: async () => {},
    error: async (event, message, context) => {
      systemLogs.push({ level: "error", event, message, context });
    },
    info: async (event, message, context) => {
      systemLogs.push({ level: "info", event, message, context });
    }
  };
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/public",
        description: "Public test endpoint.",
        authType: "public",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "publicHandler"
      }
    ],
    handlers: {
      publicHandler: new TestHandler(
        "publicHandler",
        (req) => ({ authType: req.auth.type }),
        logger
      )
    },
    logger
  });
  const baseUrl = await startTestServer(t, dispatcher);

  const response = await fetch(`${baseUrl}/api/v1/public`, {
    headers: { "X-Request-Id": "handler-request-id" }
  });
  assert.equal(response.status, 200);
  const responseBody = await response.json();
  assert.equal(responseBody.success, true);
  assert.deepEqual(responseBody.data, { authType: "public" });
  assert.equal(responseBody.meta.requestId, "handler-request-id");

  const handlerLogs = systemLogs.filter((entry) =>
    entry.event.startsWith("request.handler.")
  );
  assert.equal(handlerLogs.length, 2);
  assert.equal(handlerLogs[0].event, "request.handler.started");
  assert.equal(handlerLogs[1].event, "request.handler.finished");
  assert.equal(handlerLogs[0].context.requestId, "handler-request-id");
  assert.equal(handlerLogs[1].context.requestId, "handler-request-id");
  assert.equal(typeof handlerLogs[0].context.startTime, "string");
  assert.equal(typeof handlerLogs[1].context.endTime, "string");
  assert.ok(handlerLogs[1].context.durationMs >= 0);
  assert.equal(handlerLogs[1].context.outcome, "completed");

  const registrationLogs = systemLogs.filter(
    ({ event }) => event === "api.registered" || event === "api.registration.completed"
  );
  assert.deepEqual(registrationLogs.map(({ event }) => event), [
    "api.registered",
    "api.registration.completed"
  ]);
  assert.deepEqual(registrationLogs.at(-1).context, { registeredApiCount: 1 });
  assert.deepEqual(registrationLogs.slice(0, -1).map(({ context }) => context), [
    {
      method: "GET",
      path: "/api/v1/public",
      description: "Public test endpoint.",
      authType: "public",
      authorizationPolicies: [{ name: "allowAll", options: {} }],
      handler: "publicHandler",
      version: "v1",
      deprecation: {
        version: "v1",
        deprecated: false,
        deprecatedAt: null,
        sunsetAt: null,
        replacement: null
      },
      idempotency: { enabled: false, ttlMs: 60000 },
      // route 未指定時收斂成安全預設，requestLogger 才能無條件讀取。
      logging: { bodyCapture: "none" },
      // 檔案上傳與下載都必須明確啟用。
      upload: { enabled: false },
      download: { enabled: false },
      timeoutMs: 30000,
      requestSchemaLocations: [],
      responseStatusCodes: ["200"]
    }
  ]);
});

test("route-only strict validation runs before idempotency and preserves legacy coercion", async (t) => {
  let calls = 0;
  const handler = new TestHandler("strict", (req) => { calls += 1; return req.input.body; });
  const route = {
    ...apiRouteDefaults, method: "POST", path: "/api/v1/strict", description: "Strict input.",
    authType: "public", handler: "strict", inputCoercion: false,
    idempotency: { enabled: true }, responseSchema: anySuccessResponseSchema,
    requestSchema: { body: { type: "object", required: ["quantity"], additionalProperties: false,
      properties: { quantity: { type: "integer", minimum: 1 } } } }
  };
  const legacy = { ...route, path: "/api/v1/legacy" };
  delete legacy.inputCoercion;
  for (const invalid of [true, null, "false", 0, {}, [], undefined]) {
    assert.throws(() => createApiDispatcher({ routes: [{ ...route, inputCoercion: invalid }], handlers: { strict: handler }, logger: silentLogger }), /inputCoercion/);
  }
  const url = await startTestServer(t, createApiDispatcher({ routes: [route, legacy], handlers: { strict: handler }, logger: silentLogger }));
  const post = (path, quantity, key) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ quantity }) });
  assert.equal((await post(route.path, 1, "strict-key")).status, 200);
  const replay = await post(route.path, 1, "strict-key");
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  for (const invalid of ["1", true]) {
    const rejected = await post(route.path, invalid, "strict-key");
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error.code, "REQUEST_VALIDATION_FAILED");
  }
  assert.equal(calls, 1);
  const inherited = await post(legacy.path, "2", "legacy-key");
  assert.equal(inherited.status, 200);
  assert.equal((await inherited.json()).data.quantity, 2);
  assert.equal(calls, 2);
});

test("dispatcher validates request schemas before invoking the handler", async (t) => {
  const systemLogs = [];
  const logger = {
    ...silentLogger,
    error: async (event, message, context) => {
      systemLogs.push({ event, message, context });
    }
  };
  let handlerCalls = 0;
  const failureAudits = [];
  const productHandler = new TestHandler("productHandler", (req) => {
    handlerCalls += 1;
    return {
      id: req.input.params.id,
      idType: typeof req.input.params.id,
      includeInactive: req.input.query.includeInactive,
      price: req.input.body.price,
      priceType: typeof req.input.body.price
    };
  });
  productHandler.auditFailure = async (req, error) => failureAudits.push({ requestId: req.requestId, code: error.code });
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "POST",
        path: "/api/v1/products/:id",
        description: "Validate a product request.",
        authType: "public",
        requestSchema: {
          params: {
            type: "object",
            required: ["id"],
            additionalProperties: false,
            properties: {
              id: { type: "integer", minimum: 1 }
            }
          },
          query: {
            type: "object",
            additionalProperties: false,
            properties: {
              includeInactive: { type: "boolean", default: false }
            }
          },
          body: {
            type: "object",
            required: ["name", "price"],
            additionalProperties: false,
            properties: {
              name: { type: "string", minLength: 1, maxLength: 100 },
              price: { type: "number", minimum: 0 }
            }
          }
        },
        responseSchema: anySuccessResponseSchema,
        handler: "productHandler"
      }
    ],
    handlers: {
      productHandler
    },
    logger
  });
  const baseUrl = await startTestServer(t, dispatcher, logger);

  const validResponse = await fetch(`${baseUrl}/api/v1/products/42`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Keyboard", price: "199.9" })
  });
  assert.equal(validResponse.status, 200);
  assert.deepEqual((await validResponse.json()).data, {
    id: 42,
    idType: "number",
    includeInactive: false,
    price: 199.9,
    priceType: "number"
  });

  const invalidResponse = await fetch(
    `${baseUrl}/api/v1/products/not-a-number?unknown=true`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": "invalid-schema-request"
      },
      body: JSON.stringify({ price: -1, unknown: true })
    }
  );
  const invalidBody = await invalidResponse.json();

  assert.equal(invalidResponse.status, 400);
  assert.equal(invalidBody.error.code, "REQUEST_VALIDATION_FAILED");
  assert.equal(invalidBody.error.message, "Request validation failed");
  assert.equal(invalidBody.meta.requestId, "invalid-schema-request");
  assert.ok(invalidBody.error.details.length >= 4);
  assert.equal(handlerCalls, 1);
  assert.deepEqual(failureAudits, [{ requestId: "invalid-schema-request", code: "REQUEST_VALIDATION_FAILED" }]);
  assert.ok(
    systemLogs.some(
      (entry) =>
        entry.event === "http.request_failed" &&
        entry.context.requestId === "invalid-schema-request" &&
        entry.context.error.code === "REQUEST_VALIDATION_FAILED"
    )
  );
});

test("errorHandler redacts sensitive query values before logging the URL", async (t) => {
  const systemLogs = [];
  const logger = {
    ...silentLogger,
    error: async (event, message, context) => {
      systemLogs.push({ event, message, context });
    },
    isSensitiveField: (field) => field.toLowerCase() === "token"
  };
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/secure-item/:id",
        description: "Validate a secure item lookup.",
        authType: "public",
        requestSchema: {
          params: {
            type: "object",
            required: ["id"],
            additionalProperties: false,
            properties: { id: { type: "integer", minimum: 1 } }
          }
        },
        responseSchema: anySuccessResponseSchema,
        handler: "secureHandler"
      }
    ],
    handlers: {
      secureHandler: new TestHandler("secureHandler", () => ({ ok: true }))
    },
    logger
  });
  const baseUrl = await startTestServer(t, dispatcher, logger);

  await fetch(
    `${baseUrl}/api/v1/secure-item/not-a-number?token=super-secret&active=true`
  );

  const failureLog = systemLogs.find(
    (entry) => entry.event === "http.request_failed"
  );
  assert.ok(failureLog, "expected a http.request_failed log entry");
  assert.equal(
    failureLog.context.url,
    "/api/v1/secure-item/not-a-number?token=%5BREDACTED%5D&active=true"
  );
});

test("JWT APIs reject missing tokens and accept valid tokens", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/profile",
        description: "Return the authenticated user profile.",
        authType: "jwt",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "profileHandler"
      }
    ],
    handlers: {
      profileHandler: new TestHandler("profileHandler", (req) => ({
        userId: req.user.sub
      }))
    },
    logger: silentLogger
  });
  const errorLog = t.mock.fn();
  const baseUrl = await startTestServer(t, dispatcher, { ...silentLogger, error: errorLog });

  const missingTokenResponse = await fetch(`${baseUrl}/api/v1/profile`);
  assert.equal(missingTokenResponse.status, 401);
  assert.equal(errorLog.mock.callCount(), 1);
  const [event, , context] = errorLog.mock.calls[0].arguments;
  assert.equal(event, "http.request_failed");
  assert.equal(context.actorUserId, null);
  assert.deepEqual((await missingTokenResponse.json()).error, {
    code: "Unauthorized Access",
    message: "Unauthorized Access"
  });

  const token = issueAccessToken({ role: "admin" }, { subject: "user-42" });
  const authenticatedResponse = await fetch(`${baseUrl}/api/v1/profile`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal(authenticatedResponse.status, 200);
  assert.deepEqual((await authenticatedResponse.json()).data, { userId: "user-42" });
});

test("dispatcher blocks handler output that violates its response schema", async (t) => {
  const systemLogs = [];
  const logger = {
    ...silentLogger,
    error: async (event, message, context) => {
      systemLogs.push({ event, message, context });
    }
  };
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/invalid-output",
        description: "Return output that violates its contract.",
        authType: "public",
        requestSchema: emptyRequestSchema,
        responseSchema: {
          200: {
            type: "object",
            required: ["count"],
            additionalProperties: false,
            properties: {
              count: { type: "integer" }
            }
          }
        },
        handler: "invalidOutputHandler"
      }
    ],
    handlers: {
      invalidOutputHandler: new TestHandler(
        "invalidOutputHandler",
        () => ({ count: "not-an-integer", internalSecret: "must-not-leak" }),
        logger
      )
    },
    logger
  });
  const baseUrl = await startTestServer(t, dispatcher, logger);
  const response = await fetch(`${baseUrl}/api/v1/invalid-output`, {
    headers: { "X-Request-Id": "invalid-response-request" }
  });
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.equal(body.success, false);
  assert.deepEqual(body.error, {
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal server error"
  });
  assert.equal(body.meta.requestId, "invalid-response-request");
  assert.equal(JSON.stringify(body).includes("must-not-leak"), false);
  assert.ok(
    systemLogs.some(
      (entry) =>
        entry.event === "http.request_failed" &&
        entry.context.error.code === "RESPONSE_VALIDATION_FAILED" &&
        entry.context.error.details.length >= 2
    )
  );
});

test("dispatcher prevents handlers from bypassing the response contract", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/direct-response",
        description: "Reject direct response writes from a handler.",
        authType: "public",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "directResponseHandler"
      }
    ],
    handlers: {
      directResponseHandler: new TestHandler(
        "directResponseHandler",
        (_req, res) => res.json({ internalSecret: "must-not-leak" })
      )
    },
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);
  const response = await fetch(`${baseUrl}/api/v1/direct-response`);
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.deepEqual(body.error, {
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal server error"
  });
  assert.equal(JSON.stringify(body).includes("must-not-leak"), false);
});

test("dispatcher returns a generic 401 for APIs missing from registered definitions", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [],
    handlers: {},
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);

  const response = await fetch(`${baseUrl}/api/not-configured`);
  assert.equal(response.status, 401);
  assert.deepEqual((await response.json()).error, {
    code: "Unauthorized Access",
    message: "Unauthorized Access"
  });
});

test("dispatcher accepts newly registered authentication strategies", async (t) => {
  const strategies = new AuthStrategyRegistry().register("apiKey", async (req) => {
    if (req.get("x-api-key") !== "test-key") {
      throw new AuthenticationError("API_KEY_INVALID", "API key is invalid");
    }

    return { type: "apiKey" };
  });
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/integration",
        description: "Test an extensible authentication strategy.",
        authType: "apiKey",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "integrationHandler"
      }
    ],
    handlers: {
      integrationHandler: new TestHandler("integrationHandler", (req) => ({
        authType: req.auth.type
      }))
    },
    strategies,
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);

  const deniedResponse = await fetch(`${baseUrl}/api/v1/integration`);
  assert.equal(deniedResponse.status, 401);
  assert.deepEqual((await deniedResponse.json()).error, {
    code: "Unauthorized Access",
    message: "Unauthorized Access"
  });

  const allowedResponse = await fetch(`${baseUrl}/api/v1/integration`, {
    headers: { "X-API-Key": "test-key" }
  });
  assert.equal(allowedResponse.status, 200);
  assert.deepEqual((await allowedResponse.json()).data, { authType: "apiKey" });
});

test("request context remains available across asynchronous handler work", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/context",
        description: "Inspect the current request context.",
        authType: "public",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "contextHandler"
      }
    ],
    handlers: {
      contextHandler: new TestHandler("contextHandler", async () => {
        await Promise.resolve();
        const context = requestContext.get();
        return {
          requestId: context.requestId,
          authType: context.auth.type,
          route: context.apiRoute.path,
          policies: context.authorizationPolicies
        };
      })
    },
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);
  const response = await fetch(`${baseUrl}/api/v1/context`, {
    headers: { "X-Request-Id": "context-request" }
  });

  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    requestId: "context-request",
    authType: "public",
    route: "/api/v1/context",
    policies: [{ name: "allowAll", options: {} }]
  });
});

test("authorization policies accept role options from API config", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/admin",
        description: "Restrict an endpoint to administrators.",
        authType: "jwt",
        authorizationPolicies: [
          "authenticated",
          { name: "hasRole", options: { roles: ["admin"], match: "all" } }
        ],
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "adminHandler"
      }
    ],
    handlers: {
      adminHandler: new TestHandler("adminHandler", (req) => ({
        userId: req.user.sub
      }))
    },
    logger: silentLogger
  });
  const errorLog = t.mock.fn();
  const baseUrl = await startTestServer(t, dispatcher, { ...silentLogger, error: errorLog });
  const userToken = issueAccessToken({ role: "user" }, { subject: "42" });
  const denied = await fetch(`${baseUrl}/api/v1/admin`, {
    headers: { Authorization: `Bearer ${userToken}` }
  });

  assert.equal(denied.status, 403);
  assert.equal(errorLog.mock.callCount(), 1);
  const [event, , context] = errorLog.mock.calls[0].arguments;
  assert.equal(event, "http.request_failed");
  assert.equal(context.actorUserId, 42);
  assert.deepEqual((await denied.json()).error, {
    code: "Forbidden",
    message: "Forbidden"
  });

  const adminToken = issueAccessToken({ role: "admin" }, { subject: "admin-1" });
  const allowed = await fetch(`${baseUrl}/api/v1/admin`, {
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual((await allowed.json()).data, { userId: "admin-1" });
});

test("versioned deprecated APIs publish lifecycle headers", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "GET",
        path: "/api/v1/legacy",
        description: "Expose lifecycle metadata for an old API.",
        deprecation: {
          deprecated: true,
          deprecatedAt: "2026-01-01T00:00:00.000Z",
          sunsetAt: "2026-12-31T00:00:00.000Z",
          replacement: "/api/v1/replacement"
        },
        authType: "public",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "legacyHandler"
      }
    ],
    handlers: {
      legacyHandler: new TestHandler("legacyHandler", () => ({ ok: true }))
    },
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);
  const response = await fetch(`${baseUrl}/api/v1/legacy`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("api-version"), "v1");
  assert.equal(
    response.headers.get("deprecation"),
    `@${Date.parse("2026-01-01T00:00:00.000Z") / 1000}`
  );
  assert.equal(response.headers.get("sunset"), "Thu, 31 Dec 2026 00:00:00 GMT");
  assert.equal(
    response.headers.get("link"),
    '</api/v1/replacement>; rel="successor-version"'
  );
});

test("registering idempotency on an unauthenticated route is surfaced at startup", () => {
  const entries = [];
  const logger = {
    ...silentLogger,
    warn: async (event, message, context) => entries.push({ event, message, context })
  };
  const route = {
    ...apiRouteDefaults,
    method: "POST",
    path: "/api/v1/public-orders",
    description: "Create an order without authentication.",
    authType: "public",
    idempotency: { enabled: true, ttlMs: 60000 },
    requestSchema: {},
    responseSchema: anySuccessResponseSchema,
    handler: "noop"
  };
  const handlers = { noop: new TestHandler("noop", function noop() { return this.response({}); }) };

  createApiDispatcher({ routes: [route], handlers, logger });

  // 未認證請求的 idempotency scope 只能靠 client IP 區分，而 IP 在代理後方
  // 未必可信。這個組合沒有錯，但它對部署設定的依賴應該在上線前就看得見。
  const entry = entries.find(
    (candidate) => candidate.event === "api.public_idempotency_registered"
  );
  assert.ok(entry, "公開 route 啟用 idempotency 必須在啟動時被指出");
  assert.deepEqual(entry.context.apis, ["POST /api/v1/public-orders"]);
  assert.match(entry.context.resolution, /TRUST_PROXY/);

  // 需要認證的 route 不受影響：scope 來自 JWT claims，與 IP 無關。
  entries.length = 0;
  createApiDispatcher({
    routes: [{ ...route, authType: "jwt" }],
    handlers,
    logger
  });
  assert.equal(
    entries.some((candidate) => candidate.event === "api.public_idempotency_registered"),
    false
  );
});

test("idempotency replays successful responses and rejects key reuse with new input", async (t) => {
  let handlerCalls = 0;
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "POST",
        path: "/api/v1/orders",
        description: "Create an order exactly once.",
        authType: "public",
        idempotency: { enabled: true, ttlMs: 60000 },
        requestSchema: {
          body: {
            type: "object",
            required: ["sku"],
            additionalProperties: false,
            properties: { sku: { type: "string", minLength: 1 } }
          }
        },
        responseSchema: { 201: anySuccessResponseSchema[200] },
        handler: "createOrder"
      }
    ],
    handlers: {
      createOrder: new TestHandler("createOrder", function createOrder(req) {
        handlerCalls += 1;
        return this.response(
          { orderId: `order-${handlerCalls}`, sku: req.input.body.sku },
          { statusCode: 201 }
        );
      })
    },
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);
  const sendOrder = (key, sku) =>
    fetch(`${baseUrl}/api/v1/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {})
      },
      body: JSON.stringify({ sku })
    });

  const missingKey = await sendOrder(null, "SKU-1");
  assert.equal(missingKey.status, 400);
  assert.equal((await missingKey.json()).error.code, "IDEMPOTENCY_KEY_REQUIRED");

  const first = await sendOrder("create-order-1", "SKU-1");
  const firstBody = await first.json();
  const replay = await sendOrder("create-order-1", "SKU-1");
  const replayBody = await replay.json();

  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replayBody, firstBody);
  assert.equal(handlerCalls, 1);

  const conflict = await sendOrder("create-order-1", "SKU-2");
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(handlerCalls, 1);
});

test("API config rejects route syntax that Express 5 removed", () => {
  const route = (path) => [
    {
      ...apiRouteDefaults,
      method: "GET",
      path,
      description: "Route syntax check.",
      authType: "public",
      handler: "noop",
      requestSchema: emptyRequestSchema,
      responseSchema: anySuccessResponseSchema
    }
  ];
  const validate = (path) =>
    validateApiConfig(route(path), {}, defaultAuthStrategies, 1000);

  for (const path of ["/api/v1/items/:id?", "/api/v1/files/*"]) {
    assert.throws(
      () => validate(path),
      (error) => {
        assert.match(error.message, /route syntax removed in Express 5/);
        return true;
      },
      `expected ${path} to be rejected`
    );
  }

  // 合法寫法必須通過路徑檢查，錯誤只應來自後續的 handler 查找。
  for (const path of ["/api/v1/items/:id", "/api/v1/files/*splat"]) {
    assert.throws(
      () => validate(path),
      (error) => {
        assert.match(error.message, /Handler not found/);
        return true;
      },
      `expected ${path} to pass the path check`
    );
  }
});

assert.ok(defaultAuthStrategies.has("public"));
assert.ok(defaultAuthStrategies.has("jwt"));

test("API config rejects routes that Express would treat as the same path", () => {
  // Express 的 Router 預設 caseSensitive:false、strict:false，所以只差大小寫或
  // 結尾斜線的兩條 route 會匹配到同一層：後註冊的那條永遠收不到請求，它宣告的
  // authType 與 authorizationPolicies 靜靜地失效。用原始字串查重時兩條都會通過。
  const pair = (first, second) => [
    {
      ...apiRouteDefaults,
      method: "GET",
      path: first,
      description: "First route.",
      authType: "public",
      handler: "noop",
      requestSchema: emptyRequestSchema,
      responseSchema: anySuccessResponseSchema
    },
    {
      ...apiRouteDefaults,
      method: "GET",
      path: second,
      description: "Second route.",
      // 實際的危害：這條想要 jwt，卻會被上面那條 public 的攔下來。
      authType: "jwt",
      handler: "noop",
      requestSchema: emptyRequestSchema,
      responseSchema: anySuccessResponseSchema
    }
  ];
  const handlers = { noop: new TestHandler("noop", (req, res) => res.json({})) };
  const validate = (first, second) =>
    validateApiConfig(pair(first, second), handlers, defaultAuthStrategies, 1000);

  for (const [first, second] of [
    ["/api/v1/users", "/api/v1/Users"],
    ["/api/v1/users", "/api/v1/USERS"],
    ["/api/v1/items", "/api/v1/items/"],
    ["/api/v1/items/", "/api/v1/items"]
  ]) {
    assert.throws(
      () => validate(first, second),
      (error) => {
        assert.match(error.message, /Duplicate API config/);
        assert.match(error.message, /never receive a request/);
        return true;
      },
      `expected ${second} to collide with ${first}`
    );
  }

  // 真正不同的路徑仍必須通過，否則這個檢查就把正常設定也擋掉了。
  assert.doesNotThrow(() => validate("/api/v1/users", "/api/v1/user"));
  assert.doesNotThrow(() => validate("/api/v1/users", "/api/v1/users/active"));
});

test("an upload budget the instance cannot afford stops startup", async (t) => {
  // gate × maxRequestBytes 一直是被強制的，但先前沒有任何東西檢查那個乘積是不是
  // 這台機器負擔得起：設得再大也照樣啟動，然後在負載下被 OOM killer 殺掉——那些
  // 位元組是 Buffer，落在 V8 堆之外，不會有例外也不會有堆疊。
  const { FileTypeService } = await import("../src/services/filetype/FileTypeService.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const nodePath = await import("node:path");

  const fileTypes = new FileTypeService({ config: {}, services: null, options: {} });
  const directory = await mkdtemp(nodePath.join(tmpdir(), "upload-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const routes = [
    {
      ...apiRouteDefaults,
      method: "POST",
      path: "/api/v1/attachments",
      description: "Upload an attachment.",
      authType: "public",
      handler: "noop",
      requestSchema: emptyRequestSchema,
      responseSchema: anySuccessResponseSchema,
      upload: {
        enabled: true,
        directory,
        maxFileSizeBytes: 8388608,
        maxFiles: 1,
        allowedMimeTypes: ["image/png"],
        maxRequestBytes: 10485760
      }
    }
  ];
  const handlers = { noop: new TestHandler("noop", (req, res) => res.json({})) };
  const build = (apiUpload) =>
    createApiDispatcher({
      routes,
      handlers,
      logger: silentLogger,
      fileTypes,
      apiUpload
    });

  // 100 × 10MB = 1000MB，遠超過 256MB 的預算。
  assert.throws(
    () =>
      build({ maxConcurrentUploads: 100, maxUploadMemoryBytes: 268435456 }),
    (error) => {
      assert.match(error.message, /exceeds api\.upload\.maxUploadMemoryBytes/);
      assert.match(error.message, /1048576000/);
      assert.match(error.message, /outside the V8 heap/);
      return true;
    }
  );

  // 同一份 route 設定，預算配得起就必須啟動——這個檢查不能把正常設定也擋掉。
  assert.doesNotThrow(() =>
    build({ maxConcurrentUploads: 10, maxUploadMemoryBytes: 268435456 })
  );

  // TC-004/TC-006: disk routes consume their own process-wide budget.
  fileTypes.register("text/csv", { extensions: [".csv"], matches: () => true, matchesPrefix: () => true }, { override: true });
  routes[0].upload.storageMode = "disk";
  routes[0].upload.allowedMimeTypes = ["text/csv"];
  assert.doesNotThrow(() => build({
    maxConcurrentUploads: 10, maxUploadMemoryBytes: 1,
    maxConcurrentDiskUploads: 2, maxDiskUploadBytesInFlight: 2 * 10485760
  }));
  assert.throws(() => build({
    maxConcurrentUploads: 10, maxUploadMemoryBytes: 268435456,
    maxConcurrentDiskUploads: 2, maxDiskUploadBytesInFlight: 10485760
  }), /maxDiskUploadBytesInFlight/);

});

// ApplicationError 有兩個獨立的 detail 欄位：.details 只會流進伺服器端的
// log（見 errorHandler.js 呼叫 logger.error 那一段），只有 .publicDetails 會
// 被 sendError() 序列化進 HTTP 回應（見 errorHandler.js 最後呼叫 sendError 那
// 一段）。之前每一個 error factory 都只設 .details、忘了設 .publicDetails，
// 但因為既有測試都是直接呼叫 factory 檢查丟出來的 JS Error，看到的正是那個
// 有值的 .details，完全沒測過真正的 HTTP 回應——症狀只會在瀏覽器裡出現：
// FormPanel.vue 的 detailsToFieldErrors() 讀不到欄位資訊，本來該紅字的欄位
// 顯示不出來，只有一個通用 toast。這裡真的架一個 Express app、真的走
// dispatcher／errorHandler／sendError 全部三層，再用 fetch() 發一個 HTTP
// 請求，斷言 JSON 回應本體的 error.details ——不是斷言丟出來的 Error 物件本
// 身——才會在這個 class 的錯誤重新出現時真的紅燈。
test("an ApplicationError's publicDetails, not just details, reaches the HTTP response body", async (t) => {
  const dispatcher = createApiDispatcher({
    routes: [
      {
        ...apiRouteDefaults,
        method: "POST",
        path: "/api/v1/skus",
        description: "Create a SKU (test double for the conflict path).",
        authType: "public",
        requestSchema: emptyRequestSchema,
        responseSchema: anySuccessResponseSchema,
        handler: "createSkuHandler"
      }
    ],
    handlers: {
      createSkuHandler: new TestHandler("createSkuHandler", () => {
        throw skuCodeTaken("VC-001");
      })
    },
    logger: silentLogger
  });
  const baseUrl = await startTestServer(t, dispatcher);

  const response = await fetch(`${baseUrl}/api/v1/skus`, { method: "POST" });
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.error.code, "SKU_CODE_TAKEN");
  assert.deepEqual(body.error.details, { skuCode: "VC-001" });
});


test("handler authorization preflight is awaited before initial execution and cached replay", async t => {
  let revoked = false, preflights = 0, executions = 0;
  const handler = new TestHandler("guardedCommand", function () {
    executions++;
    assert.equal(preflights, 1);
    return this.response({ id: 1 });
  });
  handler.authorizeRequest = async () => {
    await Promise.resolve();
    preflights++;
    if (revoked) throw new ApplicationError("Permission revoked", { code: "PERMISSION_STALE", statusCode: 403 });
    return true;
  };
  const dispatcher = createApiDispatcher({ routes: [{ ...apiRouteDefaults, method: "POST", path: "/api/v1/guarded-command",
    description: "Guard cached command responses", authType: "jwt", idempotency: { enabled: true },
    requestSchema: emptyRequestSchema, responseSchema: anySuccessResponseSchema, handler: "guardedCommand" }],
  handlers: { guardedCommand: handler }, logger: silentLogger });
  const url = await startTestServer(t, dispatcher), token = await issueAccessToken({}, { subject: "7" });
  const send = () => fetch(`${url}/api/v1/guarded-command`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": "guarded-1" } });
  assert.equal((await send()).status, 200);
  const replay = await send();
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  revoked = true;
  const denied = await send();
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "PERMISSION_STALE");
  assert.equal(preflights, 3);
  assert.equal(executions, 1);
});

test("authorization preflight denies false/failure and rejects malformed declarations", async t => {
  for (const mode of ["false", "failure"]) {
    let executions = 0;
    const handler = new TestHandler(`preflight_${mode}`, () => { executions++; return {}; });
    handler.authorizeRequest = async () => {
      if (mode === "failure") throw new ApplicationError("Database unavailable", { code: "SALES_DEPENDENCY_UNAVAILABLE", statusCode: 503 });
      return false;
    };
    const route = { ...apiRouteDefaults, method: "POST", path: `/api/v1/preflight-${mode}`, description: "Fail closed",
      authType: "public", requestSchema: emptyRequestSchema, responseSchema: anySuccessResponseSchema, handler: handler.handlerName };
    const dispatcher = createApiDispatcher({ routes: [route], handlers: { [handler.handlerName]: handler }, logger: silentLogger });
    const url = await startTestServer(t, dispatcher);
    assert.equal((await fetch(`${url}${route.path}`, { method: "POST" })).status, mode === "false" ? 403 : 503);
    assert.equal(executions, 0);
    handler.authorizeRequest = true;
    assert.throws(() => createApiDispatcher({ routes: [route], handlers: { [handler.handlerName]: handler }, logger: silentLogger }), /Invalid authorization preflight/u);
  }
});

test("request timeout cancels an authorization preflight before command execution", async t => {
  let executions = 0, aborted = false;
  const handler = new TestHandler("timedPreflight", () => { executions++; return {}; });
  handler.authorizeRequest = req => new Promise(resolve => {
    req.requestTimeout.signal.addEventListener("abort", () => { aborted = true; resolve(true); }, { once: true });
  });
  const route = { ...apiRouteDefaults, method: "POST", path: "/api/v1/timed-preflight", description: "Cancel pending preflight",
    timeoutMs: 30, authType: "public", requestSchema: emptyRequestSchema, responseSchema: anySuccessResponseSchema, handler: "timedPreflight" };
  const dispatcher = createApiDispatcher({ routes: [route], handlers: { timedPreflight: handler }, logger: silentLogger });
  const url = await startTestServer(t, dispatcher);
  const response = await fetch(`${url}${route.path}`, { method: "POST" });
  assert.equal(response.status, 504);
  assert.equal(aborted, true);
  assert.equal(executions, 0);
});
