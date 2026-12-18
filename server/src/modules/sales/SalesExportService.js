import path from "node:path";
import { constants, createWriteStream } from "node:fs";
import { mkdir, lstat, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { stringify } from "csv-stringify";
import { prepareDiskTempDirectory } from "../../framework/upload/normalizeUploadConfig.js";
import { requireSalesActor, requireSalesExportActorById } from "./salesAuthorization.js";
import { validateSalesOrderQuery, salesListSelection, salesListRows } from "./SalesInquiryService.js";
import { salesPayloadHash } from "./salesCanonicalHash.js";
import { safeSalesCsvCell } from "./salesCsv.js";
import { SalesOperationService } from "./SalesOperationService.js";
import { EXPORT_MAX_ROWS } from "./salesConstants.js";
import { salesError } from "./salesErrors.js";
import { salesEventId } from "./salesValidation.js";
import { SalesAuditService } from "./SalesAuditService.js";

export function validateSalesExportInput(input) {
  if (
    !input ||
    Array.isArray(input) ||
    Object.keys(input).sort().join(",") !== "filters,scope" ||
    input.scope !== "ACTIVE" ||
    !input.filters ||
    Array.isArray(input.filters) ||
    Object.hasOwn(input.filters, "page") ||
    Object.hasOwn(input.filters, "pageSize")
  )
    throw salesError("SALES_INPUT_INVALID");
  const { outstanding, ...criteria } = input.filters;
  if (typeof input.filters !== "object" || (outstanding !== undefined && typeof outstanding !== "boolean"))
    throw salesError("SALES_INPUT_INVALID");
  const filters = validateSalesOrderQuery(criteria);
  if (outstanding) filters.outstanding = true;
  delete filters.page;
  delete filters.pageSize;
  return { scope: input.scope, filters };
}

export function validateSalesExportJobsQuery(input = {}) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !["page", "pageSize"].includes(key))
  )
    throw salesError("SALES_INPUT_INVALID");
  const query = { page: input.page ?? 1, pageSize: input.pageSize ?? 20 };
  if (
    !Number.isSafeInteger(query.page) ||
    query.page < 1 ||
    !Number.isSafeInteger(query.pageSize) ||
    query.pageSize < 1 ||
    query.pageSize > 100 ||
    !Number.isSafeInteger((query.page - 1) * query.pageSize)
  )
    throw salesError("SALES_INPUT_INVALID");
  return query;
}

export const SALES_EXPORT_COLUMNS = Object.freeze([
  "number",
  "sourceType",
  "channelCode",
  "externalOrderId",
  "customerCode",
  "customerName",
  "orderDate",
  "warehouseCode",
  "warehouseName",
  "status",
  "currencyCode",
  "totalAmount",
  "baseUomCode",
  "orderedBaseQuantity",
  "reservedBaseQuantity",
  "backorderedBaseQuantity",
  "fulfilledBaseQuantity",
  "cancelledBaseQuantity",
  "outstandingBaseQuantity",
]);
const clockSql = "CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)";
export function encodeExportFilters(filters) {
  const json = JSON.stringify(filters);
  if (Buffer.byteLength(json) > 8192) throw salesError("SALES_INPUT_INVALID", { field: "filters" });
  return json;
}
export function checkFilterError(error) {
  const cause = error.cause ?? error;
  if (cause.errno === 3819 && /\bchk_sales_export_filters\b/u.test(cause.sqlMessage ?? cause.message))
    throw salesError("SALES_INPUT_INVALID", { field: "filters" });
  throw error;
}
const attemptToken = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const leaseMs = 60000,
  day = 86400000;
const privateEntry = (stat, directory = false) =>
  !stat.isSymbolicLink() &&
  (directory ? stat.isDirectory() : stat.isFile()) &&
  (stat.mode & 0o777) === (directory ? 0o700 : 0o600) &&
  (!process.getuid || stat.uid === process.getuid());
const parsed = (value) => (typeof value === "string" ? JSON.parse(value) : value);
export function expired(row) {
  return (
    row.status === "EXPIRED" ||
    (row.status === "COMPLETED" && (row.expires_at === null || !(Number(row.db_ms) < Number(row.expires_at))))
  );
}

function fileToken(id, relative) {
  const token = relative.split("/")[1]?.slice(0, -4);
  if (!attemptToken.test(token) || relative !== id + "/" + token + ".csv") throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
  return token;
}

function toSalesExportSummary(row) {
  return {
    id: Number(row.id),
    scope: row.scope,
    filters: parsed(row.filters),
    status: row.status,
    rowCount: Number(row.row_count),
    errorCode: row.error_code,
    createdAt: Number(row.created_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    completedAt: row.completed_at === null ? null : Number(row.completed_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
  };
}
export class SalesExportService {
  constructor({
    database,
    time,
    config = {},
    root = "storage/sales-exports",
    authorizeSalesExport,
    audit = new SalesAuditService(),
    operations = new SalesOperationService({ database }),
  } = {}) {
    this.database = database;
    this.time = time;
    this.maxRows = config.exportMaxRows ?? EXPORT_MAX_ROWS;
    this.root = prepareDiskTempDirectory(root, "Sales export");
    this.authorize = authorizeSalesExport;
    this.audit = audit;
    this.operations = operations;
  }
  async authorizeCreate(claims) {
    return this.database.withTransaction(async (tx) => {
      await requireSalesActor(tx, claims, "sales.view");
      return true;
    });
  }
  async create({ claims, eventId, input, signal, trace = {} }) {
    salesEventId(eventId);
    const snapshot = validateSalesExportInput(input),
      hash = salesPayloadHash(snapshot);
    signal?.throwIfAborted();
    return this.operations.run(
      this.database,
      async (tx) => {
        const actor = await requireSalesActor(tx, claims, "sales.view"),
          now = this.time.nowMs(),
          claim = await this.operations.claim(tx, {
            eventId,
            commandType: "CREATE_EXPORT",
            payload: snapshot,
            actor,
            nowMs: now,
            requestId: trace.requestId,
            correlationId: trace.correlationId,
          });
        if (claim.replay) return this.#summary((await this.#job(tx, claims, claim.replay.id, true)).row);
        const [inserted] = await tx
            .execute(
              "INSERT INTO sales_export_jobs(scope,filters,filters_hash,status,created_by,created_at) VALUES(?,?,?,'QUEUED',?,?)",
              [snapshot.scope, encodeExportFilters(snapshot.filters), hash, actor.id, now]
            )
            .catch(checkFilterError),
          id = Number(inserted.insertId);
        await this.audit.record(tx, {
          actor,
          action: "sales_export.created",
          targetId: id,
          targetNumber: String(id),
          eventId,
          nowMs: now,
          details: { scope: snapshot.scope, filtersHash: hash, rowCount: 0 },
        });
        await this.operations.succeed(tx, {
          operationId: claim.operationId,
          commandType: "CREATE_EXPORT",
          result: { id },
          nowMs: now,
        });
        const [[row]] = await tx.query("SELECT * FROM sales_export_jobs WHERE id=?", [id]);
        return toSalesExportSummary(row);
      },
      { signal, eventAdmissionId: eventId }
    );
  }

  #summary(row) {
    const result = toSalesExportSummary(row);
    if (expired(row)) result.status = "EXPIRED";
    return result;
  }
  async #job(tx, claims, id, lock = false) {
    if (!Number.isSafeInteger(id) || id < 1) throw salesError("SALES_INPUT_INVALID");
    const actor = await requireSalesActor(tx, claims, "sales.view"),
      [[row]] = await tx.query(
        "SELECT *," +
          clockSql +
          " AS db_ms FROM sales_export_jobs WHERE id=? AND created_by=?" +
          (lock ? " FOR UPDATE" : ""),
        [id, actor.id]
      );
    if (!row) throw salesError("SALES_EXPORT_NOT_FOUND");
    if (lock) row.db_ms = (await tx.query("SELECT " + clockSql + " AS now_ms"))[0][0].now_ms;
    return { actor, row };
  }
  list({ claims, input = {}, signal }) {
    const query = validateSalesExportJobsQuery(input);
    return this.database.withTransaction(
      async (tx) => {
        const actor = await requireSalesActor(tx, claims, "sales.view"),
          [[count]] = await tx.query("SELECT COUNT(*) AS total FROM sales_export_jobs WHERE created_by=?", [actor.id]),
          [rows] = await tx.query(
            "SELECT *," +
              clockSql +
              " AS db_ms FROM sales_export_jobs WHERE created_by=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?",
            [actor.id, query.pageSize, (query.page - 1) * query.pageSize]
          );
        return { items: rows.map((row) => this.#summary(row)), total: Number(count.total), ...query };
      },
      { signal }
    );
  }
  get({ claims, id, signal }) {
    return this.database.withTransaction(async (tx) => this.#summary((await this.#job(tx, claims, id)).row), { signal });
  }
  #downloadable(row) {
    if (expired(row)) throw salesError("SALES_EXPORT_EXPIRED");
    if (row.status !== "COMPLETED") throw salesError("SALES_STATE_CONFLICT");
  }
  async resolveDownload({ claims, id, signal }) {
    const { row } = await this.database.withTransaction((tx) => this.#job(tx, claims, id), { signal });
    this.#downloadable(row);
    let handle;
    try {
      fileToken(id, row.file_path);
      if (
        !privateEntry(await lstat(this.root), true) ||
        !privateEntry(await lstat(path.join(this.root, String(id))), true) ||
        !privateEntry(await lstat(path.join(this.root, row.file_path)))
      )
        throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
      signal?.throwIfAborted();
      handle = await open(path.join(this.root, row.file_path), constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!privateEntry(await handle.stat())) throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
      await this.database.withTransaction(
        async (tx) => {
          const { row: fresh, actor } = await this.#job(tx, claims, id, true);
          this.#downloadable(fresh);
          if (fresh.file_path !== row.file_path) throw salesError("SALES_EXPORT_EXPIRED");
          await this.audit.record(tx, {
            actor,
            action: "sales_export.downloaded",
            targetId: id,
            targetNumber: String(id),
            eventId: randomUUID(),
            nowMs: Number(fresh.db_ms),
            details: { scope: fresh.scope, filtersHash: fresh.filters_hash, rowCount: Number(fresh.row_count) },
          });
        },
        { signal }
      );
      signal?.throwIfAborted();
      return { stream: handle.createReadStream({ autoClose: true, signal }), fileName: `Sales-export-${id}.csv` };
    } catch (error) {
      await handle?.close();
      if (["FORBIDDEN", "SALES_EXPORT_NOT_FOUND", "SALES_EXPORT_EXPIRED", "SALES_STATE_CONFLICT"].includes(error.code))
        throw error;
      throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
    }
  }
  async #principal(tx, signal) {
    const first = await this.authorize?.();
    if (
      !first ||
      first.signal !== signal ||
      signal?.aborted !== false ||
      typeof first.leaseOwner !== "string" ||
      !first.leaseOwner
    )
      throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
    const [[lease]] = await tx.query(
        "SELECT owner,expires_at FROM fr_job_leases WHERE job_name='sales.exportWorker' FOR UPDATE"
      ),
      [[clock]] = await tx.query(
        "SELECT UNIX_TIMESTAMP() AS now,CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED) AS now_ms"
      ),
      fresh = await this.authorize?.();
    if (
      fresh?.leaseOwner !== first.leaseOwner ||
      fresh.signal !== signal ||
      signal.aborted ||
      lease?.owner !== first.leaseOwner ||
      ![Number(lease?.expires_at), Number(clock.now), Number(clock.now_ms)].every(Number.isSafeInteger) ||
      Number(lease.expires_at) <= Number(clock.now)
    )
      throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
    return Number(clock.now_ms);
  }
  async #owned(tx, claim, signal) {
    const [[row]] = await tx.query("SELECT * FROM sales_export_jobs WHERE id=? FOR UPDATE", [claim.id]);
    const now = await this.#principal(tx, signal);
    if (
      !row ||
      row.status !== "PROCESSING" ||
      row.lease_owner !== claim.token ||
      !Number.isSafeInteger(Number(row.lease_until)) ||
      Number(row.lease_until) <= now
    )
      throw salesError("CONCURRENT_OPERATION");
    return { row, now };
  }
  async *#csv(tx, job, actorId, signal, counter) {
    const snapshot = validateSalesExportInput({ scope: job.scope, filters: parsed(job.filters) });
    if (salesPayloadHash(snapshot) !== job.filters_hash) throw salesError("SALES_INPUT_INVALID");
    const query = snapshot.filters,
      { where, values, column, direction } = salesListSelection(query, actorId, query.outstanding);
    const comparison = query.descending ? "<" : ">";
    let cursor;
    yield SALES_EXPORT_COLUMNS;
    for (;;) {
      signal.throwIfAborted();
      const suffix = cursor
        ? `${where ? " AND " : " WHERE "}(${column}${comparison}? OR (${column}=? AND id${comparison}?))`
        : "";
      const args = cursor ? [...values, cursor.value, cursor.value, cursor.id] : values;
      const field = query.sortBy === "orderDate" ? "DATE_FORMAT(order_date,'%Y-%m-%d')" : column;
      const [page] = await tx.query(
        `SELECT id,${field} AS value FROM sales_orders${where}${suffix} ORDER BY ${column} ${direction},id ${direction} LIMIT 500`,
        args
      );
      if (!page.length) return;
      if (counter.rows + page.length > this.maxRows) throw salesError("SALES_EXPORT_ROW_LIMIT_EXCEEDED");
      for (const row of await salesListRows(tx, page)) {
        signal.throwIfAborted();
        counter.rows++;
        yield SALES_EXPORT_COLUMNS.map((key) => safeSalesCsvCell(row[key] ?? row.quantities?.[key] ?? ""));
      }
      cursor = page.at(-1);
    }
  }
  async #write(claim, signal) {
    if (!privateEntry(await lstat(this.root), true)) throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
    const directory = path.join(this.root, String(claim.id));
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (!privateEntry(await lstat(directory), true)) throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
    const temporary = path.join(directory, claim.token + ".tmp"),
      relative = `${claim.id}/${claim.token}.csv`,
      counter = { rows: 0 };
    await this.database.withTransaction(
      async (tx) => {
        if (!claim.created_by) throw Object.assign(new Error("Missing export owner"), { code: "FORBIDDEN" });
        const actor = await requireSalesExportActorById(tx, Number(claim.created_by));
        await pipeline(
          Readable.from(this.#csv(tx, claim, actor.id, signal, counter)),
          stringify({ bom: true, record_delimiter: "\r\n" }),
          createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
          { signal }
        );
        const handle = await open(temporary, constants.O_RDWR | constants.O_NOFOLLOW);
        try {
          if (!privateEntry(await handle.stat())) throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
          await handle.sync();
        } finally {
          await handle.close();
        }
      },
      { signal }
    );
    signal.throwIfAborted();
    await rename(temporary, path.join(this.root, relative));
    for (const entry of [directory, this.root]) {
      const folder = await open(entry, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
    return { relative, rows: counter.rows };
  }
  async #removeOwn(claim, relative) {
    if (
      !attemptToken.test(claim.token) ||
      (relative !== `${claim.id}/${claim.token}.csv` && relative !== `${claim.id}/${claim.token}.tmp`)
    )
      throw new TypeError("Invalid Export attempt file");
    const directory = path.join(this.root, String(claim.id));
    try {
      if (
        !privateEntry(await lstat(this.root), true) ||
        !privateEntry(await lstat(directory), true) ||
        !privateEntry(await lstat(path.join(this.root, relative)))
      )
        throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
      await unlink(path.join(this.root, relative));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  async runBatch({ signal } = {}) {
    signal?.throwIfAborted();
    const token = randomUUID(),
      claim = await this.database.withTransaction(
        async (tx) => {
          const now = await this.#principal(tx, signal),
            [[job]] = await tx.query(
              "SELECT * FROM sales_export_jobs WHERE status='QUEUED' OR (status='PROCESSING' AND (lease_until IS NULL OR lease_until<=?)) ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
              [now]
            );
          if (!job) return null;
          await tx.execute(
            "UPDATE sales_export_jobs SET status='PROCESSING',lease_owner=?,lease_until=?,started_at=?,error_code='' WHERE id=?",
            [token, now + leaseMs, now, job.id]
          );
          return { ...job, id: Number(job.id), token };
        },
        { signal }
      );
    if (!claim) return { processed: 0, failed: 0 };
    const relative = `${claim.id}/${token}.csv`;
    try {
      // A committed takeover fences the previous token. Never follow a DB-supplied path.
      if (claim.status === "PROCESSING" && attemptToken.test(claim.lease_owner) && !claim.file_path) {
        const previous = { id: claim.id, token: claim.lease_owner };
        for (const suffix of [".tmp", ".csv"]) await this.#removeOwn(previous, claim.id + "/" + previous.token + suffix);
      }
      const written = await this.#write(claim, signal);
      await this.database.withTransaction(
        async (tx) => {
          const { row, now } = await this.#owned(tx, claim, signal);
          if (
            row.filters_hash !== claim.filters_hash ||
            salesPayloadHash({ scope: row.scope, filters: parsed(row.filters) }) !== claim.filters_hash
          )
            throw salesError("SALES_INPUT_INVALID");
          if (!row.created_by || row.created_by !== claim.created_by)
            throw Object.assign(new Error("Missing export owner"), { code: "FORBIDDEN" });
          const actor = await requireSalesExportActorById(tx, Number(row.created_by));
          await this.audit.record(tx, {
            actor,
            action: "sales_export.completed",
            targetId: claim.id,
            targetNumber: String(claim.id),
            eventId: randomUUID(),
            nowMs: now,
            details: { scope: row.scope, filtersHash: row.filters_hash, rowCount: written.rows },
          });
          await this.#owned(tx, claim, signal);
          await tx.execute(
            "UPDATE sales_export_jobs SET status='COMPLETED',row_count=?,file_path=?,completed_at=?,expires_at=?,lease_owner=NULL,lease_until=NULL WHERE id=? AND lease_owner=?",
            [written.rows, written.relative, now, now + 7 * day, claim.id, token]
          );
        },
        { signal }
      );
      return { processed: 1, failed: 0 };
    } catch (error) {
      // A locking read settles an uncertain publish COMMIT before deleting this attempt's possible durable file.
      let durable;
      try {
        durable = await this.database.withTransaction(
          async (tx) =>
            (
              await tx.query("SELECT status,file_path FROM sales_export_jobs WHERE id=? FOR UPDATE", [claim.id])
            )[0][0]
        );
      } catch {
        throw error;
      }
      if (durable?.status === "COMPLETED" && durable.file_path === relative) return { processed: 1, failed: 0 };
      if (!durable || durable.file_path === relative) throw error;
      await this.#removeOwn(claim, `${claim.id}/${token}.tmp`);
      await this.#removeOwn(claim, relative);
      signal?.throwIfAborted();
      await this.database.withTransaction(
        async (tx) => {
          const { row, now } = await this.#owned(tx, claim, signal),
            code = ["FORBIDDEN", "SALES_INPUT_INVALID", "SALES_STATE_CONFLICT", "SALES_EXPORT_ROW_LIMIT_EXCEEDED"].includes(
              error.code
            )
              ? error.code
              : "SALES_EXPORT_FAILED";
          await this.audit.record(tx, {
            actor: { id: null, username: "sales.exportWorker" },
            action: "sales_export.failed",
            targetId: claim.id,
            targetNumber: String(claim.id),
            eventId: randomUUID(),
            nowMs: now,
            details: { scope: row.scope, filtersHash: row.filters_hash, rowCount: 0 },
          });
          await tx.execute(
            "UPDATE sales_export_jobs SET status='FAILED',error_code=?,completed_at=?,lease_owner=NULL,lease_until=NULL WHERE id=? AND lease_owner=?",
            [code, now, claim.id, token]
          );
        },
        { signal }
      );
      return { processed: 1, failed: 1 };
    }
  }

  async expire(transaction, signal) {
    const result = { purged: 0, failed: 0 };
    const candidates = await transaction(
      async (tx, now) =>
        (
          await tx.query(
            "SELECT id FROM sales_export_jobs WHERE status='COMPLETED' AND expires_at<=? ORDER BY id LIMIT 50",
            [now]
          )
        )[0]
    );
    for (const { id } of candidates) {
      signal.throwIfAborted();
      try {
        const removed = await transaction(async (tx, now) => {
          const [[job]] = await tx.query(
            "SELECT * FROM sales_export_jobs WHERE id=? AND status='COMPLETED' AND expires_at<=? FOR UPDATE",
            [id, now]
          );
          if (!job) return false;
          const token = fileToken(id, job.file_path);
          await this.#removeOwn({ id, token }, job.file_path);
          await this.audit.record(tx, {
            actor: { id: null, username: "sales.fileRetention" },
            action: "sales_export.expired",
            targetId: Number(id),
            targetNumber: String(id),
            eventId: randomUUID(),
            nowMs: now,
            details: { scope: job.scope, filtersHash: job.filters_hash, rowCount: Number(job.row_count) },
          });
          await tx.execute("UPDATE sales_export_jobs SET status='EXPIRED',file_path='' WHERE id=?", [id]);
          return true;
        });
        if (removed) result.purged++;
      } catch {
        signal.throwIfAborted();
        result.failed++;
      }
    }
    return result;
  }
}
