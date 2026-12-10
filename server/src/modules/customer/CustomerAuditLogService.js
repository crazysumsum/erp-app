import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { assertActorFresh } from "../authorization/directoryLookups.js";
import { customerNotFound } from "./customerErrors.js";

const MAX_DETAIL_BYTES = 8192;

const ACTIONS = new Set([
  "customer.create",
  "customer.update",
  "customer.code_change",
  "customer.activate",
  "customer.suspend",
  "customer.reactivate",
  "customer.archive",
  "customer.restore",
  "customer.delete",
  "customer.block",
  "customer.unblock",
  "customer.status",
  "customer.address.create",
  "customer.address.update",
  "customer.address.deactivate",
  "customer.contact.create",
  "customer.contact.update",
  "customer.contact.deactivate",
  "customer.identifier.create",
  "customer.identifier.update",
  "customer.identifier.deactivate",
  "customer.credit.create",
  "customer.credit.update",
  "customer.credit.clear",
  "bank.create",
  "bank.update",
  "bank.default",
  "bank.deactivate",
  "bank.reveal",
  "bank.key_rotated",
  "bank.reindexed",
  "attachment.upload",
  "attachment.view",
  "attachment.download",
  "attachment.update",
  "attachment.deactivate",
  "attachment.delete",
  "import.upload",
  "import.precheck",
  "import.confirm",
  "import.complete",
  "import.cancel",
  "import.result_download",
  "export.create",
  "export.download",
  "setting.update",
  "catalog.create",
  "catalog.update",
  "catalog.deactivate",
  "approval.submit",
  "approval.withdraw",
  "approval.invalidate",
  "approval.approve",
  "approval.reject",
  "approval.reassign"
]);

const ROOT_AUDIT_FIELDS = new Set([
  "id",
  "customerCode",
  "legalName",
  "tradingName",
  "defaultCurrencyCode",
  "defaultPaymentTermId",
  "accountManagerUserId",
  "categoryId",
  "industryId",
  "territoryId",
  "website",
  "generalPhone",
  "generalEmail",
  "status",
  "everActivatedAt",
  "version",
  "label",
  "recipientCompanyDepartment",
  "addressLine1",
  "addressLine2",
  "addressLine3",
  "city",
  "stateRegion",
  "postalCode",
  "countryCode",
  "name",
  "jobTitle",
  "department",
  "email",
  "phone",
  "mobile",
  "preferredLanguage",
  "sortOrder",
  "purposes",
  "identifierType",
  "issuerCountryCode",
  "validFrom",
  "expiresAt",
  "configured",
  "creditLimit",
  "currencyCode",
  "creditStatus",
  "policyVersion",
  "requireActivationApproval",
  "code",
  "description",
  "sortOrder",
  "assignedApproverId",
  "customerVersion",
  "requestStatus",
  "maskedAccountNumber",
  "isDefault",
  "revealed",
  "keyRotationCount",
  "reindexCount",
  "displayName",
  "documentType",
  "sensitivity",
  "mimeType",
  "sizeBytes",
  "storageClass",
  "scanStatus",
  "status",
  "errorCode",
  "mode",
  "authorizationRequestId",
  "templateVersion",
  "recovered",
  "totalCount",
  "validCount",
  "warningCount",
  "invalidCount",
  "successCount",
  "failedCount",
  "skippedCount",
  "filterSnapshot"
]);

const HISTORY_ACTIONS = [
  "customer.create", "customer.update", "customer.code_change", "customer.status",
  "customer.activate", "customer.suspend", "customer.reactivate", "customer.block", "customer.unblock",
  "customer.archive", "customer.restore", "customer.delete",
  "customer.address.create", "customer.address.update", "customer.address.deactivate",
  "customer.contact.create", "customer.contact.update", "customer.contact.deactivate",
  "customer.identifier.create", "customer.identifier.update", "customer.identifier.deactivate",
  "customer.credit.create", "customer.credit.update", "customer.credit.clear",
  "approval.submit", "approval.withdraw", "approval.invalidate", "approval.approve", "approval.reject", "approval.reassign",
  "bank.create", "bank.update", "bank.default", "bank.deactivate",
  "attachment.upload", "attachment.update", "attachment.deactivate", "attachment.delete"
];
const HISTORY_ACTION_PARAMS = HISTORY_ACTIONS.map(() => "?").join(", ");

const BANK_UPDATE_FIELDS = [
  "accountHolderName", "bankName", "bankCountryCode", "bankCode", "branchCode", "swiftBic",
  "accountCurrencyCode", "purposeCode", "accountNumber"
];

function allowlistedSnapshot(value, action) {
  if (value === null || value === undefined) return undefined;
  const fields = Object.fromEntries(
    Object.entries(value).filter(([field, fieldValue]) => ROOT_AUDIT_FIELDS.has(field) && fieldValue !== undefined)
  );
  if (action === "bank.update" && Array.isArray(value.changedFields)) {
    const changed = new Set(value.changedFields);
    fields.changedFields = BANK_UPDATE_FIELDS.filter(field => changed.has(field));
  }
  return fields;
}

function historySnapshot(snapshot, action) {
  const fields = allowlistedSnapshot(snapshot, action);
  if (!fields) return undefined;
  const safe = Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
    key !== "maskedAccountNumber" && (value === null || ["string", "number", "boolean"].includes(typeof value))
  ));
  if (typeof fields.maskedAccountNumber === "string" && /^[•*]+[A-Z0-9]{0,4}$/iu.test(fields.maskedAccountNumber)) {
    safe.maskedAccountNumber = fields.maskedAccountNumber;
  }
  if (fields.changedFields) safe.changedFields = fields.changedFields;
  if (Array.isArray(fields.purposes)) {
    safe.purposes = fields.purposes
      .filter(purpose => typeof purpose?.code === "string" && typeof purpose.isDefault === "boolean")
      .map(({ code, isDefault }) => ({ code, isDefault }));
  }
  return safe;
}

function historyDetail(detail, action) {
  const before = historySnapshot(detail?.before, action);
  const after = historySnapshot(detail?.after, action);
  return before || after ? { ...(before && { before }), ...(after && { after }) } : null;
}

function settingHistorySnapshot(snapshot) {
  const value = snapshot?.requireActivationApproval;
  return { requireActivationApproval: typeof value === "boolean" ? value : null };
}

function boundedDetail(detail, action) {
  if (detail === null || detail === undefined) return null;
  const value = {};
  const before = allowlistedSnapshot(detail.before, action);
  const after = allowlistedSnapshot(detail.after, action);
  if (before !== undefined) value.before = before;
  if (after !== undefined) value.after = after;
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > MAX_DETAIL_BYTES) {
    throw new Error("Customer audit detail exceeds 8192 bytes");
  }
  return serialized;
}

function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
}

export class CustomerAuditLogService {
  constructor({ database } = {}) {
    this.database = database;
  }

  async list({ customerId, page, pageSize, action, actor: actorUsername, targetType, from, to, ...actorInput }) {
    const actor = await assertActorFresh(this.database, actorInput);
    if (!actor.permissions.includes("customer.view")) {
      throw new ApplicationError("Customer history requires customer.view", {
        code: "Forbidden", statusCode: 403, publicMessage: "沒有查看客戶變更歷程的權限"
      });
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new ApplicationError("Customer audit date range is reversed", {
        code: "CUSTOMER_AUDIT_RANGE_INVALID", statusCode: 400, publicMessage: "結束日期不可早於開始日期"
      });
    }
    const [[customer]] = await this.database.query("SELECT id FROM customers WHERE id = ?", [customerId]);
    if (!customer) throw customerNotFound(customerId);

    // Match the attachment list's owner, status and sensitivity rules. Failed attachment attempts are not changes.
    const conditions = [
      "audit.customer_id = ?",
      `audit.action IN (${HISTORY_ACTION_PARAMS})`,
      `(audit.action NOT LIKE 'attachment.%' OR (
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(audit.detail, '$.after.status')), '') <> 'failed'
          AND EXISTS (
            SELECT 1 FROM customer_attachments attachment
            WHERE attachment.id = audit.target_id AND attachment.customer_id = audit.customer_id
              AND attachment.status IN ('active', 'inactive')
              AND (attachment.sensitivity = 'general' OR (attachment.sensitivity = 'bank_sensitive' AND ?))
          )
        ))`
    ];
    const params = [customerId, ...HISTORY_ACTIONS, actor.permissions.includes("customer.bank.view")];
    for (const [condition, value] of [
      ["audit.action = ?", action], ["audit.actor_username = ?", actorUsername?.trim()],
      ["audit.target_type = ?", targetType], ["audit.occurred_at >= ?", from], ["audit.occurred_at <= ?", to]
    ]) {
      if (value !== undefined) {
        conditions.push(condition);
        params.push(value);
      }
    }
    const where = conditions.join(" AND ");
    const [[{ total }]] = await this.database.query(
      `SELECT COUNT(*) AS total FROM customer_audit_logs audit WHERE ${where}`, params
    );
    const [rows] = await this.database.query(
      `SELECT id, occurred_at, actor_username, action, target_type, target_label, reason, detail, request_id
         FROM customer_audit_logs audit WHERE ${where}
         ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    return { items: rows.map(row => ({
      id: Number(row.id), occurredAt: Number(row.occurred_at), actorUsername: row.actor_username,
      action: row.action, targetType: row.target_type, targetLabel: row.target_label, reason: row.reason,
      detail: historyDetail(row.detail, row.action), requestId: row.request_id
    })), total: Number(total), page, pageSize };
  }

  async listSettingsHistory({ page = 1, ...actorInput }) {
    const actor = await assertActorFresh(this.database, actorInput);
    if (!actor.permissions.includes("customer.view") || !actor.permissions.includes("customer.settings")) {
      throw new ApplicationError("Customer settings history requires customer settings authority", {
        code: "Forbidden", statusCode: 403, publicMessage: "沒有查看客戶設定變更歷程的權限"
      });
    }

    const pageSize = 20;
    const conditions = "target_type = 'setting' AND target_id = 1 AND action = 'setting.update' AND customer_id IS NULL";
    const [[{ total }]] = await this.database.query(
      `SELECT COUNT(*) AS total FROM customer_audit_logs WHERE ${conditions}`
    );
    const [rows] = await this.database.query(
      `SELECT id, occurred_at, actor_username, reason, detail
         FROM customer_audit_logs WHERE ${conditions}
         ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
      [pageSize, (page - 1) * pageSize]
    );
    return {
      items: rows.map((row) => ({
        id: Number(row.id), occurredAt: Number(row.occurred_at), actorUsername: row.actor_username,
        reason: row.reason, before: settingHistorySnapshot(row.detail?.before),
        after: settingHistorySnapshot(row.detail?.after)
      })),
      total: Number(total), page, pageSize
    };
  }

  async record(connection, input) {
    if (!connection || typeof connection.execute !== "function") {
      throw new TypeError("A transaction connection is required");
    }
    if (!ACTIONS.has(input.action)) {
      throw new TypeError(`Unsupported Customer audit action: ${input.action}`);
    }
    await connection.execute(
      `INSERT INTO customer_audit_logs
         (occurred_at, actor_user_id, actor_username, action, target_type, target_id,
          customer_id, target_label, reason, detail, request_id, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(input.occurredAt),
        numberOrNull(input.actorUserId),
        String(input.actorUsername ?? ""),
        input.action,
        String(input.targetType),
        numberOrNull(input.targetId),
        numberOrNull(input.customerId),
        String(input.targetLabel ?? ""),
        String(input.reason ?? ""),
        boundedDetail(input.detail, input.action),
        String(input.requestId ?? ""),
        String(input.ip ?? "")
      ]
    );
  }
}
