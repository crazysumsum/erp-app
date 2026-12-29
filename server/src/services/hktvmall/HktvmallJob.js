import { BaseService } from "../../framework/services/BaseService.js";
import { hktvmallConfig } from "../../../config/hktvmall.js";
import { ItemAdminService } from "../../modules/item/ItemAdminService.js";
import { HktvmallClient } from "../../modules/hktvmall/HktvmallClient.js";
import { OrderPull } from "../../modules/hktvmall/OrderPull.js";
import { failure } from "../../modules/hktvmall/orderFailures.js";
import { invalidOrder } from "../../modules/hktvmall/orderMapping.js";
import { pullWaybills } from "../../modules/hktvmall/waybills.js";
import { scheduleOrders, scheduleWaybills } from "../../modules/hktvmall/orderSchedule.js";
import { advanceOrder } from "../../modules/hktvmall/orderIntake.js";

export class HktvmallJob extends BaseService {
  static service = Object.freeze({
    name: "job.hktvmall",
    lifecycle: "singleton",
    dependencies: ["scheduler", "mysqldatabase", "time", "logging", "salesJobs"],
    eager: true
  });
  static jobs = Object.freeze([
    { name: "hktvmall.worker", method: "run", scope: "cluster", intervalMs: 60000, timeoutMs: 600000 },
    { name: "hktvmall.purge", method: "purge", scope: "cluster", intervalMs: 3600000, timeoutMs: 600000, runOnStart: false }
  ]);

  async initialize() {
    this.services.require("scheduler").register(this);
    const config = hktvmallConfig();
    this.database = this.services.require("mysqldatabase");
    this.time = this.services.require("time");
    if (!config.origin) return;
    const database = this.database,
      time = this.time;
    this.client = new HktvmallClient({ database, time, config });
    this.items = new ItemAdminService({ database, time, logger: this.services.require("logging").logger });
    this.sales = this.services.require("salesJobs").registerChannelAdapter({
      code: "HKTVMALL",
      isServiceActive: async (id, { signal }) => {
        const [[row]] = await database.query(
          "SELECT is_enabled FROM hktvmall_stores WHERE id=?",
          [Number(id.split(":")[1])],
          { signal }
        );
        return row?.is_enabled === 1;
      }
    });
  }

  async purge(signal) {
    const now = this.time.nowMs();
    for (const [table, column, days] of [
      ["hktvmall_api_logs", "called_at", 14],
      ["hktvmall_order_raw", "fetched_at", 14],
      ["hktvmall_waybills", "fetched_at", 14],
      ["hktvmall_job_runs", "created_at", 90]
    ]) {
      const cutoff = now - days * 86400000;
      for (;;) {
        signal.throwIfAborted();
        const [result] = await this.database.execute(
          `DELETE FROM ${table} WHERE ${column}<? ORDER BY ${column},id LIMIT 250`,
          [cutoff],
          { signal }
        );
        if (result.affectedRows < 250) break;
      }
    }
  }

  async run(signal) {
    if (!this.client) return;
    const now = this.time.nowMs(),
      cutoff = now + 480000;
    const interrupted = failure(invalidOrder("INTERRUPTED"));
    await this.database.execute(
      "UPDATE hktvmall_job_runs SET status='FAILED',error_code=?,error_message=?,finished_at=? WHERE status='RUNNING' AND started_at<=?",
      [interrupted.code, interrupted.message, now, now - 600000],
      { signal }
    );
    if (this.client.config.autoPullEnabled) {
      await scheduleOrders(this.database, now, signal);
      await scheduleWaybills(this.database, now, signal);
    }
    const [runs] = await this.database.query("SELECT * FROM hktvmall_job_runs WHERE status='QUEUED' ORDER BY id", [], {
      signal
    });
    for (const run of runs) {
      if (this.time.nowMs() >= cutoff) return;
      const [claim] = await this.database.execute(
        "UPDATE hktvmall_job_runs SET status='RUNNING',started_at=? WHERE id=? AND status='QUEUED'",
        [this.time.nowMs(), run.id],
        { signal }
      );
      if (claim.affectedRows) await this.pull(run, signal, cutoff);
    }
    // Sales confirms asynchronously. Processing local submissions never requires a new platform pull.
    const [pending] = await this.database.query(
      `SELECT o.*,s.customer_id,s.auto_sku_category_id,s.auto_sku_uom_id,s.store_code,s.version
       FROM hktvmall_orders o JOIN hktvmall_stores s ON s.id=o.store_id
       WHERE s.is_enabled=1 AND o.status IN ('DETAIL_FETCHED','SUBMITTED') AND (o.failure_code='' OR o.updated_at<=?)
       ORDER BY o.updated_at,o.id LIMIT 500`,
      [now - 300000],
      { signal }
    );
    for (const order of pending) {
      if (this.time.nowMs() >= cutoff) break;
      const store = {
        id: order.store_id,
        store_code: order.store_code,
        version: order.version,
        customer_id: order.customer_id,
        auto_sku_category_id: order.auto_sku_category_id,
        auto_sku_uom_id: order.auto_sku_uom_id
      };
      await advanceOrder(this, store, order, signal);
    }
  }

  async pull(run, signal, cutoff) {
    const { database, time } = this;
    let issue;
    const [[store]] = await database.query("SELECT * FROM hktvmall_stores WHERE id=?", [run.store_id], { signal });
    const pull = new OrderPull(this, store, run, signal, cutoff);
    try {
      if (!store?.is_enabled) throw invalidOrder("STORE_DISABLED");
      if (run.trigger_type === "AUTO" && !this.client.config.autoPullEnabled) throw invalidOrder("AUTO_DISABLED");
      if (run.job_type === "ORDER_PULL") {
        if (run.range_start !== null) await pull.discover();
        await pull.details();
      } else await pullWaybills(pull);
    } catch (error) {
      signal.throwIfAborted();
      issue = failure(error);
    }
    const failed = pull.failed;
    const status = issue ? "FAILED" : failed ? "PARTIAL" : "SUCCEEDED";
    if (!issue && failed)
      issue = failure(invalidOrder(run.job_type === "ORDER_PULL" ? "PARTIAL_FAILURE" : "WAYBILL_INCOMPLETE"));
    await database.execute(
      "UPDATE hktvmall_job_runs SET status=?,found_count=?,succeeded_count=?,failed_count=?,error_code=?,error_message=?,finished_at=? WHERE id=? AND status='RUNNING'",
      [
        status,
        pull.found,
        pull.succeeded ?? 0,
        failed,
        issue?.code ?? run.error_code,
        issue?.message ?? run.error_message,
        time.nowMs(),
        run.id
      ],
      { signal }
    );
  }
}
