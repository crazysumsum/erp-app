import { matchedDetails } from "./OrderPull.js";
import { invalidOrder } from "./orderMapping.js";
import { validTracking } from "./tracking.js";

async function refreshTracking(pull, orders) {
  if (!orders.length) return;
  const { response } = await pull.request("GET_ORDER_DETAIL", {
    subOrderNumbers: orders.map((order) => order.sub_order_number)
  });
  const details = matchedDetails(response);
  for (const order of orders) {
    const detail = details.get(order.sub_order_number);
    const matches = detail && (!order.consignment_code || order.consignment_code === detail.consignmentCode);
    order.tracking_id = matches && validTracking(detail.trackingId) ? detail.trackingId : null;
    if (matches)
      await pull.database.execute(
        "UPDATE hktvmall_orders SET tracking_id=?,updated_at=? WHERE id=? AND store_id=?",
        [order.tracking_id, pull.time.nowMs(), order.id, pull.store.id],
        { signal: pull.signal }
      );
  }
}

async function reject(pull, order) {
  pull.failed++;
  if (pull.run.trigger_type !== "AUTO") return;
  await pull.database.execute(
    "UPDATE hktvmall_orders SET waybill_status=IF(waybill_attempts>=4,'FAILED','NONE'),waybill_attempts=waybill_attempts+1,updated_at=? WHERE id=? AND store_id=? AND waybill_status='NONE'",
    [pull.time.nowMs(), order.id, pull.store.id],
    { signal: pull.signal }
  );
}

async function generate(pull, orders, print) {
  const { store, run, signal } = pull;
  const source = print ? "PRINT" : run.trigger_type === "AUTO" ? "AUTO" : "MANUAL_PULL";
  const body = {
    suborderNumbers: orders.map((o) => o.sub_order_number).join(","),
    waybill: orders.map((o) => o.tracking_id).join(","),
    paperSize: store.waybill_paper_size
  };
  const reply = await pull.request("PRINT_WAYBILL", body, {
    source,
    async linkDocument(tx, id, now) {
      for (const order of orders) {
        signal.throwIfAborted();
        // A print batch must never replace the single-order document.
        if (print)
          await tx.execute("UPDATE hktvmall_orders SET waybill_printed_at=?,updated_at=? WHERE id=? AND store_id=?", [
            now,
            now,
            order.id,
            store.id
          ]);
        else
          await tx.execute(
            "UPDATE hktvmall_orders SET waybill_status='FETCHED',waybill_id=?,waybill_tracking_id=?,waybill_fetched_at=?,waybill_attempts=0,updated_at=? WHERE id=? AND store_id=?",
            [id, order.tracking_id, now, now, order.id, store.id]
          );
      }
    }
  });
  if (reply.outcome === "SUCCESS") pull.succeeded += orders.length;
  else for (const order of orders) await reject(pull, order);
}

export async function pullWaybills(pull) {
  const { database, run, store, signal } = pull;
  const auto = run.trigger_type === "AUTO",
    print = run.job_type === "WAYBILL_PRINT";
  let after = 0;
  pull.succeeded = 0;
  for (;;) {
    const [rows] = await database.query(
      `SELECT id,sub_order_number,tracking_id,consignment_code,waybill_attempts FROM hktvmall_orders
       WHERE store_id=? AND id>? AND status='ORDER_CREATED'
       ${
         auto
           ? "AND waybill_status='NONE' AND waybill_attempts<5 AND first_fetched_at>=?"
           : "AND platform_order_at BETWEEN ? AND ?"
       }
       ${print && run.only_unprinted ? "AND waybill_printed_at IS NULL" : ""} ORDER BY id LIMIT 50`,
      auto ? [store.id, after, run.created_at - 14 * 86400000] : [store.id, after, run.range_start, run.range_end],
      { signal }
    );
    if (!rows.length) break;
    after = rows.at(-1).id;
    pull.found += rows.length;
    await refreshTracking(
      pull,
      rows.filter((row) => !auto || row.waybill_attempts > 0 || !validTracking(row.tracking_id))
    );
    const ready = [];
    for (const order of rows) {
      // A tracking refresh can leave less than a full page of calls for this tick.
      if (auto && pull.calls >= 200) {
        pull.found = pull.succeeded + pull.failed;
        break;
      }
      if (!validTracking(order.tracking_id)) await reject(pull, order);
      else if (print) ready.push(order);
      else await generate(pull, [order], false);
    }
    if (ready.length) await generate(pull, ready, true);
    await database.execute(
      "UPDATE hktvmall_job_runs SET found_count=?,succeeded_count=?,failed_count=? WHERE id=?",
      [pull.found, pull.succeeded, pull.failed, run.id],
      { signal }
    );
    if (rows.length < 50) break;
    if (pull.calls >= 200) {
      if (auto) break;
      throw invalidOrder("WAYBILL_LIMIT");
    }
  }
}
