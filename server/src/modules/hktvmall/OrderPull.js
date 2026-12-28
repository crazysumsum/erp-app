import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { hongKongTime, invalidOrder, platformTime } from "./orderMapping.js";

function reference(value, max) {
  return typeof value === "string" && value.length <= max && /^[ -~]+$/.test(value) ? value : "";
}

export function matchedDetails(response) {
  const { successList, failList } = response.data;
  const failed = new Set(failList.map((item) => (typeof item === "string" ? item : item?.orderId)));
  const matched = new Map();
  for (const item of successList) {
    if (matched.has(item?.orderId)) failed.add(item?.orderId);
    matched.set(item?.orderId, item);
  }
  for (const number of failed) matched.delete(number);
  return matched;
}

export class OrderPull {
  constructor({ database, time, client }, store, run, signal, cutoff) {
    Object.assign(this, { database, time, client, store, run, signal, cutoff });
    this.calls = 0;
    this.found = 0;
    this.added = 0;
    this.failed = 0;
  }

  async request(api, input, document) {
    const { database, store, run, signal } = this;
    for (let attempt = 0; ; attempt++) {
      if (this.time.nowMs() >= this.cutoff) throw invalidOrder("INTERRUPTED");
      if (++this.calls > 200) throw invalidOrder(run.job_type === "ORDER_PULL" ? "CALL_LIMIT" : "WAYBILL_LIMIT");
      if (this.calls > 1) await delay(200, undefined, { signal });
      const [[live]] = await database.query("SELECT version,is_enabled FROM hktvmall_stores WHERE id=?", [store.id], {
        signal
      });
      if (!live?.is_enabled) throw invalidOrder("STORE_DISABLED");
      if (live.version !== store.version) throw invalidOrder("STORE_CHANGED");
      const reply = await this.client.call(store, api, input, {
        ...document,
        runId: run.id,
        actorId: run.requested_by,
        signal
      });
      if (reply.httpStatus === 401 && !attempt) {
        // JWT iat has second resolution. Mint a different signature on the single retry.
        await delay(1000, undefined, { signal });
        continue;
      }
      const { outcome, response, httpStatus } = reply;
      if (outcome === "HTTP_ERROR") throw invalidOrder("HTTP_" + httpStatus);
      if (outcome === "SUCCESS") return reply;
      if (api === "PRINT_WAYBILL" && httpStatus === 200 && response?.code === "fail") return reply;
      if (
        api === "GET_ORDER_DETAIL" &&
        httpStatus === 200 &&
        ["success", "fail"].includes(response?.code) &&
        Array.isArray(response?.data?.successList) &&
        Array.isArray(response?.data?.failList)
      )
        return reply;
      throw invalidOrder(outcome);
    }
  }

  async discover() {
    const { database, store, run, signal } = this;
    const range = { orderDateStart: hongKongTime(run.range_start), orderDateEnd: hongKongTime(run.range_end) };
    for (let page = 1; ; page++) {
      const { response } = await this.request("GET_ORDER", { ...range, pageSize: 100, page });
      const { total, page: current } = response.pagination ?? {};
      const numbers = response.data.subOrderNumbers;
      if (
        current !== page ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        (total < page && !(page === 1 && total === 0 && !numbers.length)) ||
        (!numbers.length && page < total)
      )
        throw invalidOrder("PAGE_INVALID");
      const now = this.time.nowMs();
      await database.withTransaction(
        async (tx) => {
          for (const number of new Set(numbers)) {
            const [result] = await tx.execute(
              "INSERT INTO hktvmall_orders (store_id,sub_order_number,status,first_fetched_at,created_at,updated_at) VALUES (?,?,'DISCOVERED',?,?,?) ON DUPLICATE KEY UPDATE id=id",
              [store.id, number, now, now, now]
            );
            if (result.insertId) this.added++;
          }
          this.found += numbers.length;
          await tx.execute("UPDATE hktvmall_job_runs SET found_count=?,new_count=? WHERE id=?", [
            this.found,
            this.added,
            run.id
          ]);
        },
        { signal }
      );
      if (page >= total) break;
    }
    if (run.trigger_type === "AUTO")
      await database.execute(
        "UPDATE hktvmall_stores SET order_synced_through=GREATEST(COALESCE(order_synced_through,0),?),next_order_pull_at=IF(?,LEAST(next_order_pull_at,?),next_order_pull_at) WHERE id=?",
        [run.range_end, run.range_end < run.created_at, run.created_at + 60000, store.id],
        { signal }
      );
  }

  async details() {
    const { database, store, signal } = this;
    let after = 0;
    for (;;) {
      const [rows] = await database.query(
        "SELECT id,sub_order_number,detail_attempts FROM hktvmall_orders WHERE store_id=? AND status='DISCOVERED' AND id>? ORDER BY id LIMIT 50",
        [store.id, after],
        { signal }
      );
      if (!rows.length) break;
      const { response, logId } = await this.request("GET_ORDER_DETAIL", {
        subOrderNumbers: rows.map((row) => row.sub_order_number)
      });
      const matched = matchedDetails(response);
      await database.withTransaction(
        async (tx) => {
          for (const { id, sub_order_number: number, detail_attempts: attempts } of rows) {
            const now = this.time.nowMs();
            const item = matched.get(number);
            if (!item) {
              const stop = attempts >= 4;
              await tx.execute(
                "UPDATE hktvmall_orders SET detail_attempts=detail_attempts+1,status=?,failure_code=?,failure_detail='',updated_at=? WHERE id=? AND status='DISCOVERED'",
                [stop ? "FAILED" : "DISCOVERED", stop ? "DETAIL_REJECTED" : "DETAIL_MISSING", now, id]
              );
              this.failed++;
              continue;
            }
            const [updated] = await tx.execute(
              "UPDATE hktvmall_orders SET consignment_code=?,tracking_id=?,platform_order_at=?,delivery_method=?,platform_status=?,status='DETAIL_FETCHED',detail_attempts=0,detail_fetched_at=?,updated_at=?,failure_code='',failure_detail='' WHERE id=? AND status='DISCOVERED'",
              [
                reference(item.consignmentCode, 32) || null,
                reference(item.trackingId, 32) || null,
                platformTime(item.orderDate),
                reference(item.deliveryMethod, 40),
                reference(item.consignmentStatus, 40),
                now,
                now,
                id
              ]
            );
            if (!updated.affectedRows) continue;
            const payload = JSON.stringify(item);
            await tx.execute(
              "INSERT INTO hktvmall_order_raw (order_id,store_id,api_log_id,payload,payload_sha256,fetched_at) VALUES (?,?,?,?,?,?)",
              [id, store.id, logId, payload, createHash("sha256").update(payload).digest("hex"), now]
            );
          }
        },
        { signal }
      );
      after = rows.at(-1).id;
    }
  }
}
