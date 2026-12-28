import { httpClient } from "@/framework/http/HttpClient.js";

export const service = { name: "hktvmall" };
const root = "/api/v1/hktvmall/";
export default {
  stores: () => httpClient.get(root + "stores"),
  options: () => httpClient.get(root + "options"),
  customers: (params) => httpClient.get(root + "customers", { params }),
  audit: () => httpClient.get(root + "audit"),
  logs: (params) => httpClient.get(root + "logs", { params }),
  orders: (params) => httpClient.get(root + "orders", { params }),
  orderRaw: (params) => httpClient.get(root + "orders/raw", { params }),
  waybill: (params) => httpClient.get(root + "orders/waybill", { params }),
  documents: (params) => httpClient.get(root + "orders/documents", { params }),
  queue: (action, body) => httpClient.post(root + "orders/" + action, { body, signed: true }),
  command: (action, body) => httpClient.post(root + "stores/" + action, { body, signed: true })
};
