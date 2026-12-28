import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { HktvmallStoreService } from "../../modules/hktvmall/HktvmallStoreService.js";

const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required
});
const empty = object({});
const id = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const text = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const minutes = { type: "integer", minimum: 1, maximum: 1440 };
const password = text(1024);
const store = {
  storeCode: { ...text(20), pattern: "^[A-Za-z0-9]+$" },
  storeName: text(190),
  customerId: id,
  warehouseId: id,
  autoSkuCategoryId: id,
  autoSkuUomId: id,
  orderPullIntervalMinutes: minutes,
  waybillPullIntervalMinutes: minutes,
  waybillPaperSize: { enum: ["A5", "LABEL_WAYBILL_ONLY", "LABEL_WITH_SKU_LIST"] }
};
const command = object({ id, version: id, password });
const save = {
  ...object({ ...store, id, version: id, password, secret: object({ uuid: text(36), privateKey: text(8192) }) }, [
    ...Object.keys(store),
    "password"
  ]),
  dependencies: { id: ["version"], version: ["id"] }
};
const summary = object({
  ...store,
  id,
  version: id,
  enabled: { type: "boolean" },
  credentialsUpdatedAt: { type: ["integer", "null"] }
});
const items = object({ items: { type: "array", items: { type: "object" } } });
const warnings = { type: "array", items: { type: "string" } };
const options = { type: "array", items: object({ id, label: { type: "string" } }) };

function handler(
  handlerName,
  path,
  description,
  operation,
  response,
  { query = empty, body = empty, permission = "hktvmall.settings" } = {}
) {
  const post = body !== empty;
  const permissions = permission ? ["hktvmall.view", permission] : ["hktvmall.view"];
  return class extends BaseRequestHandler {
    static handlerName = handlerName;
    static api = {
      method: post ? "POST" : "GET",
      path: "/api/v1/hktvmall/" + path,
      description,
      ...(post && {
        authType: permission === "hktvmall.operation" ? "jwt-device" : "jwt-device-password",
        inputCoercion: false
      }),
      authorizationPolicies: [{ name: "hasPermission", options: { permissions } }],
      logging: { bodyCapture: "none" },
      requestSchema: { params: empty, query, body },
      responseSchema: { 200: response }
    };

    constructor(services) {
      super(services);
      this.stores = new HktvmallStoreService({ database: services.require("mysqldatabase"), time: services.require("time") });
    }

    async execute(req) {
      const claims = req.auth.claims;
      const context = {
        actorId: Number(claims.sub),
        claimedRoles: claims.roles,
        claimedPermissions: claims.permissions,
        requestId: req.requestId ?? "",
        ip: req.ip || "",
        signal: req.requestTimeout?.signal
      };
      const input = post ? { ...req.input.body } : req.input.query;
      if (post) delete input.password;
      return this.response(await this.stores[operation](context, input, path.split("/")[1]));
    }
  };
}

export const ListStores = handler(
  "listHktvmallStores",
  "stores",
  "查看 HKTVmall 店舖",
  "list",
  object({
    stores: {
      type: "array",
      items: object({
        ...summary.properties,
        lastSuccess: { type: ["integer", "null"] },
        failures: { type: "integer", minimum: 0 }
      })
    },
    autoPullEnabled: { type: "boolean" }
  }),
  { permission: null }
);
export const StoreOptions = handler(
  "getHktvmallOptions",
  "options",
  "查詢倉庫、貨品分類及單位",
  "options",
  object({ categories: options, warehouses: options, units: options })
);
export const StoreCustomers = handler(
  "getHktvmallCustomers",
  "customers",
  "查詢客戶和設定提示",
  "customers",
  object({ items: options, warnings }),
  { query: object({ q: { type: "string", maxLength: 190, pattern: "^[^\\p{Cc}]*$" }, id }, []) }
);
export const StoreAudit = handler("getHktvmallAudit", "audit", "查看店舖操作紀錄", "audit", items);
export const ApiLogs = handler("getHktvmallLogs", "logs", "查看 HKTVmall 介面日誌", "logs", items, {
  query: object({ id, before: id }, []),
  permission: "hktvmall.log.view"
});
export const SaveStore = handler(
  "saveHktvmallStore",
  "stores/save",
  "儲存店舖設定",
  "save",
  object({ store: summary, warnings }),
  { body: save }
);
const result = object({ ok: { const: true } });
export const TestStore = handler("testHktvmallStore", "stores/test", "測試店舖連線", "action", result, { body: command });
export const EnableStore = handler("enableHktvmallStore", "stores/enable", "核對及啟用店舖", "action", result, {
  body: command
});
export const DisableStore = handler("disableHktvmallStore", "stores/disable", "停用店舖", "action", result, { body: command });

const orderQuery = object({ storeId: id, before: id, pending: { type: "integer", enum: [0, 1] } }, ["storeId"]);
const dashboard = object({ orders: items.properties.items, runs: items.properties.items });
const queued = object({ runId: id });
export const OrderDashboard = handler("listHktvmallOrders", "orders", "查看取單紀錄及訂單", "orders", dashboard, {
  query: orderQuery,
  permission: null
});
export const OrderRaw = handler("getHktvmallOrderRaw", "orders/raw", "查看訂單原始資料", "orderRaw", items, {
  query: object({ storeId: id, orderId: id }),
  permission: "hktvmall.log.view"
});
export const PullOrders = handler("pullHktvmallOrders", "orders/pull", "手動取單", "enqueue", queued, {
  body: object({ storeId: id, start: id, end: id }),
  permission: "hktvmall.operation"
});
export const RetryOrder = handler("retryHktvmallOrder", "orders/retry", "重試建單", "enqueue", queued, {
  body: object({ storeId: id, orderId: id, attempt: id }),
  permission: "hktvmall.operation"
});

export const RetryStoreOrders = handler("retryHktvmallStoreOrders", "orders/retry-all", "整間店舖重試建單", "enqueue", queued, {
  body: object({ storeId: id, version: id }),
  permission: "hktvmall.operation"
});

const operation = "hktvmall.operation";
const windowFields = { storeId: id, start: id, end: id };
export const RefetchOrder = handler("refetchHktvmallOrder", "orders/refetch", "重新取回已到期的訂單內容", "enqueue", queued, {
  body: object({ storeId: id, orderId: id, attempt: id }),
  permission: operation
});
export const PullWaybills = handler("pullHktvmallWaybills", "orders/waybills", "手動取運單", "enqueue", queued, {
  body: object(windowFields),
  permission: operation
});
export const PrintWaybills = handler("printHktvmallWaybills", "orders/print", "生成列印運單", "enqueue", queued, {
  body: object({ ...windowFields, onlyUnprinted: { type: "boolean" } }),
  permission: operation
});
export const PrintHistory = handler("listHktvmallPrintHistory", "orders/documents", "查看生成運單紀錄", "documents", items, {
  query: object({ storeId: id, before: id, runId: id }, ["storeId"]),
  permission: operation
});
export const ReadWaybill = handler(
  "readHktvmallWaybill",
  "orders/waybill",
  "開啟運單",
  "waybill",
  object({ html: { type: "string" } }),
  {
    query: object({ storeId: id, id }),
    permission: operation
  }
);
