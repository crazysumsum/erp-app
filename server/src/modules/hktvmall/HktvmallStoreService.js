import { randomUUID } from "node:crypto";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { assertActorFresh } from "../authorization/directoryLookups.js";
import { hktvmallConfig } from "../../../config/hktvmall.js";
import { HktvmallClient } from "./HktvmallClient.js";
import { encryptCredentials } from "./credentials.js";
import { customers, settingsOptions, validateReferences } from "./storeReferences.js";

const columns = `id,store_code,store_name,is_enabled,customer_id,warehouse_id,auto_sku_category_id,auto_sku_uom_id,
  order_pull_interval_minutes,waybill_pull_interval_minutes,waybill_paper_size,warehouse_delivery_methods,version,credentials_updated_at`;

function project(row) {
  return {
    id: row.id,
    storeCode: row.store_code,
    storeName: row.store_name,
    enabled: Boolean(row.is_enabled),
    customerId: row.customer_id,
    warehouseId: row.warehouse_id,
    autoSkuCategoryId: row.auto_sku_category_id,
    autoSkuUomId: row.auto_sku_uom_id,
    orderPullIntervalMinutes: row.order_pull_interval_minutes,
    waybillPullIntervalMinutes: row.waybill_pull_interval_minutes,
    waybillPaperSize: row.waybill_paper_size,
    warehouseDeliveryMethods: row.warehouse_delivery_methods,
    version: row.version,
    credentialsUpdatedAt: row.credentials_updated_at
  };
}

async function authorize(db, context, permission = "hktvmall.settings") {
  const actor = await assertActorFresh(db, context);
  if (!actor.permissions.includes("hktvmall.view") || !actor.permissions.includes(permission)) {
    throw new ApplicationError("沒有操作權限", { code: "HKTVMALL_FORBIDDEN", statusCode: 403 });
  }
  return actor;
}

function checkVersion(store, input) {
  if (!store || store.version !== input.version) {
    throw new ApplicationError("店舖設定已變更，請重新載入", { code: "VERSION_CONFLICT", statusCode: 409 });
  }
}

export class HktvmallStoreService {
  constructor({ database, time, config = hktvmallConfig() }) {
    this.database = database;
    this.time = time;
    this.config = config;
    this.client = new HktvmallClient({ database, time, config });
  }

  async list(context) {
    await authorize(this.database, context, "hktvmall.view");
    const [rows] = await this.database.query(`SELECT ${columns} FROM hktvmall_stores ORDER BY store_code`);
    return { stores: rows.map(project) };
  }

  async options(context) {
    await authorize(this.database, context);
    return settingsOptions(this.database);
  }

  async customers(context, query) {
    await authorize(this.database, context);
    return customers(this.database, query);
  }

  async audit(context) {
    await authorize(this.database, context);
    const [items] = await this.database
      .query(`SELECT occurred_at AS occurredAt,actor_username AS username,action,target_label AS storeCode,detail
      FROM hktvmall_audit_logs ORDER BY occurred_at DESC,id DESC LIMIT 50`);
    return { items };
  }

  async logs(context, { id, before }) {
    await authorize(this.database, context, "hktvmall.log.view");
    const [items] = await this.database.query(
      `SELECT id,store_id AS storeId,api_name AS apiName,called_at AS calledAt,
      duration_ms AS durationMs,response_status AS status,outcome,error_message AS errorMessage
      ${
        id
          ? ",http_method AS method,request_path AS path,request_headers AS headers,request_body AS requestBody,response_body AS responseBody,response_truncated AS truncated"
          : ""
      }
      FROM hktvmall_api_logs ${id ? "WHERE id=?" : before ? "WHERE id<?" : ""} ORDER BY id DESC LIMIT 20`,
      id || before ? [id || before] : []
    );
    return { items };
  }

  async record(tx, actor, context, store, action, detail) {
    await tx.execute(
      `INSERT INTO hktvmall_audit_logs
      (occurred_at,actor_user_id,actor_username,action,target_type,target_id,target_label,detail,request_id,ip)
      VALUES (?,?,?,?,'store',?,?,?,?,?)`,
      [
        this.time.nowMs(),
        actor.id,
        actor.username,
        action,
        store.id,
        store.store_code,
        JSON.stringify(detail),
        context.requestId,
        context.ip
      ]
    );
  }

  async save(context, input) {
    const methods = input.warehouseDeliveryMethods
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    if (
      !input.storeName.trim() ||
      methods.some((m) => !/^[\x20-\x7e]{1,40}$/.test(m) || m.toLowerCase() === "merchant-delivery")
    ) {
      throw new ApplicationError("請檢查店舖名稱及送倉配送方式，商戶自送不適用", {
        code: "HKTVMALL_INVALID_STORE",
        statusCode: 400
      });
    }
    try {
      return await this.database.withTransaction(
        async (tx) => {
          const actor = await authorize(tx, context);
          const now = this.time.nowMs();
          const warnings = await validateReferences(tx, input);
          const values = [
            input.storeName.trim(),
            input.customerId,
            input.warehouseId,
            input.autoSkuCategoryId,
            input.autoSkuUomId,
            input.orderPullIntervalMinutes,
            input.waybillPullIntervalMinutes,
            input.waybillPaperSize,
            methods.join(","),
            now,
            actor.id
          ];
          const fields = `store_name=?,customer_id=?,warehouse_id=?,auto_sku_category_id=?,auto_sku_uom_id=?,
          order_pull_interval_minutes=?,waybill_pull_interval_minutes=?,waybill_paper_size=?,warehouse_delivery_methods=?,updated_at=?,updated_by=?`;
          let before,
            id = input.id;
          if (id) {
            [[before]] = await tx.query(`SELECT ${columns} FROM hktvmall_stores WHERE id=? FOR UPDATE`, [id]);
            checkVersion(before, input);
            if (input.storeCode !== before.store_code)
              throw new ApplicationError("店舖代碼不可修改", { code: "HKTVMALL_CODE_FIXED", statusCode: 400 });
            await tx.execute(`UPDATE hktvmall_stores SET ${fields},version=version+1 WHERE id=?`, [...values, id]);
          } else {
            const [insert] = await tx.execute(
              `INSERT INTO hktvmall_stores SET ${fields},store_code=?,crypto_context=?,created_at=?,created_by=?`,
              [...values, input.storeCode, randomUUID(), now, actor.id]
            );
            id = insert.insertId;
          }
          if (input.secret) {
            const [[row]] = await tx.query("SELECT id,crypto_context FROM hktvmall_stores WHERE id=?", [id]);
            const encrypted = encryptCredentials(this.config, row, input.secret);
            await tx.execute(
              `UPDATE hktvmall_stores SET credential_ciphertext=?,credential_iv=?,credential_auth_tag=?,
            encryption_key_id=?,credentials_updated_at=?,is_enabled=0 WHERE id=?`,
              [
                encrypted.credential_ciphertext,
                encrypted.credential_iv,
                encrypted.credential_auth_tag,
                encrypted.encryption_key_id,
                now,
                id
              ]
            );
          }
          const [[store]] = await tx.query(`SELECT ${columns} FROM hktvmall_stores WHERE id=?`, [id]);
          const after = project(store);
          await this.record(tx, actor, context, store, before ? "store.update" : "store.create", {
            before: before && project(before),
            after
          });
          if (input.secret) {
            await this.record(tx, actor, context, store, "store.credentials", { replaced: true });
            if (before?.is_enabled) await this.record(tx, actor, context, store, "store.disable", { reason: "credentials" });
          }
          return { store: after, warnings };
        },
        { signal: context.signal }
      );
    } catch (error) {
      if ((error.cause?.code ?? error.code) === "ER_DUP_ENTRY") {
        throw new ApplicationError("店舖代碼已存在", { code: "HKTVMALL_STORE_EXISTS", statusCode: 409 });
      }
      throw error;
    }
  }

  async action(context, input, action) {
    if (action !== "disable") {
      const actor = await authorize(this.database, context);
      const [[store]] = await this.database.query(
        `SELECT ${columns},credential_ciphertext,credential_iv,credential_auth_tag,crypto_context,encryption_key_id FROM hktvmall_stores WHERE id=?`,
        [input.id]
      );
      checkVersion(store, input);
      if (action === "enable") await validateReferences(this.database, project(store));
      let failure;
      try {
        await this.client.call(store, "GET_STORE_INFO", null, { actorId: actor.id, signal: context.signal, timeoutMs: 20000 });
      } catch (error) {
        failure = error;
      }
      await this.record(this.database, actor, context, store, "store.test", { success: !failure, version: store.version });
      if (failure) throw failure;
      if (action === "test") return { ok: true };
    }
    return this.database.withTransaction(
      async (tx) => {
        const actor = await authorize(tx, context);
        const [[store]] = await tx.query(`SELECT ${columns} FROM hktvmall_stores WHERE id=? FOR UPDATE`, [input.id]);
        checkVersion(store, input);
        const enabled = action === "enable";
        await tx.execute("UPDATE hktvmall_stores SET is_enabled=?,version=version+1,updated_at=?,updated_by=? WHERE id=?", [
          Number(enabled),
          this.time.nowMs(),
          actor.id,
          store.id
        ]);
        await this.record(tx, actor, context, store, "store." + action, { before: Boolean(store.is_enabled), after: enabled });
        return { ok: true };
      },
      { signal: context.signal }
    );
  }
}
