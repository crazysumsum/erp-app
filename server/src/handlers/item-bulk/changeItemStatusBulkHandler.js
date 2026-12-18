import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { ItemAdminService } from "../../modules/item/ItemAdminService.js";
import {
  EMPTY_OBJECT_SCHEMA,
  ITEM_MGMT_POLICY,
  PASSWORD_SCHEMA,
  REASON_SCHEMA,
  VERSION_SCHEMA
} from "../items/itemSchemas.js";

const BULK_STATUS_ACTIONS = Object.freeze(["activate", "deactivate", "discontinue", "archive", "restore"]);

const BULK_TARGET_SCHEMA = Object.freeze({
  type: "object",
  required: ["id", "version"],
  additionalProperties: false,
  properties: {
    id: { type: "integer", minimum: 1 },
    version: VERSION_SCHEMA
  }
});

const targetProperties = {
  targetType: { type: "string", enum: ["item", "sku"] },
  targets: { type: "array", minItems: 1, maxItems: 100, items: BULK_TARGET_SCHEMA }
};

const BULK_STATUS_CHANGE_BODY_SCHEMA = Object.freeze({
  type: "object",
  required: ["targetType", "action", "targets", "reason", "password"],
  additionalProperties: false,
  properties: {
    ...targetProperties,
    action: { type: "string", enum: [...BULK_STATUS_ACTIONS] },
    reason: REASON_SCHEMA,
    password: PASSWORD_SCHEMA
  }
});

const BULK_STATUS_CHANGE_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  required: ["results"],
  additionalProperties: false,
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "status"],
        additionalProperties: false,
        properties: {
          id: { type: "integer" },
          status: { type: "string" }
        }
      }
    }
  }
});

function adminService(services) {
  return new ItemAdminService({
    database: services.require("mysqldatabase"),
    logger: services.require("logging").logger,
    time: services.require("time")
  });
}

function actorContext(req) {
  return {
    actorId: Number(req.auth.claims.sub),
    claimedRoles: req.auth.claims.roles,
    claimedPermissions: req.auth.claims.permissions
  };
}

function requestMeta(req) {
  return {
    requestId: req.requestId,
    ip: req.ip || req.socket?.remoteAddress || ""
  };
}

/**
 * 最多 100 筆 Item／SKU 的全有全無批量狀態變更。設計說明見
 * docs/items_management/design_spec.md §6.4、§8.1。`jwt-password`：一次
 * 可以影響 100 筆資料，屬於高風險操作，同單筆 discontinue／archive／restore
 * 一致。實際邏輯全部重用單筆狀態方法抽出嚟嘅 private helper，見
 * `ItemAdminService.bulkChangeStatus()` 的說明。
 */
export class ChangeItemStatusBulkHandler extends BaseRequestHandler {
  static handlerName = "changeItemStatusBulk";

  static api = {
    method: "POST",
    path: "/api/v1/item-bulk/status/change",
    description: "最多 100 筆 Item／SKU 的全有全無批量狀態變更。",
    authType: "jwt-password",
    authorizationPolicies: ITEM_MGMT_POLICY,
    requestSchema: {
      params: EMPTY_OBJECT_SCHEMA,
      query: EMPTY_OBJECT_SCHEMA,
      body: BULK_STATUS_CHANGE_BODY_SCHEMA
    },
    responseSchema: { 200: BULK_STATUS_CHANGE_RESPONSE_SCHEMA }
  };

  constructor(services = {}) {
    super(services);
    this.itemAdmin = adminService(services);
  }

  async execute(req) {
    const results = await this.itemAdmin.bulkChangeStatus({
      ...actorContext(req),
      targetType: req.input.body.targetType,
      action: req.input.body.action,
      targets: req.input.body.targets,
      reason: req.input.body.reason,
      ...requestMeta(req)
    });

    return this.response({ results });
  }
}

const documentSegment = {
  type: "object", additionalProperties: false,
  properties: { message: { type: "string" }, numbers: { type: "array", items: { type: "string" } } }
};

export class PreviewItemDeactivationHandler extends BaseRequestHandler {
  static handlerName = "previewItemDeactivation";
  static api = {
    method: "POST",
    path: "/api/v1/item-bulk/status/deactivation-preview",
    description: "停用前查閱啟用中 SKU 的在途調撥及已分配未出貨銷售單。",
    authorizationPolicies: ITEM_MGMT_POLICY,
    inputCoercion: false,
    requestSchema: {
      params: EMPTY_OBJECT_SCHEMA, query: EMPTY_OBJECT_SCHEMA,
      body: { type: "object", required: ["targetType", "targets"], additionalProperties: false, properties: targetProperties }
    },
    responseSchema: {
      200: {
        type: "object", required: ["queriedAt", "skus"], additionalProperties: false,
        properties: {
          queriedAt: { type: "integer" },
          skus: {
            type: "array",
            items: {
              type: "object", required: ["skuCode", "transfers", "salesOrders"], additionalProperties: false,
              properties: { skuCode: { type: "string" }, transfers: documentSegment, salesOrders: documentSegment }
            }
          }
        }
      }
    }
  };

  constructor(services = {}) {
    super(services);
    this.itemAdmin = adminService(services);
  }

  async execute(req) {
    return this.response(await this.itemAdmin.previewDeactivation({ ...actorContext(req), ...req.input.body }));
  }
}
