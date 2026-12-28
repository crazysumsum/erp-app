import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";
import { decryptCredentials, signToken } from "./credentials.js";

const endpoints = {
  GET_STORE_INFO: ["GET", "/oapi/api/store/details"],
  GET_ORDER: ["GET", "/oapi/api/order/orders"],
  GET_ORDER_DETAIL: ["GET", "/oapi/api/order/details"],
  PRINT_WAYBILL: ["POST", "/oapi/api/order/printWaybills/html"]
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const failure = () =>
  new ApplicationError("平台連線失敗，請檢查店舖代碼、憑證及介面日誌", {
    code: "HKTVMALL_CONNECTION_FAILED",
    statusCode: 422
  });

function exchange(url, options, body, limit) {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, options, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        const left = limit - size;
        size += chunk.length;
        chunks.push(chunk.subarray(0, left));
        if (size > limit) {
          resolve({ status: res.statusCode, bytes: Buffer.concat(chunks), truncated: true });
          res.destroy();
        }
      });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks), truncated: false }));
    });
    req.once("error", reject);
    req.end(body);
  });
}

function classify(api, code, { status, truncated }, response) {
  if (status === 429) return "RATE_LIMITED";
  if (
    response?.status === -1 &&
    Array.isArray(response.errorMessageList) &&
    response.errorMessageList.some((s) => typeof s === "string" && /^Do not repeat the same action/i.test(s))
  )
    return "DUPLICATE_CALL";
  if (status !== 200) return "HTTP_ERROR";
  if (truncated || response?.code !== "success") return "BUSINESS_FAIL";
  const data = response.data;
  if (api === "GET_STORE_INFO")
    return Array.isArray(data) && data.length === 1 && data[0]?.storefrontStoreCode === code ? "SUCCESS" : "BUSINESS_FAIL";
  if (api === "PRINT_WAYBILL") return typeof data === "string" && data.trim() ? "SUCCESS" : "BUSINESS_FAIL";
  if (api === "GET_ORDER")
    return Array.isArray(data?.subOrderNumbers) &&
      data.subOrderNumbers.every(
        (n) => typeof n === "string" && n.length <= 64 && /^[A-Za-z0-9]+-[A-Za-z0-9]+$/.test(n) && n.endsWith("-" + code)
      )
      ? "SUCCESS"
      : "BUSINESS_FAIL";
  return Array.isArray(data?.successList) && Array.isArray(data?.failList) && !data.failList.length
    ? "SUCCESS"
    : "BUSINESS_FAIL";
}

export class HktvmallClient {
  constructor({ database, time, config, limit = 12 * 1024 * 1024 }) {
    Object.assign(this, { database, time, config, limit });
  }

  async call(store, api, input, { runId = null, actorId = null, signal, source, linkDocument, timeoutMs = 30000 } = {}) {
    if (!this.config.origin) throw new ApplicationError("尚未開放平台連線", { code: "HKTVMALL_DISABLED", statusCode: 503 });
    const [method, path] = endpoints[api];
    const secret = decryptCredentials(this.config, store);
    const start = this.time.nowMs();
    const token = signToken(secret, start);
    const body = api === "GET_STORE_INFO" ? null : JSON.stringify(input);
    const headers = {
      "Content-Type": "application/json",
      storeCode: store.store_code,
      platformCode: "HKTV",
      businessType: "eCommerce",
      "x-auth-token": "[已遮蔽]"
    };
    if (body) headers["Content-Length"] = Buffer.byteLength(body);
    signal?.throwIfAborted();
    const [log] = await this.database.execute(
      `INSERT INTO hktvmall_api_logs
      (store_id,run_id,api_name,http_method,request_path,request_headers,request_body,called_at,triggered_by)
      VALUES (?,?,?,?,?,?,?,?,?)`,
      [store.id, runId, api, method, path, JSON.stringify(headers), body, start, actorId],
      { signal }
    );
    const logId = log.insertId;
    const deadline = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let reply,
      response,
      outcome,
      text = null,
      waybillId = null;
    try {
      reply = await exchange(
        new URL(path, this.config.origin),
        {
          method,
          rejectUnauthorized: true,
          signal: abort,
          headers: { ...headers, "x-auth-token": token }
        },
        body,
        this.limit
      );
    } catch {
      outcome = deadline.aborted ? "TIMEOUT" : "NETWORK_ERROR";
    }
    if (reply) {
      text = reply.bytes.toString("utf8");
      // Even a gateway echo must not persist an authentication header.
      if (text.includes(token.split(".")[1]) || text.includes(secret.uuid) || text.includes("PRIVATE KEY")) text = "[已遮蔽]";
      if (!reply.truncated) {
        try {
          response = JSON.parse(text);
        } catch {
          response = null;
        }
      }
      outcome = classify(api, store.store_code, reply, response);
    }
    const now = this.time.nowMs();
    const finish = async (tx) => {
      if (api === "PRINT_WAYBILL" && outcome === "SUCCESS") {
        const html = response.data;
        const hash = sha256(html),
          size = Buffer.byteLength(html);
        const [doc] = await tx.execute(
          `INSERT INTO hktvmall_waybills
          (store_id,source,paper_size,order_count,html,html_sha256,html_bytes,api_log_id,run_id,requested_by,fetched_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [store.id, source, input.paperSize, input.waybill.split(",").length, html, hash, size, logId, runId, actorId, now]
        );
        waybillId = doc.insertId;
        await linkDocument?.(tx, waybillId, now);
        text = JSON.stringify({ ...response, data: { html_sha256: hash, html_bytes: size, waybill_id: waybillId } });
      }
      await tx.execute(
        `UPDATE hktvmall_api_logs SET response_status=?,response_body=?,response_bytes=?,response_sha256=?,
        response_truncated=?,waybill_id=?,outcome=?,error_message=?,duration_ms=? WHERE id=?`,
        [
          reply?.status ?? null,
          text,
          reply?.bytes.length ?? null,
          reply && !reply.truncated ? sha256(reply.bytes) : null,
          reply?.truncated ? 1 : 0,
          waybillId,
          outcome,
          reply?.truncated ? "RESPONSE_TOO_LARGE" : outcome === "SUCCESS" ? "" : outcome,
          now - start,
          logId
        ]
      );
    };
    // Keep evidence of failed and cancelled requests outside the caller's transaction.
    if (api === "PRINT_WAYBILL" && outcome === "SUCCESS") await this.database.withTransaction(finish, { signal });
    else await finish(this.database);
    signal?.throwIfAborted();
    if (api === "GET_STORE_INFO" && outcome !== "SUCCESS") throw failure();
    return { outcome, response, logId, waybillId, httpStatus: reply?.status };
  }
}
