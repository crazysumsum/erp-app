import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { AuditLogService } from "../../modules/audit/AuditLogService.js";
import { assertDeviceReviewer } from "./assertDeviceReviewer.js";
import { DEVICE_MGMT_POLICY, EMPTY_OBJECT_SCHEMA, EXACT_USERNAME_SCHEMA } from "./deviceBindingSchemas.js";

const APPROVED_BINDING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "deviceIdPrefix", "label", "requestedAt", "reviewedAt"],
  properties: {
    id: { type: "integer", minimum: 1 },
    deviceIdPrefix: { type: "string", maxLength: 16 },
    label: { type: "string" },
    requestedAt: { type: "integer" },
    reviewedAt: { type: ["integer", "null"] }
  }
};

export class ApprovedDevicesHandler extends BaseRequestHandler {
  static handlerName = "approvedDevices";
  static api = {
    method: "POST",
    path: "/api/v1/device/bindings/approved",
    description: "按完整帳號查詢他人已核准的設備。",
    authorizationPolicies: DEVICE_MGMT_POLICY,
    inputCoercion: false,
    requestSchema: {
      params: EMPTY_OBJECT_SCHEMA,
      query: EMPTY_OBJECT_SCHEMA,
      body: {
        type: "object",
        additionalProperties: false,
        required: ["username"],
        properties: { username: EXACT_USERNAME_SCHEMA }
      }
    },
    responseSchema: {
      200: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: { items: { type: "array", items: APPROVED_BINDING_SCHEMA } }
      }
    }
  };

  constructor(services = {}) {
    super(services);
    this.database = services.require("mysqldatabase");
    this.deviceBinding = services.require("deviceBinding");
    this.auditLog = new AuditLogService({ database: this.database, logger: this.logger, time: this.time });
  }

  async execute(req) {
    const { username } = req.input.body;
    const items = await this.database.withTransaction(async connection => {
      const actor = await assertDeviceReviewer(connection, req.auth.claims);
      if (actor.username === username) {
        throw new ApplicationError("Device review requires another reviewer", {
          statusCode: 403, code: "DEVICE_SELF_REVIEW_DENIED", publicCode: "DEVICE_SELF_REVIEW_DENIED"
        });
      }
      const rows = await this.deviceBinding.listApprovedByUsername(username, connection);
      await this.auditLog.record(connection, {
        actorUserId: actor.id, actorUsername: actor.username, action: "device.lookup",
        targetType: "user", targetId: null, targetLabel: username, detail: { count: rows.length },
        requestId: req.requestId, ip: req.ip || req.socket?.remoteAddress || ""
      });
      return rows.map(row => ({
        id: Number(row.id),
        deviceIdPrefix: row.device_id_prefix,
        label: row.label ?? "",
        requestedAt: Number(row.requested_at),
        reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at)
      }));
    }, { isolationLevel: "SERIALIZABLE" });

    return this.response({ items });
  }
}
