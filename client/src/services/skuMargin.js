import { httpClient } from "@/framework/http/HttpClient.js";

export const service = { name: "skuMargin" };
const path = "/api/v1/reports/sku-margin";

export default {
  read(params, signal) { return httpClient.get(path, { params, signal }); },
  download(params, signal) { return httpClient.getBlob(path + "/export?" + new URLSearchParams(params), { signal }); }
};
