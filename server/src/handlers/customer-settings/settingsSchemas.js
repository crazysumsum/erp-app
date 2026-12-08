export const EMPTY_OBJECT_SCHEMA = Object.freeze({ type: "object", additionalProperties: false, properties: Object.freeze({}) });

export const CUSTOMER_SETTINGS_SCHEMA = Object.freeze({
  type: "object",
  required: Object.freeze(["requireActivationApproval", "version", "updatedAt", "updatedBy"]),
  additionalProperties: false,
  properties: Object.freeze({
    requireActivationApproval: Object.freeze({ type: "boolean" }),
    version: Object.freeze({ type: "integer", minimum: 1 }),
    updatedAt: Object.freeze({ type: "integer", minimum: 0 }),
    updatedBy: Object.freeze({ type: ["integer", "null"] })
  })
});

export const CUSTOMER_SETTINGS_UPDATE_SCHEMA = Object.freeze({
  type: "object",
  required: Object.freeze(["requireActivationApproval", "version", "reason", "password"]),
  additionalProperties: false,
  properties: Object.freeze({
    requireActivationApproval: Object.freeze({ type: "boolean" }),
    version: Object.freeze({ type: "integer", minimum: 1 }),
    reason: Object.freeze({ type: "string", trim: true, minLength: 5, maxLength: 500 }),
    password: Object.freeze({ type: "string", minLength: 1, maxLength: 1024 })
  })
});

const SETTING_HISTORY_SNAPSHOT_SCHEMA = Object.freeze({
  type: "object",
  required: Object.freeze(["requireActivationApproval"]),
  additionalProperties: false,
  properties: Object.freeze({ requireActivationApproval: Object.freeze({ type: ["boolean", "null"] }) })
});

const SETTING_HISTORY_ITEM_SCHEMA = Object.freeze({
  type: "object",
  required: Object.freeze(["id", "occurredAt", "actorUsername", "reason", "before", "after"]),
  additionalProperties: false,
  properties: Object.freeze({
    id: Object.freeze({ type: "integer", minimum: 1 }),
    occurredAt: Object.freeze({ type: "integer", minimum: 0 }),
    actorUsername: Object.freeze({ type: "string" }),
    reason: Object.freeze({ type: "string" }),
    before: SETTING_HISTORY_SNAPSHOT_SCHEMA,
    after: SETTING_HISTORY_SNAPSHOT_SCHEMA
  })
});

export const CUSTOMER_SETTINGS_HISTORY_QUERY = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: Object.freeze({ page: Object.freeze({ type: "integer", minimum: 1, maximum: 10000 }) })
});

export const CUSTOMER_SETTINGS_HISTORY_SCHEMA = Object.freeze({
  type: "object",
  required: Object.freeze(["items", "total", "page", "pageSize"]),
  additionalProperties: false,
  properties: Object.freeze({
    items: Object.freeze({ type: "array", items: SETTING_HISTORY_ITEM_SCHEMA }),
    total: Object.freeze({ type: "integer", minimum: 0 }),
    page: Object.freeze({ type: "integer", minimum: 1, maximum: 10000 }),
    pageSize: Object.freeze({ const: 20 })
  })
});
