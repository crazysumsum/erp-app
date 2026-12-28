import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { failure } from "./orderFailures.js";
import { salesInput, invalidOrder } from "./orderMapping.js";

async function invoke({ database, sales, items }, store, order, signal) {
  const context = sales.contextFor("hktvmall:" + store.id);
  if (order.status === "SUBMITTED") {
    const result = await sales.getResult(order.sales_intake_order_id, { context, signal });
    return result ?? { outcome: "RESULT_UNAVAILABLE" };
  }
  const [[raw]] = await database.query(
    "SELECT payload FROM hktvmall_order_raw WHERE order_id=? AND store_id=? ORDER BY id DESC LIMIT 1",
    [order.id, store.id],
    { signal }
  );
  if (!raw) throw invalidOrder("RAW_EXPIRED");
  const { input, total } = await salesInput({ store, order, payload: raw.payload, database, items, context, signal });
  const [[current]] = await database.query("SELECT version,is_enabled FROM hktvmall_stores WHERE id=?", [store.id], {
    signal
  });
  if (!current?.is_enabled || current.version !== store.version) throw invalidOrder("STORE_CHANGED");
  const result = await sales.submit(input, { context, signal });
  return { ...result, total };
}

export async function advanceOrder(worker, store, order, signal) {
  const { database, time } = worker;
  let result;
  try {
    result = await invoke(worker, store, order, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === "STORE_CHANGED") return;
    result =
      error instanceof ApplicationError && error.statusCode < 500
        ? { outcome: "VALIDATION_FAILED", errors: [{ code: error.publicCode }] }
        : { outcome: "TECHNICAL_RETRY" };
  }
  signal.throwIfAborted();
  let status = order.status,
    code = "",
    field = "";
  if (["SUCCEEDED", "DUPLICATE"].includes(result.outcome)) status = "ORDER_CREATED";
  else if (result.outcome === "ACCEPTED") status = "SUBMITTED";
  else {
    const invalid = result.outcome === "VALIDATION_FAILED";
    if (invalid) status = "FAILED";
    const path = result.errors?.[0]?.field;
    if (typeof path === "string" && /^[a-zA-Z0-9_.[\]]{1,100}$/.test(path)) field = path;
    ({ code } = failure(invalidOrder(invalid ? result.errors?.[0]?.code ?? "SALES_INPUT_INVALID" : result.outcome)));
  }
  await database.execute(
    "UPDATE hktvmall_orders SET status=?,failure_code=?,failure_detail=?,platform_total_amount=COALESCE(?,platform_total_amount),sales_intake_order_id=COALESCE(?,sales_intake_order_id),sales_order_id=?,sales_order_number=?,erp_order_created_at=?,updated_at=? WHERE id=? AND status=? AND attempt_no=?",
    [
      status,
      code,
      field,
      result.total ?? null,
      result.intakeOrderId ?? null,
      result.salesOrderId ?? null,
      result.salesOrderNumber ?? "",
      status === "ORDER_CREATED" ? result.completedAt : null,
      time.nowMs(),
      order.id,
      order.status,
      order.attempt_no
    ],
    { signal }
  );
}
