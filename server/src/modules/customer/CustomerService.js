import { CustomerAuditLogService } from "./CustomerAuditLogService.js";
import { CustomerOperationService } from "./CustomerOperationService.js";
import { CustomerApprovalService } from "./CustomerApprovalService.js";
import { assertNoCustomerOpenFlows, createCustomerOpenFlowCheckers, isCustomerLockConflict } from "./customerOpenFlowCheckers.js";
import {
  creditPolicyInvalid,
  customerCodeTaken,
  customerLifecycleConflict,
  customerLifecycleInvalid,
  customerLegalNameTaken,
  customerNotFound,
  customerReferenceNotUsable,
  versionConflict
} from "./customerErrors.js";
import {
  normalizeCustomerCode,
  normalizeIdentifierValue,
  normalizeLegalName,
  normalizeTradingName
} from "./customerNormalization.js";
import { toCustomerDetail, toCustomerSummary } from "./customerProjections.js";
import { CUSTOMER_ROUTE_POLICIES } from "./customerPermissions.js";
import { assertMissingFilterAccess, CUSTOMER_MISSING_FILTERS, requiresBankView } from "./customerMissingFilters.js";
import { assertActorFresh } from "../authorization/directoryLookups.js";
import { BusinessMasterProvider } from "../businessMaster/BusinessMasterProvider.js";
import { BusinessMasterRepository } from "../businessMaster/BusinessMasterRepository.js";

const CUSTOMER_COLUMNS = `id, customer_code, customer_code_key, legal_name, legal_name_key, trading_name, trading_name_key, default_currency_code,
  default_payment_term_id, account_manager_user_id, category_id, industry_id, territory_id,
  website, general_phone, general_email, notes, status, ever_activated_at, version,
  created_at, updated_at, created_by, updated_by`;

const DUPLICATE_COLUMNS = CUSTOMER_COLUMNS;

const LIST_REFERENCE_COLUMNS = "term.name AS payment_term_name, manager.display_name AS account_manager_name";
const LIST_REFERENCE_JOINS = `LEFT JOIN payment_terms term ON term.id = c.default_payment_term_id
  LEFT JOIN users manager ON manager.id = c.account_manager_user_id`;
const DETAIL_REFERENCE_COLUMNS = `${LIST_REFERENCE_COLUMNS}, category.name AS category_name,
  industry.name AS industry_name, territory.name AS territory_name`;
const DETAIL_REFERENCE_JOINS = `${LIST_REFERENCE_JOINS}
  LEFT JOIN customer_categories category ON category.id = c.category_id
  LEFT JOIN customer_industries industry ON industry.id = c.industry_id
  LEFT JOIN customer_territories territory ON territory.id = c.territory_id`;

const SORT_COLUMNS = Object.freeze({
  code: "customer_code_key",
  legalName: "legal_name_key",
  accountManager: "account_manager_user_id",
  status: "status",
  updatedAt: "updated_at"
});

function nullableNumber(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError("Customer reference ID is invalid");
  return number;
}

function optionalText(value, field, maxLength) {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  const text = value.trim();
  if ([...text].length > maxLength || /[\p{Cc}]/u.test(text)) {
    throw new TypeError(`${field} is invalid`);
  }
  return text;
}

function customerInput(input) {
  const code = normalizeCustomerCode(input.customerCode);
  const legalName = normalizeLegalName(input.legalName);
  const tradingName = normalizeTradingName(input.tradingName ?? "");
  const website = optionalText(input.website, "website", 500);
  const generalEmail = optionalText(input.generalEmail, "generalEmail", 254);
  if (website) {
    let protocol;
    try { protocol = new URL(website).protocol; } catch { throw new TypeError("website is invalid"); }
    if (protocol !== "http:" && protocol !== "https:") throw new TypeError("website is invalid");
  }
  if (generalEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(generalEmail)) throw new TypeError("generalEmail is invalid");
  return {
    customerCode: code.value,
    customerCodeKey: code.key,
    legalName: legalName.value,
    legalNameKey: legalName.key,
    tradingName: tradingName.value,
    tradingNameKey: tradingName.key,
    defaultCurrencyCode: input.defaultCurrencyCode ?? null,
    defaultPaymentTermId: nullableNumber(input.defaultPaymentTermId),
    accountManagerUserId: nullableNumber(input.accountManagerUserId),
    categoryId: nullableNumber(input.categoryId),
    industryId: nullableNumber(input.industryId),
    territoryId: nullableNumber(input.territoryId),
    website,
    generalPhone: optionalText(input.generalPhone, "generalPhone", 50),
    generalEmail,
    notes: optionalText(input.notes, "notes", 2000)
  };
}

function duplicate(error) {
  if ((error?.cause?.code || error?.code) !== "ER_DUP_ENTRY") throw error;
  if (String(error?.cause?.message ?? error?.message ?? "").includes("uq_customers_legal_name_key")) throw customerLegalNameTaken();
  throw customerCodeTaken();
}

function prefix(value) {
  return `${value.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
}

function list(value) {
  if (value === undefined || value === null || value === "") return [];
  return Array.isArray(value) ? value : [value];
}

function epoch(value, field) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new TypeError(`${field} is invalid`);
  return number;
}

function purposesByOwner(rows, ownerColumn) {
  const result = new Map();
  for (const row of rows) {
    const id = Number(row[ownerColumn]);
    if (!result.has(id)) result.set(id, []);
    result.get(id).push({ code: row.purpose_code, isDefault: Boolean(row.is_default) });
  }
  return result;
}

const IMPORT_IDENTIFIER_SEPARATORS = Object.freeze({
  company_registration: [" ", "-"], business_registration: [" ", "-"], tax: [" ", "-"], other: []
});

async function insertImportPurposes(connection, { type, ownerId, customerId, purposes, nowMs, actorId }) {
  const ownerColumn = `${type}_id`;
  for (const purpose of purposes ?? []) {
    await connection.execute(
      `INSERT INTO customer_${type}_purposes
         (${ownerColumn}, customer_id, purpose_code, is_default, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [ownerId, customerId, purpose.code, purpose.isDefault ? 1 : 0, nowMs, nowMs, actorId, actorId]
    );
  }
}

async function insertImportChildren(connection, { customerId, payload, nowMs, actorId }) {
  if (payload.address) {
    const value = payload.address;
    const [result] = await connection.execute(
      `INSERT INTO customer_addresses
         (customer_id, label, recipient_company_department, address_line1, address_line2, address_line3,
          city, state_region, postal_code, country_code, phone, notes, sort_order, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [customerId, value.label, value.recipientCompanyDepartment, value.addressLine1, value.addressLine2,
        value.addressLine3, value.city, value.stateRegion, value.postalCode, value.countryCode || null,
        value.phone, value.notes, value.sortOrder, nowMs, nowMs, actorId, actorId]
    );
    await insertImportPurposes(connection, { type: "address", ownerId: Number(result.insertId), customerId, purposes: value.purposes, nowMs, actorId });
  }
  if (payload.contact) {
    const value = payload.contact;
    const [result] = await connection.execute(
      `INSERT INTO customer_contacts
         (customer_id, name, job_title, department, email, phone, mobile, preferred_language, notes,
          sort_order, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [customerId, value.name, value.jobTitle, value.department, value.email, value.phone, value.mobile,
        value.preferredLanguage, value.notes, value.sortOrder, nowMs, nowMs, actorId, actorId]
    );
    await insertImportPurposes(connection, { type: "contact", ownerId: Number(result.insertId), customerId, purposes: value.purposes, nowMs, actorId });
  }
  if (payload.identifier) {
    const value = payload.identifier;
    const separators = IMPORT_IDENTIFIER_SEPARATORS[value.identifierType];
    if (!separators) throw new TypeError("Customer import identifier type is invalid");
    const normalized = normalizeIdentifierValue(value.identifierValue, { removableSeparators: separators });
    await connection.execute(
      `INSERT INTO customer_identifiers
         (customer_id, identifier_type, issuer_country_code, identifier_value, identifier_value_key,
          valid_from, expires_at, notes, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [customerId, value.identifierType, value.issuerCountryCode, normalized.value, normalized.key,
        value.validFrom, value.expiresAt, value.notes, nowMs, nowMs, actorId, actorId]
    );
  }
}

function handleLifecycleConflict(error) {
  // Never translate an indeterminate commit or rollback into a retryable conflict.
  const cause = error?.code === "DATABASE_TRANSACTION_FAILED" ? error.cause : error;
  if (!isCustomerLockConflict(cause)) throw error;
  throw customerLifecycleConflict("CUSTOMER_CONCURRENT_OPERATION", "客戶資料正由其他操作處理，請稍後重試");
}

export class CustomerService {
  constructor({ database, time, logger, audit = new CustomerAuditLogService(), operations = new CustomerOperationService(), actorVerifier = assertActorFresh, businessMaster, approvals, openFlowCheckers = createCustomerOpenFlowCheckers() } = {}) {
    if (!database || !time) throw new TypeError("CustomerService requires database and time");
    this.database = database;
    this.time = time;
    this.logger = logger;
    this.audit = audit;
    this.operations = operations;
    this.actorVerifier = actorVerifier;
    this.businessMaster = businessMaster ?? new BusinessMasterProvider({ database, repository: new BusinessMasterRepository() });
    this.approvals = approvals ?? new CustomerApprovalService({ database, time, audit });
    this.openFlowCheckers = openFlowCheckers;
  }

  async create({ actorId, claimedRoles, claimedPermissions, idempotencyKey, requestId, ip, activate = false, approverUserId, requestNote, ...input }) {
    if (typeof activate !== "boolean") throw new TypeError("activate must be a boolean");
    const customer = customerInput(input);
    return this.database.withTransaction(async (connection) => {
      const actor = await this.actorVerifier(connection, { actorId, claimedRoles, claimedPermissions });
      const nowMs = this.time.nowMs();
      const started = await this.operations.begin(connection, {
        actorId,
        routeKey: "customer.create",
        idempotencyKey,
        payload: { customer, activate, approverUserId: approverUserId ?? null, requestNote: requestNote ?? "" },
        nowMs
      });
      if (started.replay) return this.#replayedCustomer(connection, started.replay);

      const setting = activate
        ? (await connection.query("SELECT require_activation_approval, version FROM customer_settings WHERE id = 1 FOR SHARE"))[0][0]
        : null;
      if (activate && !setting) throw customerLifecycleConflict("CUSTOMER_SETTINGS_MISSING", "客戶設定尚未初始化");
      if (activate && Number(setting.require_activation_approval) !== 1 && approverUserId !== undefined && approverUserId !== null) {
        throw customerLifecycleInvalid("APPROVER_NOT_REQUIRED", "目前設定不需要指定審批人", { field: "approverUserId" });
      }

      await this.#assertNewDefaults(connection, customer);

      let id;
      try {
        const [result] = await connection.execute(
          `INSERT INTO customers
             (customer_code, customer_code_key, legal_name, legal_name_key, trading_name, trading_name_key,
              default_currency_code, default_payment_term_id, account_manager_user_id, category_id, industry_id,
              territory_id, website, general_phone, general_email, notes, status, version,
              created_at, updated_at, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?)`,
          [customer.customerCode, customer.customerCodeKey, customer.legalName, customer.legalNameKey,
            customer.tradingName, customer.tradingNameKey, customer.defaultCurrencyCode,
            customer.defaultPaymentTermId, customer.accountManagerUserId, customer.categoryId, customer.industryId,
            customer.territoryId, customer.website, customer.generalPhone, customer.generalEmail, customer.notes,
            nowMs, nowMs, actorId, actorId]
        );
        id = Number(result.insertId);
      } catch (error) {
        duplicate(error);
      }
      const created = await this.#get(connection, id);
      await this.audit.record(connection, {
        occurredAt: nowMs, actorUserId: actorId, actorUsername: actor.username, action: "customer.create",
        targetType: "customer", targetId: id, customerId: id, targetLabel: created.customer_code,
        detail: { after: this.#auditSnapshot(created) }, requestId, ip
      });
      let completed = created;
      if (activate) {
        await this.#assertActivatable(connection, created);
        if (Number(setting.require_activation_approval) === 1) {
          await this.approvals.submitInTransaction(connection, {
            actorId, claimedRoles, claimedPermissions, customerId: id, approverUserId, requestNote, requestId, ip
          }, { actor, setting, customer: created });
          completed = await this.#get(connection, id);
        } else {
          await this.#transitionLocked(connection, {
            input: { actorId, id, version: Number(created.version), requestId, ip }, actor, before: created,
            status: "active", action: "customer.activate"
          });
          completed = await this.#get(connection, id);
        }
      }
      await this.operations.succeed(connection, {
        operationId: started.operationId, resourceType: "customer", resourceId: id,
        resultVersion: Number(completed.version), nowMs
      });
      return { customer: toCustomerDetail(completed), operation: { operationId: started.operationId, status: "succeeded", resourceType: "customer", resourceId: id, resultVersion: Number(completed.version), errorCode: null } };
    });
  }

  async applyImportRowInTransaction(connection, { job, row, actor, nowMs }) {
    if (!connection?.execute || !job || !row || !actor || !Number.isSafeInteger(nowMs)) {
      throw new TypeError("Customer import row context is invalid");
    }
    const actorId = Number(actor.id);
    const requestId = `import-${job.id}`;
    const payload = typeof row.normalized_payload === "string" ? JSON.parse(row.normalized_payload) : row.normalized_payload;
    const root = payload?.root ?? {};
    let customerId;
    let before = null;
    if (row.operation === "create") {
      const customer = customerInput(root);
      await this.#assertNewDefaults(connection, customer);
      let created;
      try {
        [created] = await connection.execute(
          `INSERT INTO customers
             (customer_code, customer_code_key, legal_name, legal_name_key, trading_name, trading_name_key,
              default_currency_code, default_payment_term_id, account_manager_user_id, category_id, industry_id,
              territory_id, website, general_phone, general_email, notes, status, version,
              created_at, updated_at, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?)`,
          [customer.customerCode, customer.customerCodeKey, customer.legalName, customer.legalNameKey,
            customer.tradingName, customer.tradingNameKey, customer.defaultCurrencyCode,
            customer.defaultPaymentTermId, customer.accountManagerUserId, customer.categoryId, customer.industryId,
            customer.territoryId, customer.website, customer.generalPhone, customer.generalEmail, customer.notes,
            nowMs, nowMs, actorId, actorId]
        );
      } catch (error) { duplicate(error); }
      customerId = Number(created.insertId);
      await insertImportChildren(connection, { customerId, payload, nowMs, actorId });
    } else if (row.operation === "update") {
      customerId = Number(row.match_customer_id);
      before = await this.#get(connection, customerId, { forUpdate: true });
      if (!before) throw customerNotFound(customerId);
      if (Number(before.version) !== Number(row.expected_customer_version)) throw versionConflict(before.version);
      const customer = customerInput({
        customerCode: before.customer_code,
        legalName: root.legalName ?? before.legal_name, tradingName: root.tradingName ?? before.trading_name,
        defaultCurrencyCode: root.defaultCurrencyCode ?? before.default_currency_code,
        defaultPaymentTermId: root.defaultPaymentTermId ?? before.default_payment_term_id,
        accountManagerUserId: root.accountManagerUserId ?? before.account_manager_user_id,
        categoryId: root.categoryId ?? before.category_id, industryId: root.industryId ?? before.industry_id,
        territoryId: root.territoryId ?? before.territory_id, website: root.website ?? before.website,
        generalPhone: root.generalPhone ?? before.general_phone, generalEmail: root.generalEmail ?? before.general_email,
        notes: root.notes ?? before.notes
      });
      await this.#assertNewDefaults(connection, customer, before);
      let updated;
      try {
        [updated] = await connection.execute(
          `UPDATE customers SET legal_name = ?, legal_name_key = ?, trading_name = ?, trading_name_key = ?,
             default_currency_code = ?, default_payment_term_id = ?, account_manager_user_id = ?, category_id = ?,
             industry_id = ?, territory_id = ?, website = ?, general_phone = ?, general_email = ?, notes = ?,
             version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?`,
          [customer.legalName, customer.legalNameKey, customer.tradingName, customer.tradingNameKey,
            customer.defaultCurrencyCode, customer.defaultPaymentTermId, customer.accountManagerUserId,
            customer.categoryId, customer.industryId, customer.territoryId, customer.website,
            customer.generalPhone, customer.generalEmail, customer.notes, nowMs, actorId, customerId, before.version]
        );
      } catch (error) { duplicate(error); }
      if (updated.affectedRows !== 1) throw versionConflict(before.version);
      if (before.legal_name_key !== customer.legalNameKey || before.default_currency_code !== customer.defaultCurrencyCode) {
        await this.approvals.invalidateForCriticalChange(connection, {
          customer: before, actorId, actorUsername: actor.username, reason: "CSV 匯入更新", requestId, ip: ""
        });
      }
    } else {
      throw new TypeError("Customer import operation is invalid");
    }

    if (payload.credit) await this.#saveImportCredit(connection, { customerId, value: payload.credit, actorId, nowMs });
    const current = await this.#get(connection, customerId);
    await this.audit.record(connection, {
      occurredAt: nowMs, actorUserId: actorId, actorUsername: actor.username,
      action: before ? "customer.update" : "customer.create", targetType: "customer", targetId: customerId,
      customerId, targetLabel: current.customer_code, reason: before ? "CSV 匯入更新" : "",
      detail: { before: before ? this.#auditSnapshot(before) : undefined, after: this.#auditSnapshot(current) }, requestId
    });
    if (job.activation_mode === "activate" && current.status !== "active") {
      if (current.status !== "draft") throw customerLifecycleConflict("CUSTOMER_IMPORT_ACTIVATION_CONFLICT", "匯入客戶目前不能啟用");
      await this.#assertActivatable(connection, current);
      if (Number(job.approval_setting_value) === 1) {
        await this.approvals.submitInTransaction(connection, {
          actorId, claimedRoles: [], claimedPermissions: actor.permissions, customerId,
          approverUserId: Number(job.approver_user_id), requestNote: "CSV 匯入啟用", requestId
        }, { actor, setting: { require_activation_approval: 1, version: Number(job.approval_setting_version) }, customer: current });
      } else {
        await this.#transitionLocked(connection, {
          input: { actorId, id: customerId, version: Number(current.version), reason: "CSV 匯入啟用", requestId },
          actor, before: current, status: "active", action: "customer.activate"
        });
      }
    }
    return customerId;
  }

  async update({ actorId, claimedRoles, claimedPermissions, id, idempotencyKey, requestId, ip, version, reason, ...input }) {
    const customer = customerInput({ ...input, customerCode: "update-placeholder" });
    return this.database.withTransaction(async (connection) => {
      const actor = await this.actorVerifier(connection, { actorId, claimedRoles, claimedPermissions });
      const nowMs = this.time.nowMs();
      const started = await this.operations.begin(connection, {
        actorId, routeKey: "customer.update", idempotencyKey, payload: { id: Number(id), version: Number(version), reason, ...customer }, nowMs
      });
      if (started.replay) return this.#replayedCustomer(connection, started.replay);
      const before = await this.#get(connection, id, { forUpdate: true });
      if (!before) throw customerNotFound(id);
      await this.#assertNewDefaults(connection, customer, before);
      let result;
      try {
        [result] = await connection.execute(
          `UPDATE customers SET legal_name = ?, legal_name_key = ?, trading_name = ?, trading_name_key = ?,
               default_currency_code = ?, default_payment_term_id = ?, account_manager_user_id = ?, category_id = ?,
               industry_id = ?, territory_id = ?, website = ?, general_phone = ?, general_email = ?, notes = ?,
               version = version + 1, updated_at = ?, updated_by = ?
            WHERE id = ? AND version = ?`,
          [customer.legalName, customer.legalNameKey, customer.tradingName, customer.tradingNameKey,
            customer.defaultCurrencyCode, customer.defaultPaymentTermId, customer.accountManagerUserId,
            customer.categoryId, customer.industryId, customer.territoryId, customer.website, customer.generalPhone,
            customer.generalEmail, customer.notes, nowMs, actorId, id, version]
        );
      } catch (error) {
        duplicate(error);
      }
      if (result.affectedRows !== 1) throw versionConflict(before.version);
      if (before.legal_name_key !== customer.legalNameKey || before.default_currency_code !== customer.defaultCurrencyCode) {
        await this.approvals.invalidateForCriticalChange(connection, { customer: before, actorId, actorUsername: actor.username, reason, requestId, ip });
      }
      const updated = await this.#get(connection, id);
      await this.audit.record(connection, {
        occurredAt: nowMs, actorUserId: actorId, actorUsername: actor.username, action: "customer.update",
        targetType: "customer", targetId: Number(id), customerId: Number(id), targetLabel: updated.customer_code,
        reason: String(reason ?? ""), detail: { before: this.#auditSnapshot(before), after: this.#auditSnapshot(updated) }, requestId, ip
      });
      await this.operations.succeed(connection, { operationId: started.operationId, resourceType: "customer", resourceId: Number(id), resultVersion: Number(updated.version), nowMs });
      return { customer: toCustomerDetail(updated), operation: { operationId: started.operationId, status: "succeeded", resourceType: "customer", resourceId: Number(id), resultVersion: Number(updated.version), errorCode: null } };
    });
  }

  async get({ actorId, claimedRoles, claimedPermissions, id }) {
    const actor = await this.actorVerifier(this.database, { actorId, claimedRoles, claimedPermissions });
    const canManage = CUSTOMER_ROUTE_POLICIES.generalManage.options.permissions.every(permission => actor?.permissions?.includes(permission));
    const [row, duplicate] = canManage
      ? (await this.database.query(`SELECT c.*, ${DETAIL_REFERENCE_COLUMNS}, r.id AS withdrawal_id, r.version AS withdrawal_version, r.requested_by
          FROM customers c LEFT JOIN customer_activation_requests r
            ON r.customer_id = c.id AND c.status = 'pending_approval' AND r.status = 'pending'
          ${DETAIL_REFERENCE_JOINS}
          WHERE c.id = ? LIMIT 2`, [id]))[0]
      : (await this.database.query(`SELECT c.*, ${DETAIL_REFERENCE_COLUMNS}
          FROM (SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ?) c
          ${DETAIL_REFERENCE_JOINS}`, [id]))[0];
    if (!row) throw customerNotFound(id);
    if (duplicate) await this.logger?.warn("customer.approval.pending_duplicate", "Multiple pending requests on customer detail", { customerId: id });
    const [addresses, contacts, identifiers, creditRows] = await Promise.all([
      this.database.query(`SELECT id, customer_id, label, recipient_company_department, address_line1, address_line2,
          address_line3, city, state_region, postal_code, country_code, phone, notes, sort_order, status, version
        FROM customer_addresses WHERE customer_id = ? ORDER BY sort_order ASC, id ASC LIMIT 100`, [id]),
      this.database.query(`SELECT id, customer_id, name, job_title, department, email, phone, mobile,
          preferred_language, notes, sort_order, status, version
        FROM customer_contacts WHERE customer_id = ? ORDER BY sort_order ASC, id ASC LIMIT 100`, [id]),
      this.database.query(`SELECT id, customer_id, identifier_type, issuer_country_code, identifier_value,
          valid_from, expires_at, notes, status, version
        FROM customer_identifiers WHERE customer_id = ? ORDER BY id ASC LIMIT 100`, [id]),
      this.database.query(`SELECT credit_limit, credit_currency_code, credit_status, version
        FROM customer_credit_profiles WHERE customer_id = ?`, [id])
    ]);
    const [addressPurposes, contactPurposes] = await Promise.all([
      this.#purposes("address", id, addresses[0]),
      this.#purposes("contact", id, contacts[0])
    ]);
    const detail = toCustomerDetail(row, this.#detailRelations({
      addresses: addresses[0], addressPurposes, contacts: contacts[0],
      contactPurposes, identifiers: identifiers[0], credit: creditRows[0][0]
    }));
    if (canManage && !duplicate && row.withdrawal_id && Number(row.requested_by) === actorId) {
      detail.withdrawalRequest = { id: Number(row.withdrawal_id), version: Number(row.withdrawal_version) };
    }
    return detail;
  }

  async getCompleteness({ actorId, claimedRoles, claimedPermissions, id }) {
    await this.actorVerifier(this.database, { actorId, claimedRoles, claimedPermissions });
    const [[customer]] = await this.database.query(
      "SELECT id, customer_code, legal_name, default_currency_code, default_payment_term_id FROM customers WHERE id = ?",
      [id]
    );
    if (!customer) throw customerNotFound(id);
    const [[presence]] = await this.database.query(
      `SELECT
         EXISTS(SELECT 1 FROM customer_address_purposes p JOIN customer_addresses a ON a.id = p.address_id AND a.customer_id = p.customer_id WHERE p.customer_id = ? AND p.purpose_code = 'billing' AND p.is_default = 1 AND a.status = 'active') AS billing_default,
         EXISTS(SELECT 1 FROM customer_address_purposes p JOIN customer_addresses a ON a.id = p.address_id AND a.customer_id = p.customer_id WHERE p.customer_id = ? AND p.purpose_code = 'shipping' AND p.is_default = 1 AND a.status = 'active') AS shipping_default,
         EXISTS(SELECT 1 FROM customer_contact_purposes p JOIN customer_contacts c ON c.id = p.contact_id AND c.customer_id = p.customer_id WHERE p.customer_id = ? AND p.purpose_code = 'general' AND p.is_default = 1 AND c.status = 'active') AS contact_default,
         EXISTS(SELECT 1 FROM customer_identifiers i WHERE i.customer_id = ? AND i.status = 'active') AS identifier,
         EXISTS(SELECT 1 FROM customer_credit_profiles cp WHERE cp.customer_id = ?) AS credit_policy`,
      [id, id, id, id, id]
    );
    let currency = null;
    try { if (customer.default_currency_code) currency = await this.businessMaster.getCurrencyHistory(customer.default_currency_code); } catch { currency = null; }
    const issues = [];
    if (!String(customer.customer_code ?? "").trim()) issues.push({ field: "customerCode", code: "CUSTOMER_CODE_REQUIRED", message: "必須填寫客戶代碼" });
    if (!String(customer.legal_name ?? "").trim()) issues.push({ field: "legalName", code: "CUSTOMER_LEGAL_NAME_REQUIRED", message: "必須填寫法定名稱" });
    if (!currency || currency.status !== "ACTIVE") issues.push({ field: "defaultCurrencyCode", code: "CURRENCY_NOT_ACTIVE", message: "啟用前必須設定有效的預設貨幣" });
    const warnings = [];
    if (!presence.billing_default) warnings.push({ field: "addresses", code: "BILLING_DEFAULT_MISSING", message: "尚未設定預設帳單地址" });
    if (!presence.shipping_default) warnings.push({ field: "addresses", code: "SHIPPING_DEFAULT_MISSING", message: "尚未設定預設送貨地址" });
    if (!presence.contact_default) warnings.push({ field: "contacts", code: "CONTACT_DEFAULT_MISSING", message: "尚未設定預設一般聯絡人" });
    if (!presence.identifier) warnings.push({ field: "identifiers", code: "IDENTIFIER_MISSING", message: "尚未設定客戶識別資料" });
    if (!customer.default_payment_term_id) warnings.push({ field: "defaultPaymentTermId", code: "PAYMENT_TERM_MISSING", message: "尚未設定預設付款條款" });
    if (!presence.credit_policy) warnings.push({ field: "credit", code: "CREDIT_POLICY_MISSING", message: "尚未設定信用政策（不等同 0 額度）" });
    return { customerId: Number(customer.id), issues, warnings };
  }

  async listAddresses(input) {
    return this.#listChildren("address", input);
  }

  async listContacts(input) {
    return this.#listChildren("contact", input);
  }

  async listIdentifiers(input) {
    return this.#listChildren("identifier", input);
  }

  async list(input, reader) {
    if (!reader && (requiresBankView(input.missing) || list(input.missing).includes("generalAttachment"))) {
      return this.database.withTransaction(connection => this.#list(input, connection));
    }
    return this.#list(input, reader ?? this.database);
  }

  async #list({
    actorId, claimedRoles, claimedPermissions, q = "", page = 1, pageSize = 20,
    sortBy = "updatedAt", sortDirection, descending = true, status, currencyCode,
    paymentTermId, accountManagerUserId, categoryId, industryId, territoryId, creditStatus,
    missing, createdFrom, createdTo, updatedFrom, updatedTo, includeArchived = false
  }, reader) {
    const actor = await this.actorVerifier(reader, { actorId, claimedRoles, claimedPermissions });
    assertMissingFilterAccess(actor, missing);
    const conditions = [];
    const params = [];
    const search = String(q).trim();
    let exactOrder = [];
    let searchJoin = "";
    if (search) {
      const name = normalizeLegalName(search).key;
      const normalizedSearch = search.normalize("NFKC");
      const namePrefix = prefix(name);
      const identifierPrefix = prefix(normalizeIdentifierValue(search).key);
      // HD-011: independent range predicates avoid a root scan over correlated ORs.
      const candidates = [
        ...["legal_name_key", "trading_name_key", "general_phone", "general_email"].map((column) =>
          `SELECT id AS candidate_id FROM customers WHERE ${column} LIKE ? ESCAPE '!'`),
        "SELECT customer_id AS candidate_id FROM customer_identifiers WHERE status = 'active' AND identifier_value_key LIKE ? ESCAPE '!'",
        ...["name", "email", "phone", "mobile"].map((column) =>
          `SELECT customer_id AS candidate_id FROM customer_contacts WHERE status = 'active' AND ${column} LIKE ? ESCAPE '!'`),
        ...["label", "address_line1", "city", "postal_code"].map((column) =>
          `SELECT customer_id AS candidate_id FROM customer_addresses WHERE status = 'active' AND ${column} LIKE ? ESCAPE '!'`)
      ];
      params.push(namePrefix, namePrefix, namePrefix, namePrefix, identifierPrefix, ...Array(8).fill(namePrefix));
      if ([...search].length <= 64 && [...normalizedSearch].length <= 64) {
        const code = normalizeCustomerCode(search).key;
        candidates.unshift("SELECT id AS candidate_id FROM customers WHERE customer_code_key LIKE ? ESCAPE '!'");
        params.unshift(prefix(code));
        exactOrder = [code, name];
      }
      searchJoin = `JOIN (${candidates.join(" UNION ")}) customer_search_matches ON customer_search_matches.candidate_id = customers.id`;
    }
    const statuses = list(status);
    if (statuses.length) {
      conditions.push(`status IN (${statuses.map(() => "?").join(",")})`);
      params.push(...statuses);
    } else if (!includeArchived) {
      conditions.push("status <> 'archived'");
    }
    for (const [value, column] of [[currencyCode, "default_currency_code"], [paymentTermId, "default_payment_term_id"],
      [accountManagerUserId, "account_manager_user_id"], [categoryId, "category_id"], [industryId, "industry_id"], [territoryId, "territory_id"]]) {
      if (value !== undefined && value !== null && value !== "") { conditions.push(`${column} = ?`); params.push(value); }
    }
    if (creditStatus) {
      conditions.push("EXISTS (SELECT 1 FROM customer_credit_profiles cp WHERE cp.customer_id = customers.id AND cp.credit_status = ?)");
      params.push(creditStatus);
    }
    const missingValues = new Set(list(missing));
    for (const value of missingValues) {
      if (!CUSTOMER_MISSING_FILTERS.includes(value)) {
        throw new TypeError(`missing value is not supported: ${value}`);
      }
    }
    for (const purpose of ["shipping", "billing"]) {
      if (missingValues.has(purpose + "Default")) conditions.push(`NOT EXISTS (
        SELECT 1 FROM customer_address_purposes cap JOIN customer_addresses a ON a.id = cap.address_id AND a.customer_id = cap.customer_id
        WHERE cap.customer_id = customers.id AND cap.purpose_code = '${purpose}' AND cap.is_default = 1 AND a.status = 'active')`);
    }
    if (missingValues.has("contactDefault")) conditions.push(`NOT EXISTS (
      SELECT 1 FROM customer_contact_purposes ccp JOIN customer_contacts c ON c.id = ccp.contact_id AND c.customer_id = ccp.customer_id
      WHERE ccp.customer_id = customers.id AND ccp.purpose_code = 'general' AND ccp.is_default = 1 AND c.status = 'active')`);
    if (missingValues.has("paymentTerm")) conditions.push("default_payment_term_id IS NULL");
    if (missingValues.has("credit")) conditions.push("NOT EXISTS (SELECT 1 FROM customer_credit_profiles cp WHERE cp.customer_id = customers.id)");
    if (missingValues.has("bank")) conditions.push("NOT EXISTS (SELECT 1 FROM customer_bank_accounts b WHERE b.customer_id = customers.id AND b.status = 'active')");
    if (missingValues.has("generalAttachment")) conditions.push("NOT EXISTS (SELECT 1 FROM customer_attachments a WHERE a.customer_id = customers.id AND a.sensitivity = 'general' AND a.status = 'active')");
    if (missingValues.has("bankProof")) conditions.push("NOT EXISTS (SELECT 1 FROM customer_attachments a WHERE a.customer_id = customers.id AND a.sensitivity = 'bank_sensitive' AND a.document_type = 'bank_proof' AND a.status = 'active')");
    for (const [value, operator, column, field] of [[createdFrom, ">=", "created_at", "createdFrom"], [createdTo, "<=", "created_at", "createdTo"],
      [updatedFrom, ">=", "updated_at", "updatedFrom"], [updatedTo, "<=", "updated_at", "updatedTo"]]) {
      const timestamp = epoch(value, field);
      if (timestamp !== null) { conditions.push(`${column} ${operator} ?`); params.push(timestamp); }
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = [10, 20, 50, 100].includes(Number(pageSize)) ? Number(pageSize) : 20;
    const sort = SORT_COLUMNS[sortBy] ?? SORT_COLUMNS.updatedAt;
    const direction = sortDirection ? (sortDirection === "asc" ? "ASC" : "DESC") : (descending ? "DESC" : "ASC");
    const ranking = exactOrder.length ? "CASE WHEN customer_code_key = ? THEN 0 WHEN legal_name_key = ? THEN 1 ELSE 2 END, " : "";
    const [countRows] = await reader.query(`SELECT COUNT(*) AS total FROM customers ${searchJoin} ${where}`, params);
    const [idRows] = await reader.query(
      `SELECT id FROM customers ${searchJoin} ${where}
       ORDER BY ${ranking}${sort} ${direction}, id DESC LIMIT ? OFFSET ?`,
      [...params, ...exactOrder, safePageSize, (safePage - 1) * safePageSize]
    );
    const ids = idRows.map((row) => Number(row.id));
    if (ids.length === 0) return { items: [], total: Number(countRows[0].total), page: safePage, pageSize: safePageSize };
    const [rows] = await reader.query(
      `SELECT c.*, ${LIST_REFERENCE_COLUMNS}
         FROM (
           SELECT ${CUSTOMER_COLUMNS}, COALESCE((SELECT cp.credit_status FROM customer_credit_profiles cp WHERE cp.customer_id = customers.id), 'not_configured') AS credit_status
             FROM customers WHERE id IN (${ids.map(() => "?").join(",")})
         ) c
         ${LIST_REFERENCE_JOINS}`,
      ids
    );
    const summariesById = new Map(rows.map((row) => [Number(row.id), toCustomerSummary(row)]));
    return { items: ids.map((id) => summariesById.get(id)), total: Number(countRows[0].total), page: safePage, pageSize: safePageSize };
  }

  async checkDuplicates({ actorId, claimedRoles, claimedPermissions, customerCode, legalName, tradingName = "" }) {
    await this.actorVerifier(this.database, { actorId, claimedRoles, claimedPermissions });
    const code = normalizeCustomerCode(customerCode).key;
    const legal = normalizeLegalName(legalName).key;
    const trading = normalizeTradingName(tradingName).key;
    const [rows] = await this.database.query(
      `SELECT ${DUPLICATE_COLUMNS}, COALESCE((SELECT cp.credit_status FROM customer_credit_profiles cp WHERE cp.customer_id = customers.id), 'not_configured') AS credit_status
         FROM customers
        WHERE customer_code_key = ? OR legal_name_key = ? OR (? IS NOT NULL AND trading_name_key = ?)
        ORDER BY id ASC LIMIT 12`,
      [code, legal, trading, trading]
    );
    return { code: rows.filter((row) => row.customer_code_key === code).map(toCustomerSummary), legalName: rows.filter((row) => row.legal_name_key === legal).map(toCustomerSummary), tradingName: rows.filter((row) => trading && row.trading_name_key === trading).slice(0, 10).map(toCustomerSummary) };
  }

  async getOperation({ actorId, claimedRoles, claimedPermissions, operationId }) {
    await this.actorVerifier(this.database, { actorId, claimedRoles, claimedPermissions });
    return this.operations.getForActor(this.database, { actorId, operationId });
  }

  async changeCode({ actorId, claimedRoles, claimedPermissions, id, version, customerCode, reason, requestId, ip, idempotencyKey }) {
    const code = normalizeCustomerCode(customerCode);
    const changeReason = this.#reason(reason);
    return this.database.withTransaction(async (connection) => {
      const actor = await this.actorVerifier(connection, { actorId, claimedRoles, claimedPermissions });
      const nowMs = this.time.nowMs();
      const started = await this.operations.begin(connection, {
        actorId, routeKey: "customer.code_change", idempotencyKey,
        payload: { id: Number(id), version: Number(version), customerCode: code.value, reason: changeReason }, nowMs
      });
      if (started.replay) return this.#replayedLifecycle(connection, started.replay);
      const before = await this.#get(connection, id, { forUpdate: true });
      if (!before) throw customerNotFound(id);
      if (Number(before.version) !== Number(version)) throw versionConflict(before.version);
      if (before.customer_code_key === code.key) throw customerLifecycleConflict("CUSTOMER_CODE_UNCHANGED", "新客戶代碼必須與目前代碼不同");
      try {
        const [updated] = await connection.execute(
          "UPDATE customers SET customer_code = ?, customer_code_key = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?",
          [code.value, code.key, nowMs, actorId, id, version]
        );
        if (updated.affectedRows !== 1) throw versionConflict(before.version);
      } catch (error) {
        duplicate(error);
      }
      await this.approvals.invalidateForCriticalChange?.(connection, { customer: before, actorId, actorUsername: actor.username, reason: changeReason, requestId, ip });
      const after = await this.#get(connection, id);
      await this.audit.record(connection, {
        occurredAt: nowMs, actorUserId: actorId, actorUsername: actor.username, action: "customer.code_change",
        targetType: "customer", targetId: Number(id), customerId: Number(id), targetLabel: after.customer_code,
        reason: changeReason, detail: { before: this.#auditSnapshot(before), after: this.#auditSnapshot(after) }, requestId, ip
      });
      await this.operations.succeed(connection, {
        operationId: started.operationId, resourceType: "customer", resourceId: Number(id), resultVersion: Number(after.version), nowMs
      });
      return toCustomerDetail(after);
    });
  }

  async activate(input) {
    return this.database.withTransaction(async (connection) => {
      const actor = await this.actorVerifier(connection, input);
      const nowMs = this.time.nowMs();
      const started = await this.operations.begin(connection, {
        actorId: input.actorId, routeKey: "customer.activate", idempotencyKey: input.idempotencyKey,
        payload: { id: Number(input.id), version: Number(input.version), approverUserId: input.approverUserId ?? null, requestNote: input.requestNote ?? "" }, nowMs
      });
      if (started.replay) return this.#replayedLifecycle(connection, started.replay);
      const [[setting]] = await connection.query("SELECT require_activation_approval, version FROM customer_settings WHERE id = 1 FOR SHARE");
      if (!setting) throw customerLifecycleConflict("CUSTOMER_SETTINGS_MISSING", "客戶設定尚未初始化");
      const before = await this.#get(connection, input.id, { forUpdate: true });
      if (!before) throw customerNotFound(input.id);
      if (Number(before.version) !== Number(input.version)) throw versionConflict(before.version);
      if (!["draft", "suspended"].includes(before.status)) {
        throw customerLifecycleConflict("STATUS_TRANSITION_INVALID", "客戶目前不能啟用", { status: before.status });
      }
      await this.#assertActivatable(connection, before);
      if (before.status === "draft" && Number(setting.require_activation_approval) !== 1 && input.approverUserId !== undefined && input.approverUserId !== null) {
        throw customerLifecycleInvalid("APPROVER_NOT_REQUIRED", "目前設定不需要指定審批人", { field: "approverUserId" });
      }
      if (before.status === "draft" && Number(setting.require_activation_approval) === 1) {
        const resultVersion = Number(before.version) + 1;
        const approval = await this.approvals.submitInTransaction(connection, { ...input, customerId: Number(input.id) }, { actor, setting, customer: before });
        await this.operations.succeed(connection, {
          operationId: started.operationId, resourceType: "customer_activation_approval", resourceId: Number(input.id), resultVersion, nowMs
        });
        return approval;
      }
      const result = await this.#transitionLocked(connection, { input, actor, before, status: "active", action: "customer.activate" });
      await this.operations.succeed(connection, {
        operationId: started.operationId, resourceType: "customer", resourceId: Number(input.id), resultVersion: Number(result.version), nowMs
      });
      return result;
    });
  }

  suspend(input) { return this.#transition(input, { from: ["active"], status: "suspended", action: "customer.suspend" }); }

  reactivate(input) { return this.#transition(input, { from: ["suspended"], status: "active", action: "customer.reactivate", activationCheck: true }); }

  block(input) { return this.#transition(input, { from: ["active", "suspended"], status: "blocked", action: "customer.block", requireApproval: true }); }

  unblock(input) { return this.#transition(input, { from: ["blocked"], status: "suspended", action: "customer.unblock", requireApproval: true }); }

  archive(input) { return this.#transition(input, { from: ["draft", "active", "suspended"], status: "archived", action: "customer.archive", referenceCheck: true }).catch(handleLifecycleConflict); }

  restore(input) { return this.#transition(input, { from: ["archived"], status: "suspended", action: "customer.restore" }); }

  async deleteDraft({ actorId, claimedRoles, claimedPermissions, id, version, reason, requestId, ip, idempotencyKey }) {
    const deleteReason = this.#reason(reason);
    return this.database.withTransaction(async (connection) => {
      const actor = await this.actorVerifier(connection, { actorId, claimedRoles, claimedPermissions });
      const nowMs = this.time.nowMs();
      const started = await this.operations.begin(connection, {
        actorId, routeKey: "customer.delete", idempotencyKey,
        payload: { id: Number(id), version: Number(version), reason: deleteReason }, nowMs
      });
      if (started.replay) return this.#replayedLifecycle(connection, started.replay, { deleted: true });
      const before = await this.#get(connection, id, { forUpdate: true });
      if (!before) throw customerNotFound(id);
      if (Number(before.version) !== Number(version)) throw versionConflict(before.version);
      if (before.status !== "draft" || before.ever_activated_at !== null) {
        throw customerLifecycleConflict("CUSTOMER_DELETE_NOT_ALLOWED", "只有從未啟用的草稿客戶可永久刪除");
      }
      const [[approval]] = await connection.query("SELECT id FROM customer_activation_requests WHERE customer_id = ? LIMIT 1 FOR UPDATE", [id]);
      if (approval) throw customerLifecycleConflict("CUSTOMER_DELETE_NOT_ALLOWED", "已有審批歷史的客戶不可永久刪除");
      // Both child tables cascade on root deletion, including inactive accounts
      // and attachments awaiting storage recovery. Never bypass their own lifecycle.
      const [[bank]] = await connection.query("SELECT COUNT(*) AS total FROM customer_bank_accounts WHERE customer_id = ? FOR SHARE", [id]);
      const [[attachment]] = await connection.query("SELECT COUNT(*) AS total FROM customer_attachments WHERE customer_id = ? FOR SHARE", [id]);
      const blockers = [];
      if (bank.total !== 0 && bank.total !== "0") blockers.push("bank_account");
      if (attachment.total !== 0 && attachment.total !== "0") blockers.push("attachment");
      if (blockers.length) {
        const details = actor.permissions?.includes("customer.bank.view") ? { blockers } : undefined;
        throw customerLifecycleConflict("CUSTOMER_DELETE_NOT_ALLOWED", "請先由獲授權人員核對銀行資料及移除附件。銀行帳戶即使已停用，客戶仍須保留。", details);
      }
      await this.audit.record(connection, {
        occurredAt: nowMs, actorUserId: actorId, actorUsername: actor.username, action: "customer.delete",
        targetType: "customer", targetId: Number(id), customerId: Number(id), targetLabel: before.customer_code,
        reason: deleteReason, detail: { before: this.#auditSnapshot(before) }, requestId, ip
      });
      try {
        const [deleted] = await connection.execute("DELETE FROM customers WHERE id = ? AND version = ?", [id, version]);
        if (deleted.affectedRows !== 1) throw versionConflict(before.version);
      } catch (error) {
        const cause = error?.code === "DATABASE_OPERATION_FAILED" ? error.cause : error;
        if (cause?.errno !== 1451 && cause?.code !== "ER_ROW_IS_REFERENCED_2") throw error;
        throw customerLifecycleConflict("CUSTOMER_REFERENCED", "客戶已有下游引用，不能永久刪除");
      }
      await this.operations.succeed(connection, {
        operationId: started.operationId, resourceType: "customer", resourceId: Number(id), resultVersion: null, nowMs
      });
      return { id: Number(id) };
    }).catch(handleLifecycleConflict);
  }

  async #transition(input, { from, status, action, activationCheck = false, referenceCheck = false, requireApproval = false }) {
    const reason = this.#reason(input.reason);
    return this.database.withTransaction(async (connection) => {
      const actor = await this.actorVerifier(connection, input);
      if (requireApproval && !actor.permissions?.includes("customer.approval")) {
        throw customerLifecycleConflict("APPROVAL_PERMISSION_LOST", "你目前沒有審批權限");
      }
      const nowMs = this.time.nowMs();
      const started = await this.operations.begin(connection, {
        actorId: input.actorId, routeKey: action, idempotencyKey: input.idempotencyKey,
        payload: { id: Number(input.id), version: Number(input.version), reason }, nowMs
      });
      if (started.replay) return this.#replayedLifecycle(connection, started.replay);
      const before = await this.#get(connection, input.id, { forUpdate: true });
      if (!before) throw customerNotFound(input.id);
      if (Number(before.version) !== Number(input.version)) throw versionConflict(before.version);
      if (!from.includes(before.status)) {
        throw customerLifecycleConflict("STATUS_TRANSITION_INVALID", "客戶目前不能執行這項狀態操作", { status: before.status });
      }
      if (activationCheck) await this.#assertActivatable(connection, before);
      if (referenceCheck) await assertNoCustomerOpenFlows(connection, Number(before.id), this.openFlowCheckers);
      const result = await this.#transitionLocked(connection, { input: { ...input, reason }, actor, before, status, action });
      await this.operations.succeed(connection, {
        operationId: started.operationId, resourceType: "customer", resourceId: Number(input.id), resultVersion: Number(result.version), nowMs
      });
      return result;
    });
  }

  async #transitionLocked(connection, { input, actor, before, status, action }) {
    const nowMs = this.time.nowMs();
    const [updated] = await connection.execute(
      `UPDATE customers SET status = ?, ever_activated_at = ${status === "active" ? "COALESCE(ever_activated_at, ?)" : "ever_activated_at"}, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?`,
      status === "active"
        ? [status, nowMs, nowMs, input.actorId, input.id, input.version]
        : [status, nowMs, input.actorId, input.id, input.version]
    );
    if (updated.affectedRows !== 1) throw versionConflict(before.version);
    const after = await this.#get(connection, input.id);
    await this.audit.record(connection, {
      occurredAt: nowMs, actorUserId: input.actorId, actorUsername: actor.username, action,
      targetType: "customer", targetId: Number(input.id), customerId: Number(input.id), targetLabel: after.customer_code,
      reason: String(input.reason ?? ""), detail: { before: this.#auditSnapshot(before), after: this.#auditSnapshot(after) }, requestId: input.requestId, ip: input.ip
    });
    return toCustomerDetail(after);
  }

  async #saveImportCredit(connection, { customerId, value, actorId, nowMs }) {
    const [[before]] = await connection.query("SELECT * FROM customer_credit_profiles WHERE customer_id = ? FOR UPDATE", [customerId]);
    const creditLimit = value.creditLimit ?? before?.credit_limit ?? null;
    const currencyCode = value.creditCurrencyCode ?? before?.credit_currency_code ?? null;
    const creditStatus = value.creditStatus ?? before?.credit_status;
    if (!creditStatus || creditLimit !== null && !currencyCode) throw creditPolicyInvalid();
    if (creditLimit !== null) {
      try {
        await this.businessMaster.assertCurrencyUsableInTransaction(connection, { code: currencyCode, purpose: "new_assignment" });
      } catch (error) {
        if (error?.code === "CURRENCY_NOT_ACTIVE") throw creditPolicyInvalid();
        throw error;
      }
    }
    if (before) {
      await connection.execute(
        `UPDATE customer_credit_profiles SET credit_limit = ?, credit_currency_code = ?, credit_status = ?,
           last_change_reason = 'CSV 匯入更新', version = version + 1, updated_at = ?, updated_by = ?
         WHERE customer_id = ? AND version = ?`,
        [creditLimit, currencyCode, creditStatus, nowMs, actorId, customerId, before.version]
      );
    } else {
      await connection.execute(
        `INSERT INTO customer_credit_profiles
           (customer_id, credit_limit, credit_currency_code, credit_status, credit_notes, last_change_reason,
            created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, '', 'CSV 匯入建立', ?, ?, ?, ?)`,
        [customerId, creditLimit, currencyCode, creditStatus, nowMs, nowMs, actorId, actorId]
      );
    }
  }

  async #assertActivatable(connection, customer) {
    if (!String(customer.customer_code ?? "").trim() || !String(customer.legal_name ?? "").trim() || !customer.default_currency_code) {
      throw customerLifecycleInvalid("CUSTOMER_ACTIVATION_INCOMPLETE", "啟用客戶需要客戶代碼、法定名稱及有效預設幣別");
    }
    await this.businessMaster.assertCurrencyUsableInTransaction(connection, { code: customer.default_currency_code, purpose: "new_assignment" });
  }

  #reason(value) {
    const reason = String(value ?? "").trim();
    if (reason.length < 5 || reason.length > 500) {
      throw customerLifecycleInvalid("CUSTOMER_REASON_REQUIRED", "這項操作必須填寫原因", { field: "reason" });
    }
    return reason;
  }

  async #get(connection, id, { forUpdate = false } = {}) {
    const [rows] = await connection.query(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ?${forUpdate ? " FOR UPDATE" : ""}`, [id]);
    return rows[0] ?? null;
  }

  async #assertNewDefaults(connection, customer, before = null) {
    if (customer.defaultCurrencyCode && customer.defaultCurrencyCode !== before?.default_currency_code) {
      await this.businessMaster.assertCurrencyUsableInTransaction(connection, {
        code: customer.defaultCurrencyCode, purpose: "new_assignment"
      });
    }
    if (customer.defaultPaymentTermId && customer.defaultPaymentTermId !== nullableNumber(before?.default_payment_term_id)) {
      await this.businessMaster.assertPaymentTermUsableInTransaction(connection, {
        id: customer.defaultPaymentTermId, purpose: "new_assignment"
      });
    }
    for (const [field, column, table] of [["categoryId", "category_id", "customer_categories"], ["industryId", "industry_id", "customer_industries"], ["territoryId", "territory_id", "customer_territories"]]) {
      if (!customer[field] || customer[field] === nullableNumber(before?.[column])) continue;
      const [[row]] = await connection.query(`SELECT id FROM ${table} WHERE id = ? AND status = 'active'`, [customer[field]]);
      if (!row) throw customerReferenceNotUsable(field);
    }
    if (customer.accountManagerUserId && customer.accountManagerUserId !== nullableNumber(before?.account_manager_user_id)) {
      const [[row]] = await connection.query("SELECT id FROM users WHERE id = ? AND status = 'active'", [customer.accountManagerUserId]);
      if (!row) throw customerReferenceNotUsable("accountManagerUserId");
    }
  }

  async #listChildren(type, { actorId, claimedRoles, claimedPermissions, id, page = 1, pageSize = 20 }) {
    await this.actorVerifier(this.database, { actorId, claimedRoles, claimedPermissions });
    if (!await this.#get(this.database, id)) throw customerNotFound(id);
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = [10, 20, 50, 100].includes(Number(pageSize)) ? Number(pageSize) : 20;
    const offset = (safePage - 1) * safePageSize;
    const definitions = {
      address: {
        table: "customer_addresses",
        order: "sort_order ASC, id ASC",
        columns: `id, customer_id, label, recipient_company_department, address_line1, address_line2,
          address_line3, city, state_region, postal_code, country_code, phone, notes, sort_order, status, version`
      },
      contact: {
        table: "customer_contacts",
        order: "sort_order ASC, id ASC",
        columns: `id, customer_id, name, job_title, department, email, phone, mobile,
          preferred_language, notes, sort_order, status, version`
      },
      identifier: {
        table: "customer_identifiers",
        order: "id ASC",
        columns: `id, customer_id, identifier_type, issuer_country_code, identifier_value,
          valid_from, expires_at, notes, status, version`
      }
    };
    const definition = definitions[type];
    const [countResult, rowsResult] = await Promise.all([
      this.database.query(`SELECT COUNT(*) AS total FROM ${definition.table} WHERE customer_id = ?`, [id]),
      this.database.query(`SELECT ${definition.columns} FROM ${definition.table}
        WHERE customer_id = ? ORDER BY ${definition.order} LIMIT ? OFFSET ?`, [id, safePageSize, offset])
    ]);
    const total = countResult[0][0].total;
    const rows = rowsResult[0];
    const relations = this.#detailRelations({
      addresses: type === "address" ? rows : [],
      addressPurposes: type === "address" ? await this.#purposes("address", id, rows) : [],
      contacts: type === "contact" ? rows : [],
      contactPurposes: type === "contact" ? await this.#purposes("contact", id, rows) : [],
      identifiers: type === "identifier" ? rows : []
    });
    const key = `${type}${type === "address" ? "es" : "s"}`;
    return { items: relations[key], total: Number(total), page: safePage, pageSize: safePageSize };
  }

  async #purposes(type, customerId, rows) {
    if (rows.length === 0) return [];
    const owner = `${type}_id`;
    const table = `customer_${type}_purposes`;
    const ids = rows.map((row) => Number(row.id));
    const [purposes] = await this.database.query(
      `SELECT ${owner}, purpose_code, is_default FROM ${table}
        WHERE customer_id = ? AND ${owner} IN (${ids.map(() => "?").join(",")})
        ORDER BY ${owner} ASC, purpose_code ASC`,
      [customerId, ...ids]
    );
    return purposes;
  }

  #detailRelations({ addresses, addressPurposes, contacts, contactPurposes, identifiers, credit }) {
    const addressPurposeMap = purposesByOwner(addressPurposes, "address_id");
    const contactPurposeMap = purposesByOwner(contactPurposes, "contact_id");
    return {
      addresses: addresses.map((row) => ({
        id: Number(row.id), customerId: Number(row.customer_id), label: row.label,
        recipientCompanyDepartment: row.recipient_company_department, addressLine1: row.address_line1,
        addressLine2: row.address_line2, addressLine3: row.address_line3, city: row.city,
        stateRegion: row.state_region, postalCode: row.postal_code, countryCode: row.country_code,
        phone: row.phone, notes: row.notes, sortOrder: Number(row.sort_order), status: row.status,
        version: Number(row.version), purposes: addressPurposeMap.get(Number(row.id)) ?? []
      })),
      contacts: contacts.map((row) => ({
        id: Number(row.id), customerId: Number(row.customer_id), name: row.name, jobTitle: row.job_title,
        department: row.department, email: row.email, phone: row.phone, mobile: row.mobile,
        preferredLanguage: row.preferred_language, notes: row.notes, sortOrder: Number(row.sort_order),
        status: row.status, version: Number(row.version), purposes: contactPurposeMap.get(Number(row.id)) ?? []
      })),
      identifiers: identifiers.map((row) => ({
        id: Number(row.id), customerId: Number(row.customer_id), identifierType: row.identifier_type,
        issuerCountryCode: row.issuer_country_code, identifierValue: row.identifier_value,
        validFrom: row.valid_from === null ? null : Number(row.valid_from),
        expiresAt: row.expires_at === null ? null : Number(row.expires_at), notes: row.notes,
        status: row.status, version: Number(row.version)
      })),
      credit: credit ? {
        configured: true, creditLimit: credit.credit_limit, currencyCode: credit.credit_currency_code,
        status: credit.credit_status, policyVersion: Number(credit.version)
      } : undefined
    };
  }

  async #replayedCustomer(connection, operation) {
    if (operation.status !== "succeeded" || operation.resourceType !== "customer" || !operation.resourceId) return { customer: null, operation };
    const row = await this.#get(connection, operation.resourceId);
    if (!row) return { customer: null, operation: { ...operation, status: "unknown" } };
    return { customer: toCustomerDetail(row), operation };
  }

  async #replayedLifecycle(connection, operation, { deleted = false } = {}) {
    if (operation.status !== "succeeded" || !["customer", "customer_activation_approval"].includes(operation.resourceType) || !operation.resourceId) {
      throw customerLifecycleConflict("CUSTOMER_OPERATION_PENDING", "客戶操作尚未完成，請以原 Idempotency-Key 或操作狀態查詢確認結果");
    }
    if (deleted) return { id: operation.resourceId };
    if (operation.resourceType === "customer_activation_approval") {
      const [[request]] = await connection.query(
        "SELECT id FROM customer_activation_requests WHERE customer_id = ? AND customer_version = ?",
        [operation.resourceId, operation.resultVersion]
      );
      if (!request) throw customerLifecycleConflict("CUSTOMER_OPERATION_UNKNOWN", "客戶操作結果無法確認，請以操作狀態查詢確認結果");
      return { id: Number(request.id), customerId: operation.resourceId, customerStatus: "pending_approval", status: "pending", version: 1 };
    }
    const row = await this.#get(connection, operation.resourceId);
    if (!row) throw customerLifecycleConflict("CUSTOMER_OPERATION_UNKNOWN", "客戶操作結果無法確認，請以操作狀態查詢確認結果");
    return toCustomerDetail(row);
  }

  #auditSnapshot(row) {
    return {
      id: Number(row.id), customerCode: row.customer_code, legalName: row.legal_name,
      tradingName: row.trading_name, defaultCurrencyCode: row.default_currency_code,
      defaultPaymentTermId: nullableNumber(row.default_payment_term_id), accountManagerUserId: nullableNumber(row.account_manager_user_id),
      categoryId: nullableNumber(row.category_id), industryId: nullableNumber(row.industry_id), territoryId: nullableNumber(row.territory_id),
      website: row.website, generalPhone: row.general_phone, generalEmail: row.general_email,
      status: row.status, everActivatedAt: nullableNumber(row.ever_activated_at), version: Number(row.version)
    };
  }
}
