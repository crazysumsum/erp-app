import { randomUUID } from "node:crypto";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { assertActorFresh } from "../authorization/directoryLookups.js";
import { hktvmallConfig } from "../../../config/hktvmall.js";
import { HktvmallClient } from "./HktvmallClient.js";
import { reasonFor } from "./orderFailures.js";
import { encryptCredentials } from "./credentials.js";
import { customers, settingsOptions, validateReferences } from "./storeReferences.js";

const columns = `id,store_code,store_name,is_enabled,customer_id,warehouse_id,auto_sku_category_id,auto_sku_uom_id,
  order_pull_interval_minutes,waybill_pull_interval_minutes,waybill_paper_size,version,credentials_updated_at`;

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
    const [rows] = await this.database.query(
      `SELECT ${columns},
        (SELECT MAX(finished_at) FROM hktvmall_job_runs WHERE store_id=s.id AND job_type='ORDER_PULL' AND range_start IS NOT NULL AND status='SUCCEEDED') AS lastSuccess,
        (SELECT COUNT(*) FROM hktvmall_job_runs r WHERE r.store_id=s.id AND r.job_type='ORDER_PULL' AND r.range_start IS NOT NULL
          AND r.status IN ('PARTIAL','FAILED') AND r.id>COALESCE((SELECT MAX(id) FROM hktvmall_job_runs WHERE store_id=s.id AND job_type='ORDER_PULL' AND range_start IS NOT NULL AND status='SUCCEEDED'),0)) AS failures
       FROM hktvmall_stores s ORDER BY store_code`,
      [],
      { signal: context.signal }
    );
    return {
      stores: rows.map((row) => ({ ...project(row), lastSuccess: row.lastSuccess, failures: row.failures })),
      autoPullEnabled: Boolean(this.client.config.origin && this.client.config.autoPullEnabled)
    };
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

  async orders(context, { storeId, before, pending }) {
    await authorize(this.database, context, "hktvmall.view");
    const [orders] = await this.database.query(
      `SELECT id,sub_order_number AS number,tracking_id AS trackingId,platform_order_at AS orderedAt,
      delivery_method AS deliveryMethod,platform_status AS platformStatus,platform_total_amount AS total,
      status,failure_code AS code,failure_detail AS field,attempt_no AS attempt,
      waybill_id AS waybillId,waybill_status AS waybillStatus,waybill_tracking_id AS savedTracking,
      waybill_fetched_at AS waybillFetchedAt,waybill_printed_at AS printedAt,
      NOT EXISTS (SELECT 1 FROM hktvmall_order_raw r WHERE r.order_id=hktvmall_orders.id) AS missingRaw,
      sales_order_number AS salesNumber,erp_order_created_at AS completedAt,first_fetched_at AS fetchedAt
      FROM hktvmall_orders WHERE store_id=? ${pending ? "AND status<>'ORDER_CREATED'" : ""} ${
        before ? "AND id<?" : ""
      } ORDER BY id DESC LIMIT 50`,
      before ? [storeId, before] : [storeId],
      { signal: context.signal }
    );
    const [runs] = await this.database.query(
      `SELECT id,job_type AS kind,trigger_type AS source,range_start AS start,range_end AS end,status,found_count AS found,new_count AS added,
      succeeded_count AS succeeded,failed_count AS failed,error_code AS code,error_message AS message,created_at AS createdAt,finished_at AS finishedAt
      FROM hktvmall_job_runs WHERE store_id=? ORDER BY id DESC LIMIT 20`,
      [storeId],
      { signal: context.signal }
    );
    return { orders: orders.map((order) => ({ ...order, message: reasonFor(order.code) })), runs };
  }

  async orderRaw(context, { storeId, orderId }) {
    await authorize(this.database, context, "hktvmall.log.view");
    const [items] = await this.database.query(
      "SELECT payload,fetched_at AS fetchedAt FROM hktvmall_order_raw WHERE store_id=? AND order_id=? ORDER BY id DESC LIMIT 1",
      [storeId, orderId],
      { signal: context.signal }
    );
    return { items };
  }

  async documents(context, { storeId, runId, before }) {
    await authorize(this.database, context, "hktvmall.operation");
    const [documents] = await this.database.query(
      `SELECT w.id,w.run_id AS runId,w.paper_size AS paperSize,w.fetched_at AS fetchedAt,w.order_count AS orderCount,
        JSON_UNQUOTE(JSON_EXTRACT(l.request_body,'$.suborderNumbers')) AS numbers
       FROM hktvmall_waybills w JOIN hktvmall_api_logs l ON l.id=w.api_log_id AND l.store_id=w.store_id
       WHERE w.store_id=? AND w.source='PRINT' AND w.fetched_at>=?
       ${runId ? "AND w.run_id=?" : ""} ${before ? "AND w.id<?" : ""} ORDER BY w.id DESC LIMIT 20`,
      [storeId, this.time.nowMs() - 14 * 86400000, ...(runId ? [runId] : []), ...(before ? [before] : [])],
      { signal: context.signal }
    );
    return { items: documents };
  }

  async waybill(context, { storeId, id }) {
    await authorize(this.database, context, "hktvmall.operation");
    const [[document]] = await this.database.query(
      "SELECT html FROM hktvmall_waybills WHERE store_id=? AND id=? AND fetched_at>=?",
      [storeId, id, this.time.nowMs() - 14 * 86400000],
      { signal: context.signal }
    );
    if (!document) throw new ApplicationError("找不到運單或運單已到期", { code: "HKTVMALL_WAYBILL_MISSING", statusCode: 404 });
    return document;
  }

  async enqueue(context, { storeId, start, end, orderId, attempt, version, onlyUnprinted = false }, action) {
    const now = this.time.nowMs();
    const jobType = action === "print" ? "WAYBILL_PRINT" : action === "waybills" ? "WAYBILL_PULL" : "ORDER_PULL";
    if (jobType !== "ORDER_PULL" && (end <= start || end > now))
      throw new ApplicationError("請選擇已結束的下單時段", { code: "HKTVMALL_RANGE_INVALID", statusCode: 400 });
    if (action === "pull" && (end <= start || end > now || end - start > 7 * 86400000))
      throw new ApplicationError("請選擇不超過七日且已結束的取單時段", { code: "HKTVMALL_RANGE_INVALID", statusCode: 400 });
    if (!this.client.config.origin)
      throw new ApplicationError("尚未開放平台連線", { code: "HKTVMALL_DISABLED", statusCode: 503 });
    return this.database.withTransaction(
      async (tx) => {
        const actor = await authorize(tx, context, "hktvmall.operation");
        const [[store]] = await tx.query("SELECT id,store_code,is_enabled,version FROM hktvmall_stores WHERE id=? FOR UPDATE", [
          storeId
        ]);
        if (!store?.is_enabled) throw new ApplicationError("請先啟用店舖", { code: "HKTVMALL_STORE_DISABLED", statusCode: 409 });
        const [[busy]] = await tx.query(
          "SELECT id FROM hktvmall_job_runs WHERE store_id=? AND job_type=? AND trigger_type='MANUAL' AND status IN ('QUEUED','RUNNING') LIMIT 1 FOR UPDATE",
          [storeId, jobType]
        );
        if (busy) throw new ApplicationError("已有同類手動工作，請等待完成", { code: "HKTVMALL_BUSY", statusCode: 409 });
        const all = action === "retry-all";
        let retried = 0;
        if (all) checkVersion(store, { version });
        if (action === "retry" || all) {
          const [updated] = await tx.execute(
            `UPDATE hktvmall_orders SET status=IF(failure_code='DETAIL_REJECTED','DISCOVERED','DETAIL_FETCHED'),detail_attempts=0,attempt_no=attempt_no+1,
          sales_intake_order_id=NULL,failure_code='',failure_detail='',updated_at=?
          WHERE store_id=? ${all ? "" : "AND id=? AND attempt_no=?"} AND status IN ('FAILED','HELD')
          AND (failure_code='DETAIL_REJECTED' OR EXISTS (SELECT 1 FROM hktvmall_order_raw WHERE order_id=hktvmall_orders.id))`,
            all ? [now, storeId] : [now, storeId, orderId, attempt]
          );
          retried = updated.affectedRows;
          if (!retried)
            throw new ApplicationError("訂單狀態已變更或原始資料已到期，請重新載入", {
              code: "HKTVMALL_RETRY_CONFLICT",
              statusCode: 409
            });
        }
        if (action === "refetch") {
          const [updated] = await tx.execute(
            `UPDATE hktvmall_orders SET attempt_no=attempt_no+(status='FAILED'),status='DISCOVERED',detail_attempts=0,
             sales_intake_order_id=NULL,failure_code='',failure_detail='',updated_at=?
             WHERE store_id=? AND id=? AND attempt_no=? AND status IN ('FAILED','DETAIL_FETCHED')
             AND NOT EXISTS (SELECT 1 FROM hktvmall_order_raw WHERE order_id=hktvmall_orders.id)`,
            [now, storeId, orderId, attempt]
          );
          if (!updated.affectedRows)
            throw new ApplicationError("只可重新取回原始資料已到期且尚未建單的訂單", {
              code: "HKTVMALL_REFETCH_CONFLICT",
              statusCode: 409
            });
        }
        const [job] = await tx.execute(
          "INSERT INTO hktvmall_job_runs (store_id,job_type,trigger_type,requested_by,range_start,range_end,only_unprinted,created_at) VALUES (?,?,'MANUAL',?,?,?,?,?)",
          [storeId, jobType, actor.id, start ?? null, end ?? null, Number(onlyUnprinted), now]
        );
        const runId = job.insertId;
        await this.record(tx, actor, context, store, "order." + action, {
          runId,
          start,
          end,
          orderId,
          attempt,
          retried,
          onlyUnprinted
        });
        return { runId };
      },
      { signal: context.signal }
    );
  }

  async save(context, input) {
    if (!input.storeName.trim()) {
      throw new ApplicationError("請輸入店舖名稱", {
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
            now,
            actor.id
          ];
          const fields = `store_name=?,customer_id=?,warehouse_id=?,auto_sku_category_id=?,auto_sku_uom_id=?,
          order_pull_interval_minutes=?,waybill_pull_interval_minutes=?,waybill_paper_size=?,updated_at=?,updated_by=?`;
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
        await this.client.call(store, "GET_STORE_INFO", null, {
          actorId: actor.id,
          signal: context.signal,
          timeoutMs: 20000
        });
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
        await this.record(tx, actor, context, store, "store." + action, {
          before: Boolean(store.is_enabled),
          after: enabled
        });
        return { ok: true };
      },
      { signal: context.signal }
    );
  }
}
